/**
 * Controlled k6 load-test orchestrator (LOCAL ONLY).
 *
 * Starts an isolated stack and runs the k6 scenario against it:
 *   1. Seeds a dedicated local MongoDB database (`tomato_live_loadtest`) + Redis DB 2.
 *   2. Starts the API server on a dedicated port with raised rate limits for the test run.
 *   3. Starts the independent BullMQ dispatch worker pointing at the same test DB/Redis.
 *   4. Runs k6 (`load-test/dispatch-load.js`) with exported summary JSON.
 *   5. Measures end-to-end dispatch latency (readyAt -> assignedAt) and invariants
 *      directly from MongoDB, plus BullMQ queue counts.
 *   6. Writes a JSON report to load-test/results/ and prints a summary.
 *
 * Safety: refuses to run unless the MongoDB URI is localhost/127.0.0.1.
 * Never touches production credentials, databases, or queues.
 *
 * Usage (PowerShell):
 *   $env:STAGE_MODE="peak"; $env:LOAD_RIDER_COUNT="200"; node load-test/run-k6-load-test.js
 */
import 'dotenv/config';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..');

const PORT = Number(process.env.LOAD_PORT) || 5059;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const LOAD_TEST_MONGODB_URI =
  process.env.LOAD_TEST_MONGODB_URI ||
  'mongodb://localhost:27017/tomato_live_loadtest?replicaSet=rs0&directConnection=true';
const LOAD_TEST_REDIS_URL = process.env.LOAD_TEST_REDIS_URL || 'redis://127.0.0.1:6379/2';

const STAGE_MODE = process.env.STAGE_MODE || 'baseline';
const RIDER_COUNT = Number(process.env.LOAD_RIDER_COUNT) || 200;
const CUSTOMER_COUNT = Number(process.env.LOAD_CUSTOMER_COUNT) || 40;
const RIDER_CAPACITY = Number(process.env.LOAD_RIDER_CAPACITY) || 4;
const WORKER_CONCURRENCY = Number(process.env.LOAD_WORKER_CONCURRENCY) || 20;
const K6_EXE =
  process.env.K6_EXE ||
  path.join(SERVER_ROOT, '.tools', 'k6-v0.57.0-windows-amd64', 'k6.exe');

if (!/^mongodb(\+srv)?:\/\/(127\.0\.0\.1|localhost)/i.test(LOAD_TEST_MONGODB_URI)) {
  console.error('LOAD TEST SAFETY: LOAD_TEST_MONGODB_URI must be local.');
  process.exit(1);
}
if (!/^rediss?:\/\/(127\.0\.0\.1|localhost)/i.test(LOAD_TEST_REDIS_URL)) {
  console.error('LOAD TEST SAFETY: LOAD_TEST_REDIS_URL must be local.');
  process.exit(1);
}
if (!fs.existsSync(K6_EXE)) {
  console.error(`k6 binary not found at ${K6_EXE}. Set K6_EXE to the k6 executable path.`);
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const waitForHttp = async (url, timeoutMs = 30000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {
      // not up yet
    }
    await sleep(250);
  }
  return false;
};

const waitForLog = async (getLogs, needle, timeoutMs = 20000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (getLogs().includes(needle)) return true;
    await sleep(150);
  }
  return false;
};

const runSeed = () =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'seed-loadtest.js')], {
      cwd: SERVER_ROOT,
      env: {
        ...process.env,
        LOAD_TEST_MONGODB_URI,
        LOAD_RIDER_COUNT: String(RIDER_COUNT),
        LOAD_CUSTOMER_COUNT: String(CUSTOMER_COUNT),
        LOAD_RIDER_CAPACITY: String(RIDER_CAPACITY),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.once('exit', (code) => {
      if (code !== 0) {
        reject(new Error(`Seeder failed (${code}): ${stderr || stdout}`));
        return;
      }
      const line = stdout.split(/\r?\n/).find((l) => l.startsWith('LOAD_TEST_SEED='));
      if (!line) {
        reject(new Error(`Seeder did not emit LOAD_TEST_SEED. Output:\n${stdout}`));
        return;
      }
      resolve(JSON.parse(line.slice('LOAD_TEST_SEED='.length)));
    });
  });

