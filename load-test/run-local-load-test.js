/**
 * Controlled Local Load Test Runner (Node.js)
 *
 * Used when `k6` is not installed locally to measure real HTTP + BullMQ + MongoDB
 * dispatch performance against an isolated local test database and Redis instance.
 *
 * Safety: refuses to run against non-localhost URLs. Never touches production.
 */
import 'dotenv/config';
import { performance } from 'node:perf_hooks';
import mongoose from 'mongoose';
import bcrypt from 'bcrypt';
import { connectMongoDB, disconnectMongoDB } from '../src/config/database.js';
import { connectRedis, disconnectRedis } from '../src/config/redis.js';
import { closeDispatchQueue, getDispatchQueue } from '../src/queues/dispatchQueue.js';
import { User, Rider, Order, OrderAssignment } from '../src/models/index.js';
import { toGeoJSONPoint } from '../src/utils/distanceCalculator.js';

const BASE_URL = process.env.LOAD_BASE_URL || 'http://127.0.0.1:5059';
const TOTAL_ORDERS = Number(process.env.LOAD_TOTAL_ORDERS) || 120;
const CONCURRENCY = Number(process.env.LOAD_CONCURRENCY) || 12;
const RIDER_COUNT = Number(process.env.LOAD_RIDER_COUNT) || 50;
const RIDER_CAPACITY = Number(process.env.LOAD_RIDER_CAPACITY) || 4;
const CUSTOMER_COUNT = Number(process.env.LOAD_CUSTOMER_COUNT) || 10;
const GPS_UPDATES = Number(process.env.LOAD_GPS_UPDATES) || 40;

if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(BASE_URL)) {
  console.error(`Refusing to run local load test against non-local URL: ${BASE_URL}`);
  process.exit(1);
}

const percentile = (sorted, p) => {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[idx] * 100) / 100;
};

const summarize = (values) => {
  if (values.length === 0) {
    return { count: 0, avgMs: 0, minMs: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    avgMs: Math.round((sum / sorted.length) * 100) / 100,
    minMs: Math.round(sorted[0] * 100) / 100,
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: Math.round(sorted[sorted.length - 1] * 100) / 100,
  };
};

const postJson = async (path, body, token = null) => {
  const start = performance.now();
  const res = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const elapsed = performance.now() - start;
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, elapsed, json };
};

