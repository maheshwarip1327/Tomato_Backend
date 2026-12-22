import 'dotenv/config';
import http from 'node:http';
import app from './app.js';
import { connectMongoDB, disconnectMongoDB } from './config/database.js';
import { connectRedis, disconnectRedis } from './config/redis.js';
import {
  closeSocketConnections,
  initializeSocketIO,
  registerSocketHandlers,
} from './config/socket.js';
import { closeDispatchQueue } from './queues/dispatchQueue.js';
import { updateRiderLocation } from './services/locationService.js';
import { acceptAssignment, rejectAssignment } from './services/dispatchService.js';
import logger from './utils/logger.js';

process.env.SERVICE_NAME = 'tomato-live-api';

const PORT = Number(process.env.PORT) || 5000;
const httpServer = http.createServer(app);

let isShuttingDown = false;

const shutdown = async (signal) => {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info(`${signal} received. Shutting down API server gracefully...`);

  const forceExitTimer = setTimeout(() => {
    logger.error('Graceful shutdown timed out; forcing exit');
    process.exit(1);
  }, 10000);
  forceExitTimer.unref();

  try {
    await new Promise((resolve) => httpServer.close(resolve));
    await closeSocketConnections();
    await closeDispatchQueue();
    await disconnectRedis();
    await disconnectMongoDB();
    logger.info('API server shut down cleanly');
    process.exit(0);
  } catch (err) {
    logger.error('Error during shutdown', { error: err.message });
    process.exit(1);
  }
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled Promise Rejection', {
    reason: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error ? reason.stack : undefined,
  });
});

process.on('uncaughtException', (err) => {
  logger.error('Uncaught Exception', { error: err.message, stack: err.stack });
  shutdown('uncaughtException');
});

const start = async () => {
  try {
    await connectMongoDB();
    await connectRedis();

    registerSocketHandlers({
      onLocationUpdate: updateRiderLocation,
      onAssignmentAccepted: acceptAssignment,
      onAssignmentRejected: rejectAssignment,
    });

    await initializeSocketIO(httpServer);

    httpServer.listen(PORT, () => {
      logger.info(`Tomato Live API server listening on http://localhost:${PORT}`, {
        environment: process.env.NODE_ENV || 'development',
      });
    });
  } catch (err) {
    logger.error('Failed to start API server', { error: err.message, stack: err.stack });
    process.exit(1);
  }
};

start();
