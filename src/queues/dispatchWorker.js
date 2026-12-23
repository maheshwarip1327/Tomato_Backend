import 'dotenv/config';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Worker } from 'bullmq';
import { connectMongoDB, disconnectMongoDB } from '../config/database.js';
import { connectRedis, createIORedisClient, disconnectRedis } from '../config/redis.js';
import { closeSocketConnections } from '../config/socket.js';
import { dispatchOrder } from '../services/dispatchService.js';
import { closeDispatchQueue } from './dispatchQueue.js';
import { startQueueEventsListener, closeQueueEventsListener } from './queueEvents.js';
import { DISPATCH_QUEUE_NAME } from '../utils/constants.js';
import logger from '../utils/logger.js';

let workerInstance = null;
let workerConnection = null;

export const processDispatchJob = async (job) => {
  const { orderId, excludedRiderIds = [], reason } = job.data;
  logger.info('Processing dispatch job', {
    jobId: job.id,
    orderId,
    attempt: job.attemptsMade + 1,
    maxAttempts: job.opts.attempts,
    reason,
  });

  const result = await dispatchOrder(orderId, { excludedRiderIds });
  return result;
};

export const createDispatchWorker = (overrides = {}) => {
  workerConnection = createIORedisClient('dispatch-worker');
  const concurrency =
    Number(overrides.concurrency) || Number(process.env.DISPATCH_WORKER_CONCURRENCY) || 10;

  workerInstance = new Worker(DISPATCH_QUEUE_NAME, processDispatchJob, {
    connection: workerConnection,
    concurrency,
    lockDuration: 30000,
    ...overrides,
  });

  workerInstance.on('ready', () => {
    logger.info('Dispatch worker ready', {
      queue: DISPATCH_QUEUE_NAME,
      concurrency,
    });
  });

  workerInstance.on('completed', (job, result) => {
    logger.info('Worker finished dispatch job', {
      jobId: job.id,
      orderId: job.data.orderId,
      result,
    });
  });

  workerInstance.on('failed', (job, err) => {
    logger.warn('Worker dispatch job failed', {
      jobId: job?.id,
      orderId: job?.data?.orderId,
      attemptsMade: job?.attemptsMade,
      maxAttempts: job?.opts?.attempts,
      error: err.message,
    });
  });

  workerInstance.on('error', (err) => {
    logger.error('Dispatch worker error', { error: err.message });
  });

  workerInstance.on('stalled', (jobId) => {
    logger.warn('Dispatch worker job stalled and will be retried', { jobId });
  });

  workerInstance.on('closed', () => {
    logger.info('Dispatch worker closed');
  });

  return workerInstance;
};

export const closeDispatchWorker = async () => {
  if (workerInstance) {
    await workerInstance.close();
    workerInstance = null;
  }
  if (workerConnection) {
    await workerConnection.quit().catch(() => {});
    workerConnection = null;
  }
};

export const bootWorkerProcess = async () => {
  process.env.SERVICE_NAME = 'tomato-live-worker';
  let isShuttingDown = false;

  const shutdown = async (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;

    logger.info(`${signal} received. Shutting down dispatch worker gracefully...`);
    const forceExitTimer = setTimeout(() => {
      logger.error('Worker graceful shutdown timed out; forcing exit');
      process.exit(1);
    }, 10000);
    forceExitTimer.unref();

    try {
      await closeDispatchWorker();
      await closeQueueEventsListener();
      await closeDispatchQueue();
      await closeSocketConnections();
      await disconnectRedis();
      await disconnectMongoDB();
      logger.info('Dispatch worker shut down cleanly');
      process.exit(0);
    } catch (err) {
      logger.error('Error during worker shutdown', { error: err.message });
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  process.on('unhandledRejection', (reason) => {
    logger.error('Worker unhandled promise rejection', {
      reason: reason instanceof Error ? reason.message : String(reason),
      stack: reason instanceof Error ? reason.stack : undefined,
    });
  });

  process.on('uncaughtException', (err) => {
    logger.error('Worker uncaught exception', { error: err.message, stack: err.stack });
    shutdown('uncaughtException');
  });

  try {
    await connectMongoDB();
    await connectRedis();
    startQueueEventsListener();
    createDispatchWorker();

    logger.info('Tomato Live Dispatch Worker process started successfully');
  } catch (err) {
    logger.error('Failed to start dispatch worker', { error: err.message, stack: err.stack });
    process.exit(1);
  }
};

// Only auto-boot when executed directly via `node src/queues/dispatchWorker.js`
const currentFile = fileURLToPath(import.meta.url);
const executedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (currentFile === executedFile) {
  bootWorkerProcess();
}