const patchJson = async (path, token) => {
  const start = performance.now();
  const res = await fetch(`${BASE_URL}${path}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  const elapsed = performance.now() - start;
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, elapsed, json };
};

const main = async () => {
  const loadDbUri = process.env.MONGODB_URI;
  if (!loadDbUri || !loadDbUri.includes('127.0.0.1')) {
    throw new Error('LOAD TEST SAFETY: MONGODB_URI must point to local 127.0.0.1 test DB.');
  }

  await connectMongoDB(loadDbUri);
  await Promise.all([User.init(), Rider.init(), Order.init(), OrderAssignment.init()]);
  await connectRedis();

  // Seed admin, customers, and riders
  const stamp = Date.now();
  const password = 'LoadTestPassword@1';
  const adminReg = await postJson('/api/auth/register', {
    firstName: 'Load',
    lastName: 'Admin',
    email: `lt_admin_${stamp}@local.dev`,
    phone: `+9170${String(stamp).slice(-8)}`,
    password,
    role: 'ADMIN',
  });
  if (!adminReg.ok) throw new Error(`Admin register failed: ${JSON.stringify(adminReg.json)}`);
  const adminToken = adminReg.json.data.token;

  const customerTokens = [];
  for (let i = 0; i < CUSTOMER_COUNT; i += 1) {
    const res = await postJson('/api/auth/register', {
      firstName: 'Cust',
      lastName: `${i}`,
      email: `lt_cust_${i}_${stamp}@local.dev`,
      phone: `+9171${String(i).padStart(2, '0')}${String(stamp).slice(-6)}`,
      password,
      role: 'CUSTOMER',
    });
    if (!res.ok) throw new Error(`Customer ${i} register failed: ${JSON.stringify(res.json)}`);
    customerTokens.push(res.json.data.token);
  }

  const riderPasswordHash = await bcrypt.hash(password, 8);
  const riderUsers = [];
  for (let i = 0; i < RIDER_COUNT; i += 1) {
    riderUsers.push({
      firstName: 'Rider',
      lastName: `${i}`,
      email: `lt_rider_${i}_${stamp}@local.dev`,
      phone: `+9172${String(i).padStart(2, '0')}${String(stamp).slice(-6)}`,
      password: riderPasswordHash,
      role: 'RIDER',
    });
  }
  const insertedRiderUsers = await User.insertMany(riderUsers);
  const riderDocs = insertedRiderUsers.map((u, idx) => {
    const lat = 13.0827 + (((idx % 10) - 5) * 0.002);
    const lng = 80.2707 + ((Math.floor(idx / 10) - 2.5) * 0.002);
    return {
      userId: u._id,
      vehicleType: idx % 2 === 0 ? 'BIKE' : 'SCOOTER',
      currentLocation: toGeoJSONPoint(lat, lng),
      latitude: lat,
      longitude: lng,
      lastLocationUpdate: new Date(),
      availabilityStatus: 'AVAILABLE',
      maxOrderCapacity: RIDER_CAPACITY,
      currentOrderCount: 0,
    };
  });
  await Rider.insertMany(riderDocs);

  // Obtain a couple of rider tokens for concurrent GPS updates
  const riderTokens = [];
  for (let i = 0; i < Math.min(5, RIDER_COUNT); i += 1) {
    const login = await postJson('/api/auth/login', {
      email: riderUsers[i].email,
      password,
    });
    if (login.ok) riderTokens.push(login.json.data.token);
  }

  const queue = getDispatchQueue();
  const restaurantId = new mongoose.Types.ObjectId().toString();

  const createTimes = [];
  const readyTimes = [];
  const gpsTimes = [];
  const allHttpTimes = [];
  const createdOrderIds = [];
  let httpErrors = 0;
  let totalHttpRequests = 0;

  const benchStart = performance.now();

  let nextOrderIndex = 0;
  const runWorker = async () => {
    while (true) {
      const idx = nextOrderIndex;
      nextOrderIndex += 1;
      if (idx >= TOTAL_ORDERS) break;

      const cToken = customerTokens[idx % customerTokens.length];
      const createRes = await postJson(
        '/api/orders',
        {
          restaurantId,
          items: [{ itemName: 'Masala Dosa', quantity: 2, price: 120 }],
          restaurantLocation: {
            latitude: 13.0827 + (Math.random() - 0.5) * 0.01,
            longitude: 80.2707 + (Math.random() - 0.5) * 0.01,
          },
          deliveryLocation: {
            latitude: 13.065 + (Math.random() - 0.5) * 0.01,
            longitude: 80.255 + (Math.random() - 0.5) * 0.01,
          },
          deliveryAddress: `Load Test Address #${idx}`,
        },
        cToken
      );
      totalHttpRequests += 1;
      allHttpTimes.push(createRes.elapsed);
      createTimes.push(createRes.elapsed);
      if (createRes.status !== 201) {
        httpErrors += 1;
        continue;
      }

      const orderId = createRes.json.data.order._id;
      createdOrderIds.push(orderId);

      const readyRes = await patchJson(`/api/orders/${orderId}/ready`, adminToken);
      totalHttpRequests += 1;
      allHttpTimes.push(readyRes.elapsed);
      readyTimes.push(readyRes.elapsed);
      if (readyRes.status !== 200) {
        httpErrors += 1;
      }
    }
  };

  // Run concurrent order creation + READY enqueue alongside rider GPS updates
  const gpsTask = (async () => {
    for (let i = 0; i < GPS_UPDATES; i += 1) {
      const rToken = riderTokens[i % riderTokens.length];
      const res = await postJson(
        '/api/riders/location',
        {
          latitude: 13.0827 + (Math.random() - 0.5) * 0.008,
          longitude: 80.2707 + (Math.random() - 0.5) * 0.008,
        },
        rToken
      );
      totalHttpRequests += 1;
      allHttpTimes.push(res.elapsed);
      gpsTimes.push(res.elapsed);
      if (res.status !== 200) httpErrors += 1;
    }
  })();

  await Promise.all([
    ...Array.from({ length: CONCURRENCY }, () => runWorker()),
    gpsTask,
  ]);

  const httpElapsedSec = (performance.now() - benchStart) / 1000;

  // Wait for the independent BullMQ worker to drain all queued dispatch jobs
  const drainDeadline = Date.now() + 30000;
  while (Date.now() < drainDeadline) {
    const counts = await queue.getJobCounts('waiting', 'active', 'delayed');
    if (counts.waiting === 0 && counts.active === 0 && counts.delayed === 0) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  const totalWithDrainSec = (performance.now() - benchStart) / 1000;

  // Inspect dispatch results & invariants in MongoDB
  const orders = await Order.find({ _id: { $in: createdOrderIds } })
    .select('status readyAt assignedAt assignedRiderId')
    .lean();

  const assignedOrders = orders.filter((o) => o.status === 'ASSIGNED' && o.readyAt && o.assignedAt);
  const dispatchLatenciesMs = assignedOrders.map((o) => o.assignedAt.getTime() - o.readyAt.getTime());

  // Invariant 1: No duplicate active assignments for any order
  const dupAssignments = await OrderAssignment.aggregate([
    { $match: { status: { $in: ['PENDING', 'ACCEPTED'] } } },
    { $group: { _id: '$orderId', count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
  ]);

  // Invariant 2: No rider exceeds maxOrderCapacity
  const overbookedRiders = await Rider.countDocuments({
    $expr: { $gt: ['$currentOrderCount', '$maxOrderCapacity'] },
  });

  const queueCounts = await queue.getJobCounts('waiting', 'active', 'delayed', 'completed', 'failed');

  const report = {
    config: {
      totalOrders: TOTAL_ORDERS,
      concurrency: CONCURRENCY,
      riderCount: RIDER_COUNT,
      riderCapacity: RIDER_CAPACITY,
      totalSystemCapacity: RIDER_COUNT * RIDER_CAPACITY,
      gpsUpdates: GPS_UPDATES,
    },
    http: {
      totalRequests: totalHttpRequests,
      httpErrors,
      errorRatePct: Math.round((httpErrors / Math.max(1, totalHttpRequests)) * 10000) / 100,
      durationSec: Math.round(httpElapsedSec * 100) / 100,
      requestsPerSec: Math.round((totalHttpRequests / httpElapsedSec) * 100) / 100,
      ordersPerSec: Math.round((createdOrderIds.length / httpElapsedSec) * 100) / 100,
      allRequestsLatency: summarize(allHttpTimes),
      orderCreateLatency: summarize(createTimes),
      orderReadyEnqueueLatency: summarize(readyTimes),
      riderGpsLatency: summarize(gpsTimes),
    },
    dispatch: {
      ordersCreated: createdOrderIds.length,
      ordersAssigned: assignedOrders.length,
      totalDurationWithDrainSec: Math.round(totalWithDrainSec * 100) / 100,
      effectiveDispatchOrdersPerSec: Math.round((assignedOrders.length / totalWithDrainSec) * 100) / 100,
      readyToAssignedLatency: summarize(dispatchLatenciesMs),
      queueCounts,
    },
    invariants: {
      duplicateActiveAssignments: dupAssignments.length,
      overbookedRiders,
    },
  };

  console.log('LOAD_TEST_REPORT=' + JSON.stringify(report));

  await closeDispatchQueue();
  await disconnectRedis();
  await disconnectMongoDB();
};

main().catch(async (err) => {
  console.error('Load test failed:', err.message);
  await closeDispatchQueue().catch(() => {});
  await disconnectRedis().catch(() => {});
  await disconnectMongoDB().catch(() => {});
  process.exit(1);
});
