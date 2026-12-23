import { Queue } from 'bullmq';
import { createIORedisClient } from '../config/redis.js';
import { DISPATCH_JOB_NAME, DISPATCH_QUEUE_NAME } from '../utils/constants.js';
import logger from '../utils/logger.js';

let queueInstance = null;
let queueConnection = null;

export const getDispatchQueue = () => {
  if (!queueInstance) {
    queueConnection = createIORedisClient('dispatch-queue');
    queueInstance = new Queue(DISPATCH_QUEUE_NAME, {
      connection: queueConnection,
      defaultJobOptions: {
        attempts: Number(process.env.DISPATCH_JOB_ATTEMPTS) || 5,
        backoff: {
          type: 'exponential',
          delay: Number(process.env.DISPATCH_JOB_BACKOFF_MS) || 3000,
        },
        removeOnComplete: {
          age: 3600,
          count: 1000,
        },
        removeOnFail: {
          age: 86400,
          count: 5000,
        },
      },
    });

    queueInstance.on('error', (err) => {
      logger.error('Dispatch queue error', { error: err.message });
    });
  }

  return queueInstance;
};

/**
 * Generates a deterministic BullMQ jobId for idempotent dispatch.
 * BullMQ deduplicates active/waiting/delayed jobs with identical jobIds.
 */
export const buildDispatchJobId = (orderId, attemptTag = null) => {
  return attemptTag
    ? `dispatch-order-${orderId}-${attemptTag}`
    : `dispatch-order-${orderId}`;
};

/**
 * Enqueues an asynchronous dispatch job for an order that is READY.
 * Never performs rider matching inside the HTTP request cycle.
 */
export const enqueueOrderDispatch = async (orderId, options = {}) => {
  const queue = getDispatchQueue();
  const normalizedOrderId = orderId.toString();
  const { forceRetry = false, reason = 'order_ready', excludedRiderIds = [] } = options;

  let jobId = buildDispatchJobId(normalizedOrderId);

  if (forceRetry) {
    // Allow re-dispatch (e.g., after rider rejection or manual admin retry)
    const existing = await queue.getJob(jobId);
    if (existing) {
      const state = await existing.getState();
      if (state === 'completed' || state === 'failed') {
        await existing.remove();
      } else if (state === 'waiting' || state === 'delayed' || state === 'active') {
        return {
          jobId: existing.id,
          status: state,
          deduplicated: true,
        };
      }
    }
    jobId = buildDispatchJobId(normalizedOrderId, `r${Date.now()}`);
  } else {
    const existing = await queue.getJob(jobId);
    if (existing) {
      const state = await existing.getState();
      if (state === 'waiting' || state === 'delayed' || state === 'active') {
        logger.info('Dispatch job already queued (idempotent deduplication)', {
          orderId: normalizedOrderId,
          jobId,
          state,
        });
        return {
          jobId: existing.id,
          status: state,
          deduplicated: true,
        };
      }
      if (state === 'completed' || state === 'failed') {
        await existing.remove();
      }
    }
  }

  const job = await queue.add(
    DISPATCH_JOB_NAME,
    {
      orderId: normalizedOrderId,
      reason,
      excludedRiderIds: excludedRiderIds.map((id) => id.toString()),
      enqueuedAt: new Date().toISOString(),
    },
    {
      jobId,
      attempts: Number(process.env.DISPATCH_JOB_ATTEMPTS) || 5,
      backoff: {
        type: 'exponential',
        delay: Number(process.env.DISPATCH_JOB_BACKOFF_MS) || 3000,
      },
    }
  );

  logger.info('Dispatch job enqueued', {
    orderId: normalizedOrderId,
    jobId: job.id,
    reason,
  });

  return {
    jobId: job.id,
    status: 'waiting',
    deduplicated: false,
  };
};

export const getDispatchQueueStats = async () => {
  try {
    const queue = getDispatchQueue();
    const counts = await queue.getJobCounts(
      'waiting',
      'active',
      'delayed',
      'completed',
      'failed'
    );
    return {
      status: 'connected',
      queueName: DISPATCH_QUEUE_NAME,
      counts,
    };
  } catch (err) {
    logger.error('Failed to fetch dispatch queue stats', { error: err.message });
    return {
      status: 'disconnected',
      queueName: DISPATCH_QUEUE_NAME,
      error: err.message,
    };
  }
};

export const getFailedDispatchJobs = async (start = 0, end = 25) => {
  const queue = getDispatchQueue();
  const jobs = await queue.getFailed(start, end);
  return jobs.map((job) => ({
    jobId: job.id,
    name: job.name,
    data: job.data,
    failedReason: job.failedReason,
    attemptsMade: job.attemptsMade,
    timestamp: job.timestamp,
    finishedOn: job.finishedOn,
  }));
};

export const closeDispatchQueue = async () => {
  if (queueInstance) {
    await queueInstance.close();
    queueInstance = null;
  }
  if (queueConnection) {
    await queueConnection.quit().catch(() => { });
    queueConnection = null;
  }
};
