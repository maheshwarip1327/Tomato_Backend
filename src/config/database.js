import mongoose from 'mongoose';
import logger from '../utils/logger.js';

const PRODUCTION_DB_NAME = 'Tomato';

/**
 * Safely extracts the database name from a MongoDB URI without exposing credentials.
 */
const extractDbNameFromUri = (uri) => {
  try {
    const parsed = new URL(uri);
    const pathname = parsed.pathname.replace(/^\/+/, '');
    return pathname ? decodeURIComponent(pathname.split('/')[0]) : null;
  } catch {
    return null;
  }
};

/**
 * Resolves the effective MongoDB database name.
 * - Explicit MONGODB_DB_NAME env var wins when set.
 * - In production, if the URI specifies lowercase "tomato", normalize it to
 *   "Tomato" to match the existing case-sensitive Atlas database.
 * - Local development and test database names (e.g., tomato_live, tomato_live_test)
 *   are left unchanged.
 */
export const resolveDatabaseName = (uri, env = process.env) => {
  const explicitDbName = env.MONGODB_DB_NAME?.trim();
  if (explicitDbName) {
    return explicitDbName;
  }

  const uriDbName = extractDbNameFromUri(uri);
  if (
    env.NODE_ENV === 'production' &&
    uriDbName &&
    uriDbName.toLowerCase() === 'tomato' &&
    uriDbName !== PRODUCTION_DB_NAME
  ) {
    return PRODUCTION_DB_NAME;
  }

  return uriDbName || undefined;
};

let listenersRegistered = false;

const registerListeners = () => {
  if (listenersRegistered) return;
  listenersRegistered = true;

  mongoose.connection.on('connected', () => {
    logger.info('MongoDB connected', {
      db: mongoose.connection.name,
      host: mongoose.connection.host,
    });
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

  const uriDbName = extractDbNameFromUri(uri);
  const dbName = resolveDatabaseName(uri);

  if (uriDbName && dbName && uriDbName !== dbName) {
    logger.warn('Normalizing MongoDB database name case to match existing database', {
      from: uriDbName,
      to: dbName,
    });
  }

  await mongoose.connect(uri, {
    ...(dbName ? { dbName } : {}),
    serverSelectionTimeoutMS: Number(process.env.MONGODB_SERVER_SELECTION_TIMEOUT_MS) || 5000,
    maxPoolSize: Number(process.env.MONGODB_MAX_POOL_SIZE) || 50,
    minPoolSize: Number(process.env.MONGODB_MIN_POOL_SIZE) || 5,
    autoIndex: process.env.NODE_ENV !== 'production',
    ...(shouldUseDirect ? { directConnection: true } : {}),
  });

  logger.info('MongoDB connection ready', {
    db: mongoose.connection.name,
    host: mongoose.connection.host,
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
