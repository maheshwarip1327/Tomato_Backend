import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { Order, Rider, User } from '../src/models/index.js';
import { toGeoJSONPoint } from '../src/utils/distanceCalculator.js';
import {
  clearTestDatabase,
  setupTestEnvironment,
  teardownTestEnvironment,
} from './setup.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const START_ALL_SCRIPT = path.resolve(__dirname, '../src/startAll.js');

const waitForCondition = async (predicate, timeoutMs = 20000, intervalMs = 150) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
};

describe('Combined API + Worker Supervisor (startAll.js)', () => {
  let child = null;
  let logs = '';

  const stopChild = async () => {
    if (!child) return;
    const proc = child;
    child = null;
    if (proc.exitCode === null) {
      let killTimer;
      const exited = new Promise((resolve) => proc.once('exit', resolve));
      const timeout = new Promise((resolve) => {
        killTimer = setTimeout(() => {
          if (proc.exitCode === null) proc.kill('SIGKILL');
          resolve();
        }, 5000);
        killTimer.unref?.();
      });
      proc.kill('SIGTERM');
      await Promise.race([exited, timeout]);
      clearTimeout(killTimer);
    }
  };

  beforeAll(setupTestEnvironment);
  beforeEach(async () => {
    await clearTestDatabase();
    logs = '';
  });
  afterEach(async () => {
    await stopChild();
  });
  afterAll(teardownTestEnvironment);

  test('Starts single API + single worker on assigned PORT, serves /api/health, and dispatches READY orders', async () => {
    const port = 5067;
    const mongoUri =
      process.env.TEST_MONGODB_URI_RESOLVED ||
      process.env.TEST_MONGODB_URI ||
      'mongodb://127.0.0.1:27017/tomato_live_test?replicaSet=rs0&directConnection=true';
    const redisUrl =
      process.env.REDIS_URL ||
      `redis://${process.env.REDIS_HOST || '127.0.0.1'}:${process.env.REDIS_PORT || '6379'}`;

    child = spawn(process.execPath, [START_ALL_SCRIPT], {
      cwd: path.resolve(__dirname, '..'),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        LOG_LEVEL: 'info',
        PORT: String(port),
        MONGODB_URI: mongoUri,
        REDIS_URL: redisUrl,
        JWT_SECRET: 'supervisor_test_secret_2026',
        DISPATCH_WORKER_CONCURRENCY: '5',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout.on('data', (d) => {
      logs += d.toString();
    });
    child.stderr.on('data', (d) => {
      logs += d.toString();
    });

    // Wait for both API listening and worker ready
    const bothReady = await waitForCondition(
      () =>
        logs.includes(`listening on http://localhost:${port}`) &&
        logs.includes('Dispatch worker ready'),
      20000,
      150
    );
    if (!bothReady) {
      throw new Error(`startAll did not become ready. Logs:\n${logs}`);
    }

    // Confirm exactly ONE worker was started (no duplicates)
    const workerStartMatches = logs.match(/Started supervised process: worker/g) || [];
    expect(workerStartMatches).toHaveLength(1);

    // 1. Verify /api/health responds 200 on assigned PORT
    const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = await healthRes.json();
    expect(healthJson.success).toBe(true);
    expect(healthJson.data.services.mongodb.status).toBe('connected');
    expect(healthJson.data.services.redis.status).toBe('connected');
    expect(healthJson.data.services.queue.status).toBe('connected');

    // 2. Register customer, admin, and nearby rider through the running API
    const postJson = async (urlPath, body, token = null) => {
      const r = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    };

    const stamp = Date.now();
    const admin = (
      await postJson('/api/auth/register', {
        firstName: 'Sup',
        lastName: 'Admin',
        email: `sup_admin_${stamp}@test.dev`,
        phone: `+9181${String(stamp).slice(-8)}`,
        password: 'Password@123',
        role: 'ADMIN',
      })
    ).body.data;

    const customer = (
      await postJson('/api/auth/register', {
        firstName: 'Sup',
        lastName: 'Cust',
        email: `sup_cust_${stamp}@test.dev`,
        phone: `+9182${String(stamp).slice(-8)}`,
        password: 'Password@123',
        role: 'CUSTOMER',
      })
    ).body.data;

    const rider = (
      await postJson('/api/auth/register', {
        firstName: 'Sup',
        lastName: 'Rider',
        email: `sup_rider_${stamp}@test.dev`,
        phone: `+9183${String(stamp).slice(-8)}`,
        password: 'Password@123',
        role: 'RIDER',
        vehicleType: 'BIKE',
        latitude: 13.0825,
        longitude: 80.2712,
        maxOrderCapacity: 2,
      })
    ).body.data;

    // 3. Create order and mark READY via HTTP
    const created = await postJson(
      '/api/orders',
      {
        restaurantId: new mongoose.Types.ObjectId().toString(),
        items: [{ itemName: 'Pongal', quantity: 1, price: 90 }],
        restaurantLocation: { latitude: 13.082, longitude: 80.271 },
        deliveryLocation: { latitude: 13.065, longitude: 80.255 },
      },
      customer.token
    );
    expect(created.status).toBe(201);
    const orderId = created.body.data.order._id;

    const readyRes = await fetch(`http://127.0.0.1:${port}/api/orders/${orderId}/ready`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(readyRes.status).toBe(200);

    // 4. Verify the supervised worker picks up the job and assigns the rider
    const assigned = await waitForCondition(async () => {
      const order = await Order.findById(orderId).lean();
      return order?.status === 'ASSIGNED';
    }, 10000);

    expect(assigned).toBe(true);
    const finalOrder = await Order.findById(orderId).lean();
    expect(finalOrder.assignedRiderId.toString()).toBe(rider.rider._id);

    const updatedRider = await Rider.findById(rider.rider._id).lean();
    expect(updatedRider.currentOrderCount).toBe(1);
    const userExists = await User.exists({ _id: customer.user._id });
    expect(userExists).toBeTruthy();
  });

  test('Fails fast and exits non-zero when required production REDIS_URL is missing', async () => {
    const result = await new Promise((resolve) => {
      const badEnv = { ...process.env };
      delete badEnv.REDIS_URL;
      delete badEnv.REDIS_HOST;
      delete badEnv.REDIS_PORT;
      badEnv.NODE_ENV = 'production';
      badEnv.PORT = '5068';
      badEnv.DOTENV_CONFIG_PATH = path.join(os.tmpdir(), 'nonexistent-startall.env');
      badEnv.MONGODB_URI =
        process.env.TEST_MONGODB_URI_RESOLVED ||
        process.env.TEST_MONGODB_URI ||
        'mongodb://127.0.0.1:27017/tomato_live_test?replicaSet=rs0&directConnection=true';

      let output = '';
      const proc = spawn(process.execPath, [START_ALL_SCRIPT], {
        cwd: os.tmpdir(),
        env: badEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const timer = setTimeout(() => {
        if (proc.exitCode === null) proc.kill('SIGKILL');
      }, 12000);
      timer.unref?.();

      proc.stdout.on('data', (d) => {
        output += d.toString();
      });
      proc.stderr.on('data', (d) => {
        output += d.toString();
      });
      proc.once('exit', (code) => {
        clearTimeout(timer);
        resolve({ code, output });
      });
    });

    expect(result.code).not.toBe(0);
    expect(result.output).toMatch(/exited unexpectedly|REDIS_URL/i);
  });
});
