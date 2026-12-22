import mongoose from 'mongoose';
import logger from '../utils/logger.js';

let listenersRegistered = false;

const registerListeners = () => {
  if (listenersRegistered) return;
  listenersRegistered = true;

  mongoose.connection.on('connected', () => {
    logger.info('MongoDB connected', { db: mongoose.connection.name });
  });

  mongoose.connection.on('error', (err) => {
    logger.error('MongoDB connection error', { error: err.message });
  });

  mongoose.connection.on('disconnected', () => {
    logger.warn('MongoDB disconnected');
  });
};

export const connectMongoDB = async (customUri = null) => {
  const uri = customUri || process.env.MONGODB_URI;
  if (!uri) {
    throw new Error('MONGODB_URI environment variable is not defined');
  }

  registerListeners();

  const shouldUseDirect =
    uri.includes('directConnection=true') ||
    (process.env.NODE_ENV === 'development' && uri.includes('127.0.0.1'));

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: Number(process.env.MONGODB_SERVER_SELECTION_TIMEOUT_MS) || 5000,
    maxPoolSize: Number(process.env.MONGODB_MAX_POOL_SIZE) || 50,
    minPoolSize: Number(process.env.MONGODB_MIN_POOL_SIZE) || 5,
    autoIndex: process.env.NODE_ENV !== 'production',
    ...(shouldUseDirect ? { directConnection: true } : {}),
  });

  return mongoose.connection;
};

export const disconnectMongoDB = async () => {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.connection.close();
  }
};

export const getMongoStatus = async () => {
  const stateMap = {
    0: 'disconnected',
    1: 'connected',
    2: 'connecting',
    3: 'disconnecting',
  };

  const state = stateMap[mongoose.connection.readyState] || 'unknown';
  let replicaSet = null;
  let transactionsSupported = false;

  if (mongoose.connection.readyState === 1 && mongoose.connection.db) {
    try {
      const hello = await mongoose.connection.db.admin().command({ hello: 1 });
      replicaSet = hello.setName || null;
      transactionsSupported = Boolean(hello.setName || hello.msg === 'isdbgrid');
    } catch (err) {
      logger.warn('Failed to inspect MongoDB topology', { error: err.message });
    }
  }

  return {
    status: state,
    replicaSet,
    transactionsSupported,
  };
};

export default connectMongoDB;
