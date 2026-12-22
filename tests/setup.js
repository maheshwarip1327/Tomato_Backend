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

const DEFAULT_TEST_URI =
  process.env.TEST_MONGODB_URI ||
  'mongodb://127.0.0.1:27017/tomato_live_test?replicaSet=rs0&directConnection=true';

export const setupTestEnvironment = async () => {
  await connectMongoDB(DEFAULT_TEST_URI);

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
