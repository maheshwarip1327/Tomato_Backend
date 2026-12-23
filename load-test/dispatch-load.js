import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * Tomato Live — 50,000 orders/day k6 load test (controlled, isolated target only).
 *
 * ============================ TRAFFIC MATH ============================
 *   50,000 orders/day ≈ 0.58 orders/sec average over 24h.
 *   Realistic dinner peak (5x–10x average) ≈ 3–6 orders/sec.
 *   Burst stress target ≈ 10 orders/sec.
 *   Each order also does: rider GPS updates (one per ~5s per active rider),
 *   order status polling (tracking reads), and READY transitions.
 *
 * ============================ SAFETY ============================
 *   1. SAFETY GUARD: refuses non-localhost BASE_URL unless ALLOW_REMOTE_LOAD_TEST=true.
 *      Only that flag should ever be set for an isolated staging environment —
 *      NEVER point this at production or real customer data.
 *   2. Uses pre-seeded local load-test accounts and a dedicated local load-test DB
 *      (see load-test/seed-loadtest.js). Never creates production data.
 *   3. RATE LIMIT: the API rate limiter (RATE_LIMIT_MAX_REQUESTS / 15m) will return
 *      429 during sustained hits from a single IP. For the staging/stress run set
 *      high limits in the test environment only (the runner script passes these
 *      to the test API process).
 *   4. Configurable via env vars (STAGE_MODE, VUs, tokens). No secrets hardcoded.
 *
 * ============================ USAGE ============================
 *   k6 run \
 *     -e BASE_URL=http://127.0.0.1:5059 \
 *     -e CUSTOMER_TOKEN=<jwt> -e CUSTOMER_TOKENS=<jwt1,jwt2,...> \
 *     -e ADMIN_TOKEN=<jwt> -e RIDER_TOKENS=<jwt1,jwt2,...> \
 *     -e STAGE_MODE=peak \
 *     load-test/dispatch-load.js
 *
 *   STAGE_MODE:
 *     - baseline  (default) 1 -> 2 orders/s                       ~40s
 *     - peak                2 -> 5 -> 6 -> 0 orders/s             ~2m30s
 *     - burst               2 -> 5 -> 10 -> 0 orders/s            ~1m50s
 *     - soak                2 -> 3 orders/s over 5m               (optional)
 *
 *   The default scenarios are calibrated to stay well under 50k/day capacity
 *   claims unless a real sustained test is run. Thresholds are set to detect
 *   regressions under the chosen profile.
 */

// ---------------- custom metrics ----------------
const orderCreateDuration = new Trend('order_create_ms', true);
const orderReadyDuration = new Trend('order_ready_enqueue_ms', true);
const dispatchAssignLatency = new Trend('dispatch_ready_to_assigned_ms', true);
const riderGpsDuration = new Trend('rider_gps_update_ms', true);
const orderReadDuration = new Trend('order_read_ms', true);
const orderCreatedCount = new Counter('order_created_total');
const orderReadyCount = new Counter('order_ready_total');
const dispatchAssignedCount = new Counter('dispatch_assigned_total');
const dispatchNoAssignmentCount = new Counter('dispatch_unassigned_total');
const gpsUpdateCount = new Counter('rider_gps_update_total');
const httpFailRate = new Rate('http_fail_rate');

