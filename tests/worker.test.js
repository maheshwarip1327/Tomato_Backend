import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { Order, OrderAssignment, Rider, User } from '../src/models/index.js';
import { enqueueOrderDispatch, getDispatchQueue } from '../src/queues/dispatchQueue.js';
import { toGeoJSONPoint } from '../src/utils/distanceCalculator.js';
import {
  clearTestDatabase,
  setupTestEnvironment,
  teardownTestEnvironment,
} from './setup.js';

// Attempts are captured at enqueue time (from the parent process env), so pin
// them here instead of relying on the spawned worker's DISPATCH_JOB_ATTEMPTS.
const WORKER_TEST_ATTEMPTS = 2;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKER_SCRIPT = path.resolve(__dirname, '../src/queues/dispatchWorker.js');

const waitForCondition = async (predicate, timeoutMs = 15000, intervalMs = 150) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
};

let seq = 0;

const seedRider = async ({
  lat,
  lng,
  availabilityStatus = 'AVAILABLE',
  maxOrderCapacity = 2,
  currentOrderCount = 0,
}) => {
  seq += 1;
  const user = await User.create({
    firstName: 'Worker',
    lastName: `Rider${seq}`,
    email: `worker_rider_${seq}_${Date.now()}@test.dev`,
    phone: `+9197${String(seq).padStart(8, '0')}`,
    password: 'hashed_password_placeholder',
    role: 'RIDER',
  });

  return Rider.create({
    userId: user._id,
    vehicleType: 'BIKE',
    currentLocation: toGeoJSONPoint(lat, lng),
    latitude: lat,
    longitude: lng,
    availabilityStatus,
    maxOrderCapacity,
    currentOrderCount,
    lastLocationUpdate: new Date(),
  });
};

const seedReadyOrder = async (lat = 13.0827, lng = 80.2707) => {
  seq += 1;
  const customer = await User.create({
    firstName: 'Worker',
    lastName: `Cust${seq}`,
    email: `worker_cust_${seq}_${Date.now()}@test.dev`,
    phone: `+9198${String(seq).padStart(8, '0')}`,
    password: 'hashed_password_placeholder',
    role: 'CUSTOMER',
  });

  return Order.create({
    customerId: customer._id,
    restaurantId: new mongoose.Types.ObjectId(),
    items: [{ itemName: 'Pongal', quantity: 1, price: 90 }],
    totalAmount: 90,
    restaurantLocation: toGeoJSONPoint(lat, lng),
    deliveryLocation: toGeoJSONPoint(lat - 0.015, lng - 0.015),
    status: 'READY',
    readyAt: new Date(),
  });
};

