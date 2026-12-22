import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend } from 'k6/metrics';

/**
 * Tomato Live — Safe k6 Load Testing Script
 *
 * Traffic math for 50,000 orders/day (single city):
 *   - 24h average: 50,000 / 86,400 ≈ 0.58 orders/sec (~35 orders/min)
 *   - Typical dinner peak (5x–10x): ≈ 3–6 orders/sec (~180–360 orders/min)
 *   - Burst stress target: 10 orders/sec (~600 orders/min)
 *
 * IMPORTANT SAFETY NOTES:
 *   1. Do NOT run against production databases. Use an isolated staging DB and Redis.
 *   2. Default Express rate limit (RATE_LIMIT_MAX_REQUESTS=300 / 15m) WILL return HTTP 429
 *      during sustained bursts above ~20 req/min from a single IP. For dedicated staging
 *      load tests, temporarily set RATE_LIMIT_MAX_REQUESTS=20000 and
 *      LOCATION_RATE_LIMIT_MAX_REQUESTS=10000 in the staging environment only.
 *   3. This script refuses to target non-localhost URLs unless ALLOW_REMOTE_LOAD_TEST=true.
 *
 * Usage:
 *   k6 run `
 *     -e BASE_URL=http://127.0.0.1:5000 `
 *     -e CUSTOMER_TOKEN=<JWT> `
 *     -e ADMIN_TOKEN=<JWT> `
 *     -e RIDER_TOKEN=<OPTIONAL_RIDER_JWT> `
 *     -e STAGE_MODE=baseline `
 *     load-test/dispatch-load.js
 *
 * STAGE_MODE options:
 *   - baseline (default): 1 order/s -> 2 orders/s (~150 orders) — safe quick smoke
 *   - peak:               2 -> 5 -> 6 -> 0 orders/s over ~2m30s (~550 orders)
 *   - burst:              2 -> 5 -> 10 -> 0 orders/s over ~1m50s (~700 orders)
 */

const orderCreateDuration = new Trend('order_create_ms');
const orderReadyDuration = new Trend('order_ready_enqueue_ms');
const gpsUpdateDuration = new Trend('rider_gps_update_ms');

const STAGE_MODE = __ENV.STAGE_MODE || 'baseline';
const STAGE_PRESETS = {
  baseline: [
    { target: 1, duration: '30s' },
    { target: 2, duration: '30s' },
    { target: 0, duration: '10s' },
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
};

export const options = {
  scenarios: {
    order_dispatch_load: {
      executor: 'ramping-arrival-rate',
      startRate: 1,
      timeUnit: '1s',
      preAllocatedVUs: 20,
      maxVUs: 100,
      stages: STAGE_PRESETS[STAGE_MODE] || STAGE_PRESETS.baseline,
    },
  },
  thresholds: {
    http_req_duration: ['p(95)<500'],
    order_create_ms: ['p(95)<400'],
    order_ready_enqueue_ms: ['p(95)<250'],
    http_req_failed: ['rate<0.01'],
  },
};

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:5000';
const CUSTOMER_TOKEN = __ENV.CUSTOMER_TOKEN || '';
const ADMIN_TOKEN = __ENV.ADMIN_TOKEN || '';
const RIDER_TOKEN = __ENV.RIDER_TOKEN || '';
const RESTAURANT_ID = __ENV.RESTAURANT_ID || '64b000000000000000000001';
const ALLOW_REMOTE = __ENV.ALLOW_REMOTE_LOAD_TEST === 'true';

const isLocalTarget = (url) => {
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(url);
};

export function setup() {
  if (!isLocalTarget(BASE_URL) && !ALLOW_REMOTE) {
    throw new Error(
      `Safety guard: refusing to load-test non-local URL "${BASE_URL}". Set ALLOW_REMOTE_LOAD_TEST=true only for an authorized staging environment.`
    );
  }
  if (!CUSTOMER_TOKEN || !ADMIN_TOKEN) {
    throw new Error('Provide CUSTOMER_TOKEN and ADMIN_TOKEN env vars to run this load test.');
  }
  const health = http.get(`${BASE_URL}/api/health`);
  check(health, {
    'pre-flight /api/health is 200': (r) => r.status === 200,
  });
}

export default function () {
  const createPayload = JSON.stringify({
    restaurantId: RESTAURANT_ID,
    items: [{ itemName: 'Masala Dosa', quantity: 2, price: 120 }],
    restaurantLocation: {
      latitude: 13.0827 + (Math.random() - 0.5) * 0.02,
      longitude: 80.2707 + (Math.random() - 0.5) * 0.02,
    },
    deliveryLocation: {
      latitude: 13.065 + (Math.random() - 0.5) * 0.02,
      longitude: 80.255 + (Math.random() - 0.5) * 0.02,
    },
    deliveryAddress: 'Load test address',
  });

  const createRes = http.post(`${BASE_URL}/api/orders`, createPayload, {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${CUSTOMER_TOKEN}`,
    },
  });
  orderCreateDuration.add(createRes.timings.duration);

  check(createRes, {
    'order created (201)': (r) => r.status === 201,
  });

  if (createRes.status === 201) {
    const orderId = createRes.json('data.order._id');
    const readyRes = http.patch(`${BASE_URL}/api/orders/${orderId}/ready`, null, {
      headers: {
        Authorization: `Bearer ${ADMIN_TOKEN}`,
      },
    });
    orderReadyDuration.add(readyRes.timings.duration);

    check(readyRes, {
      'order marked READY and enqueued (200)': (r) => r.status === 200,
    });
  }

  if (RIDER_TOKEN) {
    const gpsRes = http.post(
      `${BASE_URL}/api/riders/location`,
      JSON.stringify({
        latitude: 13.0827 + (Math.random() - 0.5) * 0.01,
        longitude: 80.2707 + (Math.random() - 0.5) * 0.01,
      }),
      {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${RIDER_TOKEN}`,
        },
      }
    );
    gpsUpdateDuration.add(gpsRes.timings.duration);
    check(gpsRes, {
      'rider gps updated (200)': (r) => r.status === 200,
    });
  }

  sleep(0.2);
}
