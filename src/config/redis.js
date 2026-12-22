import { createClient } from 'redis';
import Redis from 'ioredis';
import logger from '../utils/logger.js';

const getRedisConfig = () => {
  const host = process.env.REDIS_HOST || '127.0.0.1';
  const port = Number(process.env.REDIS_PORT) || 6379;
  const rawPassword = process.env.REDIS_PASSWORD;
  const password = rawPassword && rawPassword.trim() !== '' ? rawPassword.trim() : undefined;

  return { host, port, password };
};

export const redisClient = createClient({
  socket: {
    host: getRedisConfig().host,
    port: getRedisConfig().port,
    reconnectStrategy: (retries) => {
      if (process.env.NODE_ENV === 'test' && retries > 3) {
        return new Error('Redis test reconnect limit reached');
      }
      return Math.min(retries * 200, 3000);
    },
  },
  ...(getRedisConfig().password ? { password: getRedisConfig().password } : {}),
});

redisClient.on('connect', () => logger.info('Redis client connecting'));
redisClient.on('ready', () => logger.info('Redis client ready'));
redisClient.on('error', (err) => logger.error('Redis client error', { error: err.message }));
redisClient.on('end', () => logger.warn('Redis client disconnected'));

export const connectRedis = async () => {
  if (!redisClient.isOpen) {
    await redisClient.connect();
  }
  return redisClient;
};

export const disconnectRedis = async () => {
  if (redisClient.isOpen) {
    await redisClient.quit();
  }
};

export const getRedisStatus = async () => {
  if (!redisClient.isOpen) {
    return 'disconnected';
  }
  try {
    const ping = await redisClient.ping();
    return ping === 'PONG' ? 'connected' : 'disconnected';
  } catch {
    return 'disconnected';
  }
};

/**
 * Creates a dedicated ioredis client instance for BullMQ 6 (ESM-safe)
 * or Redis Pub/Sub connections.
 */
export const createIORedisClient = (label = 'bullmq', overrides = {}) => {
  const { host, port, password } = getRedisConfig();
  const client = new Redis({
    host,
    port,
    ...(password ? { password } : {}),
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    retryStrategy: (times) => {
      if (process.env.NODE_ENV === 'test' && times > 3) {
        return null;
      }
      return Math.min(times * 200, 3000);
    },
    ...overrides,
  });

  client.on('connect', () => logger.debug(`IORedis [${label}] connected`));
  client.on('error', (err) => logger.error(`IORedis [${label}] error`, { error: err.message }));

  return client;
};
