import { getMongoStatus } from '../config/database.js';
import { getRedisStatus } from '../config/redis.js';
import { getDispatchQueueStats } from '../queues/dispatchQueue.js';

export const healthCheck = async (_req, res) => {
  const [mongodb, redis, queue] = await Promise.all([
    getMongoStatus(),
    getRedisStatus(),
    getDispatchQueueStats(),
  ]);

  const isHealthy =
    mongodb.status === 'connected' &&
    redis === 'connected' &&
    queue.status === 'connected';

  const statusCode = isHealthy ? 200 : 503;

  return res.status(statusCode).json({
    success: isHealthy,
    message: isHealthy
      ? 'All critical services are healthy'
      : 'One or more critical services are unavailable',
    data: {
      status: isHealthy ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
      services: {
        server: 'running',
        mongodb,
        redis: { status: redis },
        queue,
      },
    },
  });
};