const startApi = (seed) => {
  void seed;
  let logs = '';
  const child = spawn(process.execPath, [path.join(SERVER_ROOT, 'src/server.js')], {
    cwd: SERVER_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(PORT),
      MONGODB_URI: LOAD_TEST_MONGODB_URI,
      REDIS_URL: LOAD_TEST_REDIS_URL,
      JWT_SECRET: process.env.JWT_SECRET,
      // Raised ONLY for this isolated test run so the limiter doesn't mask throughput.
      RATE_LIMIT_MAX_REQUESTS: '1000000',
      AUTH_RATE_LIMIT_MAX_REQUESTS: '1000000',
      LOCATION_RATE_LIMIT_MAX_REQUESTS: '1000000',
      DISPATCH_WORKER_CONCURRENCY: String(WORKER_CONCURRENCY),
      DISPATCH_JOB_ATTEMPTS: '3',
      DISPATCH_JOB_BACKOFF_MS: '500',
      LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => {
    logs += d.toString();
  });
  child.stderr.on('data', (d) => {
    logs += d.toString();
  });
  return { child, getLogs: () => logs };
};

const startWorker = () => {
  let logs = '';
  const child = spawn(process.execPath, [path.join(SERVER_ROOT, 'src/queues/dispatchWorker.js')], {
    cwd: SERVER_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      SERVICE_NAME: 'tomato-live-worker',
      MONGODB_URI: LOAD_TEST_MONGODB_URI,
      REDIS_URL: LOAD_TEST_REDIS_URL,
      JWT_SECRET: process.env.JWT_SECRET,
      DISPATCH_WORKER_CONCURRENCY: String(WORKER_CONCURRENCY),
      DISPATCH_JOB_ATTEMPTS: '3',
      DISPATCH_JOB_BACKOFF_MS: '500',
      LOG_LEVEL: 'info',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => {
    logs += d.toString();
  });
  child.stderr.on('data', (d) => {
    logs += d.toString();
  });
  return { child, getLogs: () => logs };
};

const stopChild = async (child) => {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  await Promise.race([
    exited,
    sleep(4000).then(() => {
      if (child.exitCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }),
  ]);
};

const runK6 = (seed, resultsDir) =>
  new Promise((resolve, reject) => {
    const summaryPath = path.join(resultsDir, 'k6-summary.json');
    const child = spawn(
      K6_EXE,
      [
        'run',
        '--summary-export',
        summaryPath,
        '-e',
        `BASE_URL=${BASE_URL}`,
        '-e',
        `CUSTOMER_TOKENS=${seed.customerTokens.join(',')}`,
        '-e',
        `ADMIN_TOKEN=${seed.adminToken}`,
        '-e',
        `RIDER_TOKENS=${seed.riderTokens.slice(0, 60).join(',')}`,
        '-e',
        `STAGE_MODE=${STAGE_MODE}`,
        '-e',
        'VERIFY_ASSIGNMENT=true',
        '-e',
        'GPS_PROBABILITY=0.35',
        path.join(__dirname, 'dispatch-load.js'),
      ],
      {
        cwd: SERVER_ROOT,
        env: { ...process.env },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.once('exit', (code) => {
      if (!fs.existsSync(summaryPath)) {
        reject(new Error(`k6 did not produce a summary (exit ${code}).\n${stderr}\n${stdout}`));
        return;
      }
      const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
      resolve({ code, summary, stdout, stderr });
    });
  });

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
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    count: sorted.length,
    avgMs: Math.round((sum / sorted.length) * 100) / 100,
    minMs: Math.round(sorted[0] * 100) / 100,
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: Math.round(sorted[sorted.length - 1] * 100) / 100,
  };
};

const main = async () => {
  const resultsDir = path.join(__dirname, 'results');
  fs.mkdirSync(resultsDir, { recursive: true });

  console.log(`[1/5] Seeding isolated load-test DB (${RIDER_COUNT} riders, capacity ${RIDER_CAPACITY})...`);
  const seed = await runSeed();
  console.log(`      Seeded ${seed.riderCount} riders / ${seed.customerCount} customers in "${seed.dbName}"`);

  console.log(`[2/5] Starting isolated API on ${BASE_URL} ...`);
  const api = startApi(seed);
  const apiUp = await waitForHttp(`${BASE_URL}/api/health`, 30000);
  if (!apiUp) {
    await stopChild(api.child);
    throw new Error(`API failed to start. Logs:\n${api.getLogs()}`);
  }
  console.log('      API healthy');

  console.log(`[3/5] Starting independent dispatch worker (concurrency ${WORKER_CONCURRENCY})...`);
  const worker = startWorker();
  const workerReady = await waitForLog(worker.getLogs, 'Dispatch worker ready', 20000);
  if (!workerReady) {
    await stopChild(worker.child);
    await stopChild(api.child);
    throw new Error(`Worker failed to become ready. Logs:\n${worker.getLogs()}`);
  }
  console.log('      Worker ready');

  console.log(`[4/5] Running k6 (STAGE_MODE=${STAGE_MODE})...`);
  const benchStart = performance.now();
  const { code: k6ExitCode, summary } = await runK6(seed, resultsDir);
  const benchSeconds = (performance.now() - benchStart) / 1000;
  console.log(`      k6 finished (exit ${k6ExitCode}) in ${benchSeconds.toFixed(1)}s`);

  console.log('[5/5] Collecting dispatch + queue invariants from MongoDB/Redis...');
  await mongoose.connect(LOAD_TEST_MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
  const db = mongoose.connection.db;

  const orderDocs = await db
    .collection('orders')
    .find({ status: { $in: ['ASSIGNED', 'PICKED_UP', 'DELIVERED'] }, readyAt: { $ne: null }, assignedAt: { $ne: null } })
    .project({ readyAt: 1, assignedAt: 1, status: 1 })
    .toArray();
  const dispatchLatenciesMs = orderDocs.map((o) => new Date(o.assignedAt).getTime() - new Date(o.readyAt).getTime());

  const totalOrders = await db.collection('orders').countDocuments();
  const readyOrders = await db.collection('orders').countDocuments({ status: 'READY' });
  const createdOrders = await db.collection('orders').countDocuments({ status: 'CREATED' });
  const assignedOrders = await db.collection('orders').countDocuments({ status: 'ASSIGNED' });

  const dupAssignments = await db
    .collection('orderassignments')
    .aggregate([
      { $match: { status: { $in: ['PENDING', 'ACCEPTED'] } } },
      { $group: { _id: '$orderId', count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ])
    .toArray();

  const overbookedRiders = await db.collection('riders').countDocuments({
    $expr: { $gt: ['$currentOrderCount', '$maxOrderCapacity'] },
  });

  const totalAssignments = await db.collection('orderassignments').countDocuments();
  const activeAssignments = await db
    .collection('orderassignments')
    .countDocuments({ status: { $in: ['PENDING', 'ACCEPTED'] } });

  const ridersUsed = await db
    .collection('riders')
    .countDocuments({ currentOrderCount: { $gt: 0 } });

  // BullMQ queue stats via ioredis directly (independent of app processes)
  const Redis = (await import('ioredis')).default;
  const redis = new Redis(LOAD_TEST_REDIS_URL);
  const queueKeys = await redis.keys('bull:order-dispatch:*');
  const counts = {};
  for (const state of ['wait', 'active', 'delayed', 'completed', 'failed']) {
    counts[state] = await redis.llen(`bull:order-dispatch:${state}`);
  }
  await redis.quit();
  await mongoose.disconnect();

  const k6Metrics = summary.metrics || {};
  // k6 --summary-export writes metric stats at the top level (avg/min/med/p(...)/count/rate),
  // whereas some versions nest them under .values. Support both shapes.
  const metric = (name) => {
    const m = k6Metrics[name];
    if (!m) return null;
    const values = m.values && typeof m.values === 'object' ? m.values : m;
    const { thresholds, ...rest } = values;
    return Object.keys(rest).length > 0 ? rest : null;
  };

  const report = {
    generatedAt: new Date().toISOString(),
    environment: {
      stack: 'local isolated (MongoDB rs0 + Redis DB 2 + API + independent worker)',
      nodeVersion: process.version,
      k6ExitCode,
      stageMode: STAGE_MODE,
      apiPort: PORT,
      workerConcurrency: WORKER_CONCURRENCY,
      riders: seed.riderCount,
      riderCapacity: seed.riderCapacity,
      totalSystemCapacity: seed.totalSystemCapacity,
      customers: seed.customerCount,
    },
    k6: {
      http_reqs: metric('http_reqs'),
      http_req_duration: metric('http_req_duration'),
      http_req_failed: metric('http_req_failed'),
      http_req_rate: metric('http_reqs')?.rate ?? null,
      iteration_duration: metric('iteration_duration'),
      custom: {
        order_create_ms: metric('order_create_ms'),
        order_ready_enqueue_ms: metric('order_ready_enqueue_ms'),
        dispatch_ready_to_assigned_ms: metric('dispatch_ready_to_assigned_ms'),
        rider_gps_update_ms: metric('rider_gps_update_ms'),
        order_read_ms: metric('order_read_ms'),
        order_created_total: metric('order_created_total'),
        order_ready_total: metric('order_ready_total'),
        dispatch_assigned_total: metric('dispatch_assigned_total'),
        dispatch_unassigned_total: metric('dispatch_unassigned_total'),
        rider_gps_update_total: metric('rider_gps_update_total'),
      },
      thresholds: k6Metrics.http_req_duration?.thresholds ?? null,
      checks: metric('checks'),
    },
    database: {
      totalOrders,
      createdOrders,
      readyOrders,
      assignedOrders,
      totalAssignments,
      activeAssignments,
      ridersUsed,
      duplicateActiveAssignments: dupAssignments.length,
      overbookedRiders,
      readyToAssignedLatency: summarize(dispatchLatenciesMs),
      dispatchOrdersPerSec:
        benchSeconds > 0 ? Math.round((orderDocs.length / benchSeconds) * 100) / 100 : 0,
    },
    queue: {
      redisDb: LOAD_TEST_REDIS_URL,
      keys: queueKeys.length,
      counts,
    },
  };

  const reportPath = path.join(resultsDir, `load-test-${STAGE_MODE}-${Date.now()}.json`);
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log('\nLOAD_TEST_REPORT_PATH=' + reportPath);
  console.log('LOAD_TEST_REPORT=' + JSON.stringify(report));

  await stopChild(worker.child);
  await stopChild(api.child);
  process.exit(0);
};

main().catch(async (err) => {
  console.error('Load-test orchestrator failed:', err.message);
  process.exit(1);
});
