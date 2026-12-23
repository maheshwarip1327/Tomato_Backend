import { createClient } from 'redis';
import Redis from 'ioredis';
import logger from '../utils/logger.js';

/**
 * Resolves Redis connection settings from environment variables.
 * Priority:
 *  1. REDIS_URL (used on Render and production platforms; supports redis:// and rediss://)
 *  2. REDIS_HOST / REDIS_PORT / REDIS_PASSWORD (local development & test fallback)
 *
 * Never falls back to 127.0.0.1:6379 in production when REDIS_URL and REDIS_HOST are unset.
 */
export const getRedisConfig = () => {
  const rawUrl = process.env.REDIS_URL?.trim();

  if (rawUrl) {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('Invalid REDIS_URL format. Expected a valid redis:// or rediss:// URL.');
    }

    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
      throw new Error(
        `Unsupported REDIS_URL protocol "${parsed.protocol}". Expected "redis:" or "rediss:".`
      );
    }

    return {
      mode: 'url',
      url: rawUrl,
      isTls: parsed.protocol === 'rediss:',
      safeTarget: `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`,
    };
  }

  const rawHost = process.env.REDIS_HOST?.trim();
  const isProduction = process.env.NODE_ENV === 'production';

  if (isProduction && !rawHost) {
    throw new Error(
      'REDIS_URL environment variable is required in production (or explicitly set REDIS_HOST and REDIS_PORT).'
    );
  }

  const host = rawHost || '127.0.0.1';
  const port = Number(process.env.REDIS_PORT) || 6379;
  const rawPassword = process.env.REDIS_PASSWORD?.trim();
  const password = rawPassword || undefined;

  return {
    mode: 'host',
    host,
    port,
    password,
    isTls: false,
    safeTarget: `redis://${host}:${port}`,
  };
};

let nodeRedisInstance = null;

const createNodeRedisClient = () => {
  const config = getRedisConfig();
  const reconnectStrategy = (retries) => {
    if (process.env.NODE_ENV === 'test' && retries > 3) {
      return new Error('Redis test reconnect limit reached');
    }
    return Math.min(retries * 200, 3000);
  };

  const clientOptions =
    config.mode === 'url'
      ? {
          url: config.url,
          socket: {
            ...(config.isTls ? { tls: true } : {}),
            reconnectStrategy,
          },
        }
      : {
          socket: {
            host: config.host,
            port: config.port,
            reconnectStrategy,
          },
          ...(config.password ? { password: config.password } : {}),
        };

  const client = createClient(clientOptions);

  client.on('connect', () =>
    logger.info('Redis client connecting', { target: config.safeTarget, mode: config.mode })
  );
  client.on('ready', () =>
    logger.info('Redis client ready', { target: config.safeTarget, mode: config.mode })
  );
  client.on('error', (err) =>
    logger.error('Redis client error', { target: config.safeTarget, error: err.message })
  );
  client.on('end', () =>
    logger.warn('Redis client disconnected', { target: config.safeTarget })
  );

  return client;
};

const ensureNodeRedisClient = () => {
  if (!nodeRedisInstance) {
    nodeRedisInstance = createNodeRedisClient();
  }
  return nodeRedisInstance;
};

/**
 * Proxy wrapper around the lazily initialized node-redis client.
 * Preserves compatibility with existing imports (`redisClient.isOpen`, `.get`, `.set`, etc.)
 * while ensuring REDIS_URL is read at connection time rather than module import time.
 */
export const redisClient = new Proxy(
  {},
  {
    get(_target, prop) {
      if (!nodeRedisInstance) {
        if (prop === 'isOpen' || prop === 'isReady') return false;
      }
      const client = ensureNodeRedisClient();
      const value = client[prop];
      return typeof value === 'function' ? value.bind(client) : value;
    },
  }
);

export const connectRedis = async () => {
  const client = ensureNodeRedisClient();
  if (!client.isOpen) {
    await client.connect();
  }
  return client;
};

export const disconnectRedis = async () => {
  if (nodeRedisInstance?.isOpen) {
    await nodeRedisInstance.quit();
  }
};

export const getRedisStatus = async () => {
  if (!nodeRedisInstance?.isOpen) {
    return 'disconnected';
  }
  try {
    const ping = await nodeRedisInstance.ping();
    return ping === 'PONG' ? 'connected' : 'disconnected';
  } catch {
    return 'disconnected';
  }
};

/**
 * Creates a dedicated ioredis client instance for BullMQ 6 (Queue, Worker, QueueEvents)
 * and Socket.IO Redis Pub/Sub connections.
 */
export const createIORedisClient = (label = 'bullmq', overrides = {}) => {
  const config = getRedisConfig();
  const baseOptions = {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    retryStrategy: (times) => {
      if (process.env.NODE_ENV === 'test' && times > 3) {
        return null;
      }
      return Math.min(times * 200, 3000);
    },
    ...overrides,
  };

  const client =
    config.mode === 'url'
      ? new Redis(config.url, {
          ...(config.isTls ? { tls: {} } : {}),
          ...baseOptions,
        })
      : new Redis({
          host: config.host,
          port: config.port,
          ...(config.password ? { password: config.password } : {}),
          ...baseOptions,
        });

  client.on('connect', () =>
    logger.debug(`IORedis [${label}] connected`, { target: config.safeTarget, mode: config.mode })
  );
  client.on('ready', () =>
    logger.info(`IORedis [${label}] ready`, { target: config.safeTarget, mode: config.mode })
  );
  client.on('reconnecting', (delay) =>
    logger.warn(`IORedis [${label}] reconnecting`, { target: config.safeTarget, delayMs: delay })
  );
  client.on('close', () =>
    logger.warn(`IORedis [${label}] connection closed`, { target: config.safeTarget })
  );
  client.on('end', () =>
    logger.warn(`IORedis [${label}] connection ended`, { target: config.safeTarget })
  );
  client.on('error', (err) =>
    logger.error(`IORedis [${label}] error`, { target: config.safeTarget, error: err.message })
  );

  return client;
};
