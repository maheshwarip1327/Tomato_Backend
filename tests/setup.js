import 'dotenv/config';
import mongoose from 'mongoose';
import { connectMongoDB, disconnectMongoDB } from '../src/config/database.js';
import { connectRedis, disconnectRedis, redisClient } from '../src/config/redis.js';
import { closeSocketConnections } from '../src/config/socket.js';
import { closeDispatchQueue, getDispatchQueue } from '../src/queues/dispatchQueue.js';
import { User, Rider, Order, OrderAssignment, LocationHistory } from '../src/models/index.js';

// Ensure test env defaults before connecting
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_tomato_live_2026';
process.env.RIDER_LOCATION_MAX_AGE_SECONDS = process.env.RIDER_LOCATION_MAX_AGE_SECONDS || '30';
process.env.DISPATCH_JOB_ATTEMPTS = '3';
process.env.DISPATCH_JOB_BACKOFF_MS = '200';

import net from 'node:net';

const LOCAL_TEST_HOSTS = ['localhost', '127.0.0.1'];
const LOCAL_TEST_PORT = Number(process.env.TEST_MONGODB_PORT) || 27017;

const isPortReachable = (host, port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });

/**
 * Resolves the local test MongoDB URI. Local developers can run the Docker replica
 * set (rs0) alongside a standalone Windows MongoDB service; on Windows, IPv4
 * 127.0.0.1 may be served by the standalone instance while 'localhost' (IPv6 ::1)
 * reaches the Docker replica set. PROBE_HOST selects whichever member exposes the
 * replica set, so transactions work. Set TEST_MONGODB_URI to override.
 */
const resolveTestMongoUri = async () => {
  if (process.env.TEST_MONGODB_URI) return process.env.TEST_MONGODB_URI;
  const explicitHost = process.env.TEST_MONGODB_HOST;
  const candidates = explicitHost ? [explicitHost] : LOCAL_TEST_HOSTS;
  for (const host of candidates) {
    if (await isPortReachable(host, LOCAL_TEST_PORT)) {
      return `mongodb://${host}:${LOCAL_TEST_PORT}/tomato_live_test?replicaSet=rs0&directConnection=true`;
    }
  }
  return `mongodb://127.0.0.1:${LOCAL_TEST_PORT}/tomato_live_test?replicaSet=rs0&directConnection=true`;
};

export const setupTestEnvironment = async () => {
  const testUri = await resolveTestMongoUri();
  process.env.TEST_MONGODB_URI_RESOLVED = testUri;
  await connectMongoDB(testUri);

  // Ensure indexes (including 2dsphere and partial unique index) are built before tests
  await Promise.all([
    User.init(),
    Rider.init(),
    Order.init(),
    OrderAssignment.init(),
    LocationHistory.init(),
  ]);

  await connectRedis();
};

export const clearTestDatabase = async () => {
  await Promise.all([
    LocationHistory.deleteMany({}),
    OrderAssignment.deleteMany({}),
    Order.deleteMany({}),
    Rider.deleteMany({}),
    User.deleteMany({}),
  ]);

  // Clear Redis test keys (location cache & history throttle) and obliterate queue jobs
  if (redisClient.isOpen) {
    const keys = await redisClient.keys('rider:*');
    if (keys.length > 0) {
      await redisClient.del(keys);
    }
  }

  try {
    const queue = getDispatchQueue();
    await queue.obliterate({ force: true });
  } catch {
    // Queue might be empty or temporarily paused during cleanup
  }
};

export const teardownTestEnvironment = async () => {
  await clearTestDatabase();
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase().catch(() => {});
  }
  await closeDispatchQueue();
  await closeSocketConnections();
  await disconnectRedis();
  await disconnectMongoDB();
};