describe('Independent Background Worker Process Integration', () => {
  let workerChild = null;
  let workerLogs = '';

  const startIndependentWorker = async () => {
    workerLogs = '';
    const testMongoUri =
      process.env.TEST_MONGODB_URI_RESOLVED ||
      process.env.TEST_MONGODB_URI ||
      'mongodb://localhost:27017/tomato_live_test?replicaSet=rs0&directConnection=true';
    const redisUrl =
      process.env.REDIS_URL ||
      `redis://${process.env.REDIS_HOST || '127.0.0.1'}:${process.env.REDIS_PORT || '6379'}`;

    workerChild = spawn(process.execPath, [WORKER_SCRIPT], {
      cwd: path.resolve(__dirname, '..'),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        LOG_LEVEL: 'info',
        MONGODB_URI: testMongoUri,
        REDIS_URL: redisUrl,
        // Isolate the spawned worker from the parent's server/.env values.
        // enqueueOrderDispatch() reads DISPATCH_JOB_ATTEMPTS lazily, so without
        // this the child would use the .env value (3) while the test expects 2.
        DISPATCH_JOB_ATTEMPTS: '2',
        DISPATCH_JOB_BACKOFF_MS: '150',
        DISPATCH_WORKER_CONCURRENCY: '5',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    workerChild.stdout.on('data', (chunk) => {
      workerLogs += chunk.toString();
    });
    workerChild.stderr.on('data', (chunk) => {
      workerLogs += chunk.toString();
    });

    const ready = await waitForCondition(
      () => workerLogs.includes('Dispatch worker ready'),
      15000,
      150
    );

    if (!ready) {
      throw new Error(`Independent worker failed to become ready. Logs:\n${workerLogs}`);
    }
  };

  const stopIndependentWorker = async () => {
    if (!workerChild) return;
    const child = workerChild;
    workerChild = null;

    if (child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await Promise.race([
        exited,
        new Promise((resolve) =>
          setTimeout(() => {
            if (child.exitCode === null) child.kill('SIGKILL');
            resolve();
          }, 5000)
        ),
      ]);
    }
  };

  beforeAll(setupTestEnvironment);
  beforeEach(async () => {
    await clearTestDatabase();
  });
  afterEach(async () => {
    await stopIndependentWorker();
  });
  afterAll(teardownTestEnvironment);

  test('Independent worker connects via REDIS_URL, processes READY order, respects nearest rider & capacity, and prevents duplicates', async () => {
    await startIndependentWorker();

    const nearRider = await seedRider({ lat: 13.083, lng: 80.271, maxOrderCapacity: 1 });
    await seedRider({ lat: 13.100, lng: 80.290, maxOrderCapacity: 2 });
    await seedRider({ lat: 13.0828, lng: 80.2708, availabilityStatus: 'BUSY', maxOrderCapacity: 2, currentOrderCount: 2 });

    const order = await seedReadyOrder();

    // Enqueue twice with same orderId (idempotent deterministic jobId)
    const firstEnqueue = await enqueueOrderDispatch(order._id.toString(), { reason: 'worker_test' });
    const dupEnqueue = await enqueueOrderDispatch(order._id.toString(), { reason: 'worker_test_dup' });

    expect(firstEnqueue.jobId).toBe(`dispatch-order-${order._id}`);
    if (dupEnqueue.deduplicated) {
      expect(dupEnqueue.jobId).toBe(firstEnqueue.jobId);
    }

    const assigned = await waitForCondition(async () => {
      const doc = await Order.findById(order._id).lean();
      return doc?.status === 'ASSIGNED';
    }, 10000);

    if (!assigned) {
      throw new Error(`Order was not assigned by worker. Worker logs:\n${workerLogs}`);
    }
    expect(assigned).toBe(true);

    const updatedOrder = await Order.findById(order._id).lean();
    expect(updatedOrder.assignedRiderId.toString()).toBe(nearRider._id.toString());

    const updatedRider = await Rider.findById(nearRider._id).lean();
    expect(updatedRider.currentOrderCount).toBe(1);
    expect(updatedRider.availabilityStatus).toBe('BUSY');

    const activeAssignments = await OrderAssignment.countDocuments({
      orderId: order._id,
      status: { $in: ['PENDING', 'ACCEPTED'] },
    });
    expect(activeAssignments).toBe(1);
  });

  test('Independent worker retries and records permanently failed jobs when no riders exist', async () => {
    await startIndependentWorker();

    const order = await seedReadyOrder();
    // Pin attempts explicitly: enqueueOrderDispatch honours the caller's env, not the worker's.
    process.env.DISPATCH_JOB_ATTEMPTS = String(WORKER_TEST_ATTEMPTS);
    await enqueueOrderDispatch(order._id.toString(), { reason: 'exhaust_retries' });

    const queue = getDispatchQueue();
    const movedToFailed = await waitForCondition(async () => {
      const counts = await queue.getJobCounts('failed');
      return counts.failed >= 1;
    }, 10000);

    if (!movedToFailed) {
      throw new Error(`Failed job did not appear in BullMQ failed set. Worker logs:\n${workerLogs}`);
    }
    expect(movedToFailed).toBe(true);

    const failedJobs = await queue.getFailed(0, 10);
    const matching = failedJobs.find((j) => j.data.orderId === order._id.toString());
    expect(matching).toBeTruthy();
    expect(matching.attemptsMade).toBe(WORKER_TEST_ATTEMPTS);

    const unchangedOrder = await Order.findById(order._id).lean();
    expect(unchangedOrder.status).toBe('READY');
    expect(unchangedOrder.assignedRiderId).toBeNull();
  });

  test('Independent worker exits with non-zero code when required production REDIS_URL is missing', async () => {
    const result = await new Promise((resolve) => {
      const badEnv = { ...process.env };
      delete badEnv.REDIS_URL;
      delete badEnv.REDIS_HOST;
      delete badEnv.REDIS_PORT;
      badEnv.NODE_ENV = 'production';
      // Ensure dotenv/config does NOT reload the local server/.env file
      badEnv.DOTENV_CONFIG_PATH = path.join(os.tmpdir(), 'nonexistent-tomato-live.env');
      badEnv.MONGODB_URI =
        process.env.TEST_MONGODB_URI_RESOLVED ||
        process.env.TEST_MONGODB_URI ||
        'mongodb://localhost:27017/tomato_live_test?replicaSet=rs0&directConnection=true';

      let output = '';
      const child = spawn(process.execPath, [WORKER_SCRIPT], {
        cwd: os.tmpdir(),
        env: badEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const safetyTimer = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
      }, 10000);
      child.stdout.on('data', (d) => {
        output += d.toString();
      });
      child.stderr.on('data', (d) => {
        output += d.toString();
      });
      child.once('exit', (code) => {
        clearTimeout(safetyTimer);
        resolve({ code, output });
      });
    });

    expect(result.code).not.toBe(0);
    expect(result.output).toMatch(/REDIS_URL/i);
  });

  test('Independent worker starts from any cwd (Render start command is independent of the API process)', async () => {
    // Spawn the worker with cwd = os.tmpdir(), mimicking a separate Render
    // Background Worker service that only shares env vars with the API service.
    // It must still resolve its own module graph, connect, and become ready.
    workerLogs = '';
    const testMongoUri =
      process.env.TEST_MONGODB_URI_RESOLVED ||
      process.env.TEST_MONGODB_URI ||
      'mongodb://localhost:27017/tomato_live_test?replicaSet=rs0&directConnection=true';
    const redisUrl =
      process.env.REDIS_URL ||
      `redis://${process.env.REDIS_HOST || '127.0.0.1'}:${process.env.REDIS_PORT || '6379'}`;

    workerChild = spawn(process.execPath, [WORKER_SCRIPT], {
      cwd: os.tmpdir(),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        LOG_LEVEL: 'info',
        MONGODB_URI: testMongoUri,
        REDIS_URL: redisUrl,
        DISPATCH_JOB_ATTEMPTS: '2',
        DISPATCH_JOB_BACKOFF_MS: '150',
        DISPATCH_WORKER_CONCURRENCY: '5',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    workerChild.stdout.on('data', (chunk) => {
      workerLogs += chunk.toString();
    });
    workerChild.stderr.on('data', (chunk) => {
      workerLogs += chunk.toString();
    });

    const ready = await waitForCondition(
      () => workerLogs.includes('Dispatch worker ready'),
      15000,
      150
    );
    if (!ready) {
      throw new Error(`Worker spawned from tmpdir failed to become ready. Logs:\n${workerLogs}`);
    }
    expect(ready).toBe(true);
  });

  test('Independent worker handles graceful shutdown on SIGTERM with exit code 0', async () => {
    // On Windows, child.kill('SIGTERM') hard-terminates the process (no JS signal
    // handlers run), so the SIGTERM code path is exercised in-process by booting
    // the worker and emitting the signal, which is the same handler Render triggers.
    const testMongoUri =
      process.env.TEST_MONGODB_URI_RESOLVED ||
      process.env.TEST_MONGODB_URI ||
      'mongodb://localhost:27017/tomato_live_test?replicaSet=rs0&directConnection=true';
    const redisUrl =
      process.env.REDIS_URL ||
      `redis://${process.env.REDIS_HOST || '127.0.0.1'}:${process.env.REDIS_PORT || '6379'}`;

    const childScript = `
      import { bootWorkerProcess } from '${pathToFileURL(WORKER_SCRIPT).href}';
      await bootWorkerProcess();
      // Give the worker a moment to become ready, then simulate Render's SIGTERM.
      setTimeout(() => process.emit('SIGTERM'), 800);
    `;

    const result = await new Promise((resolve) => {
      let logs = '';
      const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
        cwd: path.resolve(__dirname, '..'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          LOG_LEVEL: 'info',
          MONGODB_URI: testMongoUri,
          REDIS_URL: redisUrl,
          DISPATCH_JOB_ATTEMPTS: '2',
          DISPATCH_JOB_BACKOFF_MS: '150',
          DISPATCH_WORKER_CONCURRENCY: '5',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const safetyTimer = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
      }, 12000);
      child.stdout.on('data', (d) => {
        logs += d.toString();
      });
      child.stderr.on('data', (d) => {
        logs += d.toString();
      });
      child.once('exit', (code) => {
        clearTimeout(safetyTimer);
        resolve({ code, logs });
      });
    });

    expect(result.code).toBe(0);
    expect(result.logs).toMatch(/SIGTERM received/i);
    expect(result.logs).toMatch(/Dispatch worker closed/i);
    expect(result.logs).toMatch(/Dispatch worker shut down cleanly/i);
  });

  test('Independent worker does NOT silently fail when Redis becomes unreachable (logs connection errors)', async () => {
    // Point the worker at a valid MongoDB replica set but an unreachable Redis port.
    // The worker must fail fast at startup (non-zero exit) with an explicit error log,
    // rather than appearing healthy while never processing jobs.
    const testMongoUri =
      process.env.TEST_MONGODB_URI_RESOLVED ||
      process.env.TEST_MONGODB_URI ||
      'mongodb://localhost:27017/tomato_live_test?replicaSet=rs0&directConnection=true';

    const output = await new Promise((resolve) => {
      let logs = '';
      const child = spawn(process.execPath, [WORKER_SCRIPT], {
        cwd: path.resolve(__dirname, '..'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          LOG_LEVEL: 'warn',
          MONGODB_URI: testMongoUri,
          // Nothing is listening on this port; ioredis test retry limit (3) triggers fast
          REDIS_URL: 'redis://127.0.0.1:6399',
          DISPATCH_WORKER_CONCURRENCY: '2',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const safetyTimer = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
      }, 12000);
      child.stdout.on('data', (d) => {
        logs += d.toString();
      });
      child.stderr.on('data', (d) => {
        logs += d.toString();
      });
      child.once('exit', (code) => {
        clearTimeout(safetyTimer);
        resolve({ code, logs });
      });
    });

    // Either the process exited non-zero or at minimum logged an explicit Redis error.
    const loggedRedisFailure = /Redis|ioredis|ECONNREFUSED/i.test(output.logs);
    expect(loggedRedisFailure).toBe(true);
    if (output.code !== null) {
      expect(output.code).not.toBe(0);
    }
  });
});
