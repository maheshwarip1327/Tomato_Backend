 # Render Deployment — Tomato Live Backend

This document covers the **exact** Render settings for the two services the backend
needs. It complements `render.yaml` (Blueprint) for teams that prefer manual setup.

> **Secrets:** `JWT_SECRET`, `MONGODB_URI`, and `REDIS_URL` are **never** hardcoded in
> this repo. Set them in the Render dashboard (Environment → Add Environment Variable)
> for **both** services. The API and worker must point at the **same** MongoDB Atlas
> database and the **same** Redis instance/queue (`order-dispatch`).

---

## 1. Services to create (from the same repo, root directory `server`)

| Service | Render type | Name (example) | Root Directory |
| --- | --- | --- | --- |
| REST + Socket.IO API | **Web Service** | `tomato-live-api` | `server` |
| BullMQ dispatch worker | **Background Worker** | `tomato-live-worker` | `server` |

Both services are built from the same Git repository:

- Repository: `https://github.com/maheshwarip1327/Tomato_Backend.git`
- Branch: `main`
- Root Directory: `server`

---

## 2. API Web Service settings

| Setting | Value |
| --- | --- |
| Name | `tomato-live-api` |
| Runtime | Node |
| Region | (closest to your users / Atlas region) |
| Root Directory | `server` |
| Build Command | `npm ci` |
| Start Command (single Web Service — API + Worker) | `npm run start:all` |
| Start Command (API only, separate Worker service) | `npm start` |
| Health Check Path | `/api/health` |
| Auto-Deploy | Yes |

- `npm run start:all` runs `node src/startAll.js`, which supervises **both** `node src/server.js` (Express + Socket.IO on `process.env.PORT`) and the existing `node src/queues/dispatchWorker.js` (single BullMQ worker) inside the same Render Web Service. Both share the same `MONGODB_URI`, `REDIS_URL`, `JWT_SECRET`, and dispatch configuration. If either process exits unexpectedly, the supervisor shuts down the sibling and exits non-zero so Render restarts the service cleanly.
- `npm start` runs `node src/server.js` only (use this if you later deploy a separate Background Worker service running `npm run worker`).

### API required environment variables

| Variable | Required | Notes |
| --- | --- | --- |
| `NODE_ENV` | Yes | `production` |
| `MONGODB_URI` | Yes | **Atlas replica set connection string** (`mongodb+srv://...`). Must be a replica set (transactions are required). |
| `JWT_SECRET` | Yes | Long random secret. **Same value as the worker.** |
| `JWT_EXPIRES_IN` | No | Default `1d` |
| `REDIS_URL` | Yes | Render Redis internal URL (`redis://red-xxxx:6379`) or an external `rediss://` URL. **Same value as the worker.** |
| `CORS_ORIGIN` | No | Comma-separated origins, or `*` for development |
| `PORT` | Auto | Render injects it; do not set manually |
| `MONGODB_MAX_POOL_SIZE` | No | Default `50` |
| `MONGODB_MIN_POOL_SIZE` | No | Default `5` |
| `RATE_LIMIT_WINDOW_MS` | No | Default `900000` (15 min) |
| `RATE_LIMIT_MAX_REQUESTS` | No | Default `300` per window per IP |
| `AUTH_RATE_LIMIT_MAX_REQUESTS` | No | Default `30` |
| `LOCATION_RATE_LIMIT_MAX_REQUESTS` | No | Default `120` per minute |
| `LOG_LEVEL` | No | Default `info` |

Dispatcher tuning vars (optional, sensible defaults shown in `render.yaml`):
`MAX_DISPATCH_RADIUS_KM=10`, `DISPATCH_RADII_KM=2,5,10`, `AVERAGE_RIDER_SPEED_KMH=20`,
`PREP_TIME_MINUTES=5`, `RIDER_LOCATION_MAX_AGE_SECONDS=30`,
`LOCATION_HISTORY_INTERVAL_SECONDS=15`, `LOCATION_HISTORY_TTL_SECONDS=604800`,
`LOCATION_CACHE_TTL_SECONDS=120`, `ETA_RECALC_MIN_DISTANCE_KM=0.1`,
`DISPATCH_JOB_ATTEMPTS=5`, `DISPATCH_JOB_BACKOFF_MS=3000`,
`DISPATCH_WORKER_CONCURRENCY=10`.

