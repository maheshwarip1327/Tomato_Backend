import 'dotenv/config';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import logger from './utils/logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const API_SCRIPT = path.join(__dirname, 'server.js');
const WORKER_SCRIPT = path.join(__dirname, 'queues', 'dispatchWorker.js');
const SHUTDOWN_TIMEOUT_MS = Number(process.env.SHUTDOWN_TIMEOUT_MS) || 10000;

let hasStarted = false;

const waitForChildExit = (child) =>
  new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      return resolve();
    }
    child.once('exit', () => resolve());
  });

const terminateChild = (child, signal = 'SIGTERM') => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill(signal);
  } catch {
    // Process may have already exited between check and kill.
  }
};

/**
 * Supervises both the Express API server (src/server.js) and the existing
 * BullMQ dispatch worker (src/queues/dispatchWorker.js) inside one container
 * (e.g., a single Render Web Service).
 *
 * - Reuses existing entrypoints with zero duplicated worker logic.
 * - Shares the exact same environment (MONGODB_URI, REDIS_URL, JWT_SECRET, PORT).
 * - Guarantees only one API process and one worker process are spawned.
 * - Forwards SIGTERM/SIGINT for graceful shutdown of both processes.
 * - Fail-fast: if either child exits unexpectedly, terminates the sibling and
 *   exits non-zero so Render restarts the service instead of running half-broken.
 */
export const startAll = () => {
  if (hasStarted) {
    logger.warn('startAll() called more than once; ignoring duplicate start');
    return null;
  }
  hasStarted = true;
  process.env.SERVICE_NAME = 'tomato-live-supervisor';

  const sharedEnv = { ...process.env };
  const children = new Map();
  let isShuttingDown = false;

  const stopAllAndExit = async (signal, exitCode) => {
    if (isShuttingDown) return;
    isShuttingDown = true;

    logger.info('Stopping API and worker processes', { signal, exitCode });

    const forceTimer = setTimeout(() => {
      logger.error('Graceful shutdown timed out; force-killing remaining child processes');
      for (const child of children.values()) {
        terminateChild(child, 'SIGKILL');
      }
      process.exit(exitCode === 0 ? 1 : exitCode);
    }, SHUTDOWN_TIMEOUT_MS);
    forceTimer.unref();

    const exitPromises = [];
    for (const [name, child] of children.entries()) {
      if (child.exitCode === null && child.signalCode === null) {
        logger.debug(`Forwarding ${signal} to ${name}`, { pid: child.pid });
        terminateChild(child, signal);
        exitPromises.push(waitForChildExit(child));
      }
    }

    await Promise.all(exitPromises);
    clearTimeout(forceTimer);
    logger.info('All supervised processes stopped cleanly', { exitCode });
    process.exit(exitCode);
  };

  const spawnChild = (name, scriptPath, extraEnv = {}) => {
    const child = spawn(process.execPath, [scriptPath], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...sharedEnv, ...extraEnv },
      stdio: 'inherit',
    });

    children.set(name, child);
    logger.info(`Started supervised process: ${name}`, { pid: child.pid, script: path.basename(scriptPath) });

    child.on('error', (err) => {
      logger.error(`Failed to spawn process: ${name}`, { error: err.message });
      if (!isShuttingDown) {
        stopAllAndExit('SIGTERM', 1);
      }
    });

    child.on('exit', (code, signal) => {
      if (isShuttingDown) {
        logger.info(`Process ${name} exited during shutdown`, { code, signal });
        return;
      }

      logger.error(`Process ${name} exited unexpectedly; shutting down sibling to avoid broken state`, {
        code,
        signal,
      });
      const exitCode = typeof code === 'number' && code !== 0 ? code : 1;
      stopAllAndExit('SIGTERM', exitCode);
    });

    return child;
  };

  process.on('SIGTERM', () => stopAllAndExit('SIGTERM', 0));
  process.on('SIGINT', () => stopAllAndExit('SIGINT', 0));

  process.on('unhandledRejection', (reason) => {
    logger.error('Supervisor unhandled promise rejection', {
      reason: reason instanceof Error ? reason.message : String(reason),
      stack: reason instanceof Error ? reason.stack : undefined,
    });
  });

  process.on('uncaughtException', (err) => {
    logger.error('Supervisor uncaught exception', { error: err.message, stack: err.stack });
    stopAllAndExit('SIGTERM', 1);
  });

  // Start the existing API server and existing BullMQ dispatch worker once each.
  spawnChild('api', API_SCRIPT, { SERVICE_NAME: 'tomato-live-api' });
  spawnChild('worker', WORKER_SCRIPT, { SERVICE_NAME: 'tomato-live-worker' });

  return { children };
};

const executedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (__filename === executedFile) {
  startAll();
}
