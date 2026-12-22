import { QueueEvents } from 'bullmq';
import { createIORedisClient } from '../config/redis.js';
import { DISPATCH_QUEUE_NAME } from '../utils/constants.js';
import logger from '../utils/logger.js';

let queueEventsInstance = null;
let queueEventsConnection = null;

export const startQueueEventsListener = () => {
  if (queueEventsInstance) return queueEventsInstance;

  queueEventsConnection = createIORedisClient('dispatch-queue-events');
  queueEventsInstance = new QueueEvents(DISPATCH_QUEUE_NAME, {
    connection: queueEventsConnection,
  });

  queueEventsInstance.on('waiting', ({ jobId }) => {
    logger.debug('Dispatch job waiting', { jobId });
  });

  queueEventsInstance.on('active', ({ jobId }) => {
    logger.debug('Dispatch job active', { jobId });
  });

  queueEventsInstance.on('completed', ({ jobId, returnvalue }) => {
    logger.info('Dispatch job completed', { jobId, returnvalue });
  });

  queueEventsInstance.on('failed', ({ jobId, failedReason }) => {
    logger.warn('Dispatch job attempt failed', { jobId, failedReason });
  });

  queueEventsInstance.on('retries-exhausted', ({ jobId, attemptsMade }) => {
    logger.error('Dispatch job retries exhausted', { jobId, attemptsMade });
  });

  queueEventsInstance.on('error', (err) => {
    logger.error('QueueEvents error', { error: err.message });
  });

  return queueEventsInstance;
};

export const closeQueueEventsListener = async () => {
  if (queueEventsInstance) {
    await queueEventsInstance.close();
    queueEventsInstance = null;
  }
  if (queueEventsConnection) {
    await queueEventsConnection.quit().catch(() => {});
    queueEventsConnection = null;
  }
};