---

## 3. Background Worker settings

| Setting | Value |
| --- | --- |
| Name | `tomato-live-worker` |
| Runtime | Node |
| Root Directory | `server` |
| Build Command | `npm ci` |
| Start Command | `npm run worker` |
| Auto-Deploy | Yes |

`npm run worker` runs `node src/queues/dispatchWorker.js` (standalone process).
It **does not** start an HTTP server and does **not** open a public port.

### Worker required environment variables

The worker needs the **same** database, Redis, and JWT secret as the API. Copy these
from the API service's Environment tab (Render supports Environment Groups, or you can
duplicate them per service):

| Variable | Required | Notes |
| --- | --- | --- |
| `NODE_ENV` | Yes | `production` |
| `MONGODB_URI` | Yes | Same Atlas `mongodb+srv://...` URI as the API |
| `REDIS_URL` | Yes | Same Redis URL as the API |
| `JWT_SECRET` | Yes | Same value as the API (used when publishing realtime events) |
| `DISPATCH_WORKER_CONCURRENCY` | No | Default `10` |
| `DISPATCH_JOB_ATTEMPTS` | No | Default `5` |
| `DISPATCH_JOB_BACKOFF_MS` | No | Default `3000` |
| `LOG_LEVEL` | No | Default `info` |

> The API **enqueues** jobs into the `order-dispatch` queue. The worker **consumes**
> them. Both must use the same `REDIS_URL` or jobs will never be processed.

---

## 4. Manual steps in Render (exact checklist)

1. **Create Redis** (if not already created): Dashboard → **New → Redis** (if available
   in your workspace) or use an external Redis provider. Copy the **Internal** connection
   URL (`redis://red-xxxxx:6379`) or the external `rediss://` URL. This is `REDIS_URL`.
2. **Create the API Web Service**: **New → Web Service** → connect the repo →
   Root Directory `server`, Build `npm ci`, Start `npm start`, Health Check `/api/health`.
   Add the environment variables from §2. Deploy and wait until `/api/health` returns 200.
3. **Create the Background Worker**: **New → Background Worker** → connect the same
   repo → Root Directory `server`, Build `npm ci`, Start `npm run worker`.
   Add the environment variables from §3 (same `MONGODB_URI`, `REDIS_URL`, `JWT_SECRET`).
   Deploy.
4. **Verify the worker is running**: open the worker's **Logs** and look for:
   - `MongoDB connected`
   - `IORedis [dispatch-worker] ready`
   - `Dispatch worker ready {"queue":"order-dispatch"}`
   - `Tomato Live Dispatch Worker process started successfully`
5. **Verify end-to-end dispatch in production**: with the API healthy, create a test
   order, mark it `READY` as an admin, and confirm via `GET /api/dispatch/queue` (admin)
   that counts drain (`waiting`/`active` return to 0) and the order becomes `ASSIGNED`.
6. **Verify graceful shutdown**: trigger a deploy/restart of the worker and confirm the
   logs show `SIGTERM received ...`, `Dispatch worker closed`, and
   `Dispatch worker shut down cleanly` (exit code 0) rather than a crash.

> Alternative: commit `render.yaml` and use **New → Blueprint** to create both
> services at once. After creation, fill in the `sync: false` secrets in the dashboard.

---

## 5. Common misconfiguration symptoms

| Symptom | Cause |
| --- | --- |
| `REDIS_URL environment variable is required in production` | `NODE_ENV=production` but `REDIS_URL` is unset on the API or worker. |
| API `/api/health` returns 503 | MongoDB/Redis unreachable, or `REDIS_URL` differs between API and worker. |
| Orders become `READY` but never `ASSIGNED` | Worker not running, or worker points at a different `REDIS_URL` / queue. |
| Worker logs `MongoServerError: Transaction numbers are only allowed on a replica set` | Atlas URI points at a standalone instead of a replica set/cluster. Use the Atlas `mongodb+srv://` cluster URI. |
| Socket.IO events missing in production | `CORS_ORIGIN` excludes the frontend origin, or the API and worker use different Redis URLs (Pub/Sub bridge). |