// ---------------- configuration ----------------
const STAGE_MODE = __ENV.STAGE_MODE || 'baseline';
const STAGE_PRESETS = {
  baseline: [
    { target: 1, duration: '20s' },
    { target: 2, duration: '20s' },
    { target: 0, duration: '5s' },
  ],
  peak: [
    { target: 2, duration: '30s' },
    { target: 5, duration: '45s' },
    { target: 6, duration: '45s' },
    { target: 0, duration: '20s' },
  ],
  burst: [
    { target: 5, duration: '30s' },
    { target: 10, duration: '1m' },
    { target: 0, duration: '20s' },
  ],
  soak: [
    { target: 2, duration: '1m' },
    { target: 3, duration: '2m' },
    { target: 0, duration: '20s' },
  ],
};

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:5059';
const CUSTOMER_TOKENS = (__ENV.CUSTOMER_TOKENS || __ENV.CUSTOMER_TOKEN || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const ADMIN_TOKEN = __ENV.ADMIN_TOKEN || '';
const RIDER_TOKENS = (__ENV.RIDER_TOKENS || __ENV.RIDER_TOKEN || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const RESTAURANT_ID = __ENV.RESTAURANT_ID || '64b000000000000000000001';
const VERIFY_ASSIGNMENT = __ENV.VERIFY_ASSIGNMENT !== 'false'; // default: verify
const ASSIGN_POLL_MAX = Number(__ENV.ASSIGN_POLL_MAX) || 10; // ~2s of polling
const GPS_PROBABILITY = Number(__ENV.GPS_PROBABILITY) || 0.35;
const ALLOW_REMOTE = __ENV.ALLOW_REMOTE_LOAD_TEST === 'true';

const isLocalTarget = (url) =>
  /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(url);

export const options = {
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  scenarios: {
    order_dispatch_load: {
      executor: 'ramping-arrival-rate',
      startRate: 1,
      timeUnit: '1s',
      preAllocatedVUs: 20,
      maxVUs: 150,
      stages: STAGE_PRESETS[STAGE_MODE] || STAGE_PRESETS.baseline,
    },
  },
  thresholds: {
    // Percentile/error thresholds are evidence targets, not proof of SLA.
    // They are deliberately strict enough to catch regressions in a local run.
    http_req_duration: ['p(95)<500', 'p(99)<1200'],
    order_create_ms: ['p(95)<400'],
    order_ready_enqueue_ms: ['p(95)<300'],
    http_fail_rate: ['rate<0.02'],
  },
};

export function setup() {
  if (!isLocalTarget(BASE_URL) && !ALLOW_REMOTE) {
    throw new Error(
      `Safety guard: refusing to load-test non-local URL "${BASE_URL}". Set ALLOW_REMOTE_LOAD_TEST=true only for an authorized staging environment.`
    );
  }
  if (CUSTOMER_TOKENS.length === 0 || !ADMIN_TOKEN) {
    throw new Error('Provide CUSTOMER_TOKEN (or CUSTOMER_TOKENS) and ADMIN_TOKEN env vars.');
  }
  const health = http.get(`${BASE_URL}/api/health`);
  check(health, {
    'pre-flight /api/health is 200': (r) => r.status === 200,
  });
  return { startedAt: Date.now() };
}

let vuCounter = 0;

const pick = (arr, idx) => arr[idx % arr.length];

export default function () {
  vuCounter += 1;
  const customerToken = pick(CUSTOMER_TOKENS, __VU + vuCounter);
  const riderToken = RIDER_TOKENS.length > 0 ? pick(RIDER_TOKENS, __VU + vuCounter) : null;

  // 1) Customer creates an order (CREATED)
  const createPayload = JSON.stringify({
    restaurantId: RESTAURANT_ID,
    items: [{ itemName: 'Masala Dosa', quantity: 2, price: 120 }],
    restaurantLocation: {
      latitude: 13.0827 + (Math.random() - 0.5) * 0.06,
      longitude: 80.2707 + (Math.random() - 0.5) * 0.06,
    },
    deliveryLocation: {
      latitude: 13.065 + (Math.random() - 0.5) * 0.06,
      longitude: 80.255 + (Math.random() - 0.5) * 0.06,
    },
    deliveryAddress: 'Load test address',
  });

  const createRes = http.post(`${BASE_URL}/api/orders`, createPayload, {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${customerToken}`,
    },
  });
  orderCreateDuration.add(createRes.timings.duration);
  const createdOk = check(createRes, {
    'order created (201)': (r) => r.status === 201,
  });
  httpFailRate.add(!createdOk);

  if (createRes.status !== 201) {
    return;
  }
  orderCreatedCount.add(1);
  const orderId = createRes.json('data.order._id');

  // 2) Admin marks the order READY -> enqueues BullMQ dispatch job
  const readyRes = http.patch(`${BASE_URL}/api/orders/${orderId}/ready`, null, {
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  orderReadyDuration.add(readyRes.timings.duration);
  const readyOk = check(readyRes, {
    'order marked READY and enqueued (200)': (r) => r.status === 200,
  });
  httpFailRate.add(!readyOk);
  if (readyRes.status === 200) {
    orderReadyCount.add(1);
  }

  // 3) Wait for the background worker to assign the nearest rider
  if (VERIFY_ASSIGNMENT && readyRes.status === 200) {
    const readyStartedAt = Date.now();
    let assigned = false;
    for (let i = 0; i < ASSIGN_POLL_MAX; i += 1) {
      sleep(0.2);
      const poll = http.get(`${BASE_URL}/api/orders/${orderId}`, {
        headers: { Authorization: `Bearer ${customerToken}` },
      });
      orderReadDuration.add(poll.timings.duration);
      if (poll.status === 200 && poll.json('data.order.status') === 'ASSIGNED') {
        dispatchAssignLatency.add(Date.now() - readyStartedAt);
        dispatchAssignedCount.add(1);
        assigned = true;
        break;
      }
    }
    if (!assigned) {
      dispatchNoAssignmentCount.add(1);
    }
  }

  // 4) Rider GPS update (rider app sends every ~5s; approximate with probability)
  if (riderToken && Math.random() < GPS_PROBABILITY) {
    const gpsRes = http.post(
      `${BASE_URL}/api/riders/location`,
      JSON.stringify({
        latitude: 13.0827 + (Math.random() - 0.5) * 0.08,
        longitude: 80.2707 + (Math.random() - 0.5) * 0.08,
      }),
      {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${riderToken}`,
        },
      }
    );
    riderGpsDuration.add(gpsRes.timings.duration);
    const gpsOk = check(gpsRes, {
      'rider gps updated (200)': (r) => r.status === 200,
    });
    httpFailRate.add(!gpsOk);
    if (gpsOk) gpsUpdateCount.add(1);
  }

  sleep(0.2);
}
