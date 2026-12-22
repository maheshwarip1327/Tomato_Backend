# Tomato Live — Order Dispatch & Live Tracking Backend

A production-oriented, asynchronous food delivery dispatch and real-time tracking backend designed around **Node.js (ES Modules)**, **Express 5**, **MongoDB + Mongoose (replica set transactions & `2dsphere` geospatial indexes)**, **Redis 7**, **BullMQ**, and **Socket.IO**.

## Problem Statement

Tomato Live handles high-frequency order dispatch in a single city (~50,000 orders/day average; peak dinner bursts significantly higher). When a restaurant marks an order `READY`, the platform must match the **nearest available delivery rider** asynchronously within seconds while strictly guaranteeing:

1. An order is **never assigned to two riders simultaneously**.
2. A rider **never exceeds `maxOrderCapacity`**.
3. Only `AVAILABLE` riders with **fresh GPS locations** and remaining capacity receive orders.
4. Dispatch **never blocks the HTTP request handler** — all matching executes in a separate BullMQ background worker process.
5. Customers receive **real-time rider GPS coordinates** and **updated ETAs** over authenticated Socket.IO rooms.

---

## Architecture Diagram

```mermaid
flowchart LR
    Customer["Customer App (HTTP + Socket.IO)"] -->|REST API / JWT| API["Express API Server (src/server.js)"]
    Admin["Restaurant / Admin"] -->|PATCH /orders/:id/ready| API
    Rider["Rider App (GPS every 5s)"] -->|POST /riders/location & Socket| API

    API -->|Orders, Riders, Assignments| Mongo[("MongoDB 7 (Replica Set rs0)")]
    API -->|Enqueue deterministic job| Redis[("Redis 7 (BullMQ + Cache + Pub/Sub)")]

    Redis -->|Async dispatch jobs| Worker["Independent Dispatch Worker (src/queues/dispatchWorker.js)"]
    Worker -->|"$geoNear + Haversine + Atomic Tx"| Mongo
    Worker -->|"Publish realtime events"| Redis
    Redis -->|"Subscribe & relay"| API
    API -->|"Socket.IO order:<id> & rider:<id>"| Customer
    API -->|"assignment_received"| Rider
```

---

## Technology Stack

| Layer | Technology |
| --- | --- |
| Runtime | Node.js (ES Modules) |
| HTTP Framework | Express 5 |
| Primary Database | MongoDB 7 (Replica Set `rs0`) + Mongoose 9 |
| Queue & Caching | Redis 7 Alpine + BullMQ 6 + `redis` + `ioredis` |
| Real-Time | Socket.IO 4 + Redis Pub/Sub cross-process bridge |
| Security | JWT, bcrypt, Helmet, CORS, `express-rate-limit`, Joi validation |
| Observability | Winston structured logging + Morgan HTTP logging |
| Testing | Jest 30 + Supertest |

> **Note:** No SQL database or Sequelize is used anywhere in this project. MongoDB stores all application state; Redis handles BullMQ queues, latest-location caching, history write throttling, and API-to-worker Socket.IO event relaying.

---

## Folder Structure

```text
server/
├── src/
│   ├── config/
│   │   ├── database.js          # Mongoose replica-set connection pool & topology probe
│   │   ├── redis.js             # node-redis cache client & ioredis BullMQ factory
│   │   └── socket.js            # JWT-authenticated Socket.IO + Redis Pub/Sub bridge
│   ├── models/
│   │   ├── User.js
│   │   ├── Rider.js             # 2dsphere GeoJSON index + capacity fields
│   │   ├── Order.js             # Order lifecycle & timestamps
│   │   ├── OrderAssignment.js   # Partial unique active-assignment index
│   │   ├── LocationHistory.js   # TTL retention index
│   │   └── index.js
│   ├── controllers/
│   │   ├── authController.js
│   │   ├── orderController.js
│   │   ├── riderController.js
│   │   ├── dispatchController.js
│   │   ├── trackingController.js
│   │   └── healthController.js
│   ├── services/
│   │   ├── authService.js
│   │   ├── orderService.js
│   │   ├── dispatchService.js
│   │   ├── riderMatchingService.js
│   │   ├── locationService.js
│   │   └── etaService.js
│   ├── queues/
│   │   ├── dispatchQueue.js     # Deterministic jobId enqueue & stats
│   │   ├── dispatchWorker.js    # Standalone BullMQ worker process
│   │   └── queueEvents.js       # Queue lifecycle listener
│   ├── routes/
│   │   ├── authRoutes.js
│   │   ├── orderRoutes.js
│   │   ├── riderRoutes.js
│   │   ├── dispatchRoutes.js
│   │   ├── trackingRoutes.js
│   │   └── healthRoutes.js
│   ├── middlewares/
│   │   ├── authMiddleware.js
│   │   ├── roleMiddleware.js
│   │   ├── validationMiddleware.js
│   │   └── errorMiddleware.js
│   ├── utils/
│   │   ├── constants.js
│   │   ├── distanceCalculator.js
│   │   ├── errors.js
│   │   ├── logger.js
│   │   ├── responseHandler.js
│   │   ├── validators.js
│   │   └── seed.js
│   ├── app.js
│   └── server.js
├── tests/
│   ├── setup.js
│   ├── auth.test.js
│   ├── orders.test.js
│   ├── dispatch.test.js
│   ├── riders.test.js
│   └── tracking.test.js
├── load-test/
│   └── dispatch-load.js         # Optional k6 load test script
├── docker-compose.yml
├── jest.config.js
├── .env.example
├── .gitignore
├── package.json
└── README.md
```

---

## Setup & Installation

### 1. Install dependencies

```bash
cd server
npm install
```

### 2. Configure environment variables

Copy `.env.example` to `.env` and update secrets:

```bash
cp .env.example .env
```

Key environment variables:

| Variable | Description | Default |
| --- | --- | --- |
| `PORT` | HTTP server port | `5000` |
| `MONGODB_URI` | MongoDB replica set URI | `mongodb://127.0.0.1:27017/tomato_live?replicaSet=rs0` |
| `JWT_SECRET` | Secret for signing JWTs | *(required)* |
| `JWT_EXPIRES_IN` | Token lifetime | `1d` |
| `REDIS_HOST` / `REDIS_PORT` | Redis connection | `127.0.0.1:6379` |
| `MAX_DISPATCH_RADIUS_KM` | Maximum dispatch search radius | `10` |
| `DISPATCH_RADII_KM` | Progressive search bands | `2,5,10` |
| `AVERAGE_RIDER_SPEED_KMH` | ETA speed assumption | `20` |
| `RIDER_LOCATION_MAX_AGE_SECONDS` | Stale GPS cutoff | `30` |
| `LOCATION_HISTORY_INTERVAL_SECONDS` | MongoDB history write throttle | `15` |
| `DISPATCH_JOB_ATTEMPTS` | BullMQ retry attempts | `5` |
| `DISPATCH_JOB_BACKOFF_MS` | Base exponential backoff delay | `3000` |
| `DISPATCH_WORKER_CONCURRENCY` | Jobs processed concurrently per worker | `10` |

> **Local host connection note:** Because the Docker replica set member advertises `mongodb:27017` internally, when connecting from your host machine use `directConnection=true` in `MONGODB_URI` (`mongodb://127.0.0.1:27017/tomato_live?replicaSet=rs0&directConnection=true`).

### 3. Start Docker infrastructure (MongoDB Replica Set + Redis 7)

```bash
docker compose up -d
docker compose ps
docker compose logs -f redis
docker compose logs -f mongodb
docker compose down
```

### 4. Seed sample users, riders & order

```bash
npm run seed
```

Seeded accounts (default password: `Tomato@123`):
- Admin: `admin@tomatolive.dev`
- Customers: `arun@tomatolive.dev`, `priya@tomatolive.dev`, `ravi@tomatolive.dev`
- Riders: `karthik@tomatolive.dev` (AVAILABLE), `suresh@tomatolive.dev` (AVAILABLE), `deepa@tomatolive.dev` (OFFLINE), `vijay@tomatolive.dev` (BUSY 2/2), `anitha@tomatolive.dev` (AVAILABLE)

### 5. Run API Server & Independent Dispatch Worker

Terminal 1 (Docker):
```bash
docker compose up -d
```

Terminal 2 (API Server):
```bash
npm run dev
```

Terminal 3 (BullMQ Dispatch Worker):
```bash
npm run worker
```

---

## API Documentation

All responses follow a consistent envelope:

**Success**
```json
{
  "success": true,
  "message": "Order created successfully",
  "data": {}
}
```

**Error**
```json
{
  "success": false,
  "message": "No available rider found",
  "error": "RIDER_UNAVAILABLE"
}
```

### Health Check
- `GET /api/health` — Checks Express, MongoDB topology (`replicaSet`, `transactionsSupported`), Redis ping, and BullMQ queue stats. Returns `503` if any critical service is degraded.

### Authentication (`/api/auth`)
- `POST /api/auth/register` — Register `CUSTOMER`, `RIDER` (also creates Rider profile with GeoJSON location), or `ADMIN`
- `POST /api/auth/login` — Authenticate and receive JWT
- `GET /api/auth/profile` *(Auth)* — Fetch authenticated profile (and rider profile if `RIDER`)
- `PATCH /api/auth/profile` *(Auth)* — Update `firstName`, `lastName`, `phone`

Example rider registration:
```json
POST /api/auth/register
{
  "firstName": "Karthik",
  "lastName": "Raj",
  "email": "karthik.new@tomatolive.dev",
  "phone": "+919876500001",
  "password": "Password@123",
  "role": "RIDER",
  "vehicleType": "BIKE",
  "latitude": 13.0827,
  "longitude": 80.2707,
  "maxOrderCapacity": 3
}
```

### Orders (`/api/orders`) *(Auth required)*
- `POST /api/orders` *(Customer/Admin)* — Create order (`CREATED`)
- `GET /api/orders?page=1&limit=20&status=CREATED` — List paginated orders (scoped by role)
- `GET /api/orders/:id` — Order details including assigned rider and latest assignment
- `PATCH /api/orders/:id/ready` *(Admin)* — Mark order `READY` and enqueue deterministic BullMQ dispatch job immediately
- `PATCH /api/orders/:id/pickup` *(Assigned Rider/Admin)* — Transition `ASSIGNED -> PICKED_UP`
- `PATCH /api/orders/:id/deliver` *(Assigned Rider/Admin)* — Transactionally transition `PICKED_UP -> DELIVERED`, complete assignment, and atomically release rider capacity
- `PATCH /api/orders/:id/cancel` *(Owner/Admin)* — Safely cancel order (`CREATED`, `READY`, or `ASSIGNED`), cancel active assignment, and release rider capacity

### Riders (`/api/riders`) *(Auth required)*
- `GET /api/riders` *(Admin)* — Paginated list of riders
- `GET /api/riders/me` *(Rider)* — Authenticated rider profile + active assignments
- `POST /api/riders/location` *(Rider)* — Ingest GPS update (`{ latitude, longitude }`), update GeoJSON, cache in Redis, throttle `LocationHistory`, broadcast to Socket.IO rooms, recalculate ETA
- `PATCH /api/riders/availability` *(Rider)* — Toggle `AVAILABLE` / `OFFLINE` (rejects `AVAILABLE` if at max capacity)
- `POST /api/riders/assignments/:id/accept` *(Rider)* — Accept `PENDING` assignment
- `POST /api/riders/assignments/:id/reject` *(Rider)* — Transactionally reject assignment, release capacity, revert order to `READY`, exclude rejecting rider, and re-enqueue dispatch
- `GET /api/riders/:id/history` *(Own Rider/Admin)* — Fetch rider GPS history

### Dispatch Administration (`/api/dispatch`) *(Admin only)*
- `GET /api/dispatch/queue` — BullMQ job counts
- `GET /api/dispatch/failed` — Recent failed jobs
- `GET /api/dispatch/orders/:orderId/assignments` — Full assignment history for an order
- `POST /api/dispatch/orders/:orderId` — Manually re-enqueue dispatch (`{ "forceRetry": true }`)

### Tracking & ETA (`/api/tracking`) *(Owner / Assigned Rider / Admin)*
- `GET /api/tracking/:orderId` — Current status, latest cached/DB rider location, and ETA
- `GET /api/tracking/:orderId/eta` — Real-time ETA calculation

Example ETA response:
```json
{
  "success": true,
  "message": "Order ETA calculated successfully",
  "data": {
    "orderId": "676800000000000000000001",
    "distanceKm": 3.5,
    "estimatedMinutes": 11,
    "estimatedArrivalTime": "2026-12-22T14:30:00.000Z",
    "approximationMethod": "HAVERSINE_STRAIGHT_LINE"
  }
}
```

---

## Order Lifecycle & Dispatch Workflow

`CREATED` → `READY` → `ASSIGNED` → `PICKED_UP` → `DELIVERED` (or `CANCELLED` from `CREATED`, `READY`, or `ASSIGNED`)

1. Restaurant/Admin calls `PATCH /api/orders/:id/ready`.
2. API updates MongoDB `status = 'READY'` and calls `enqueueOrderDispatch(orderId)` with deterministic job ID `dispatch-order-<orderId>`.
3. API returns `200 OK` immediately — zero rider matching happens in the HTTP thread.
4. Independent BullMQ worker picks up the job and runs `searchEligibleRidersByExpandingRadius`:
   - Band 1: `2 km` → Band 2: `5 km` → Band 3: `10 km` (bounded by `MAX_DISPATCH_RADIUS_KM`)
   - MongoDB `$geoNear` filters `availabilityStatus: 'AVAILABLE'`, `currentOrderCount < maxOrderCapacity`, fresh `lastLocationUpdate`, and excludes rejecting riders.
   - Re-scores candidates by exact Haversine distance and sorts ascending.
5. Worker iterates candidates and attempts assignment inside a **MongoDB transaction**:
   - Re-checks order is still `READY` and unassigned.
   - Atomically reserves rider capacity using conditional `findOneAndUpdate` with aggregation-pipeline update (incrementing `currentOrderCount` and flipping `availabilityStatus` to `BUSY` when reaching `maxOrderCapacity`).
   - Atomically transitions order `READY -> ASSIGNED`.
   - Inserts `OrderAssignment` (`status: 'PENDING'`) protected by partial unique index `unique_active_assignment_per_order`.
6. Worker publishes `rider_assigned`, `order_status_updated`, `eta_updated`, and `assignment_received` via Redis Pub/Sub to the API server's Socket.IO rooms.
7. If no rider is found, order stays `READY` and the worker throws `NoRiderAvailableError` so BullMQ retries with exponential backoff.

---

## Concurrency Protection Strategy

| Failure Mode | Protection Mechanism |
| --- | --- |
| Duplicate `READY` HTTP calls | Deterministic BullMQ jobId `dispatch-order-<orderId>` + `ORDER_STATUS.READY` guard |
| Two workers assigning same order | Transaction re-check + conditional `Order.findOneAndUpdate({ status: 'READY', assignedRiderId: null })` + MongoDB partial unique index `{ orderId: 1 }` for `PENDING`/`ACCEPTED` |
| Rider capacity overflow under burst | Atomic `Rider.findOneAndUpdate` checking `$expr: { $lt: ['$currentOrderCount', '$maxOrderCapacity'] }` + pipeline `$set` inside transaction |
| Partial writes on crash | All multi-document state changes (`Order`, `Rider`, `OrderAssignment`) execute inside `session.withTransaction()` |
| WriteConflict / transient errors | Caught gracefully; transaction rolls back and worker moves to next nearest candidate or retries via BullMQ backoff |
| Stale rider GPS | `lastLocationUpdate >= now - RIDER_LOCATION_MAX_AGE_SECONDS` filter in `$geoNear` |

---

## Socket.IO Events

Authenticate during connection via `auth: { token: "<JWT>" }` or `Authorization: Bearer <JWT>`.

| Direction | Event | Description |
| --- | --- | --- |
| Customer → Server | `join_order_tracking` | Join `order:<orderId>` (strict ownership check) |
| Customer → Server | `leave_order_tracking` | Leave `order:<orderId>` |
| Rider → Server | `location_update` | Emit `{ latitude, longitude }` (rider own ID only) |
| Rider → Server | `assignment_accepted` | Accept `{ assignmentId }` |
| Rider → Server | `assignment_rejected` | Reject `{ assignmentId, reason }` |
| Server → Order Room | `rider_assigned` | Sent when worker assigns a rider |
| Server → Order Room | `rider_location_updated` | Live GPS broadcast |
| Server → Order Room | `order_status_updated` | Order state changes |
| Server → Order Room | `eta_updated` | Recalculated ETA on meaningful movement |
| Server → Order Room | `delivery_completed` | Order delivered confirmation |
| Server → Rider Room | `assignment_received` | New pending dispatch offer |

---

## ETA Approximation Note

The `etaService` computes delivery time using **great-circle Haversine straight-line distance** combined with `AVERAGE_RIDER_SPEED_KMH` and optional `PREP_TIME_MINUTES` (when the rider is still en route to pick up the order). This is an approximation; real-world road routing, turn-by-turn distance, and live traffic can be integrated later via OSRM, Mapbox Directions, or Google Routes API.

---

## Testing

Run the full Jest + Supertest suite (requires MongoDB replica set `rs0` and Redis 7 running):

```bash
npm test
npm run test:watch
```

Tests cover registration, login, order lifecycle, deterministic BullMQ job creation, nearest-rider matching, exclusion of BUSY/OFFLINE/stale/full riders, concurrent duplicate-order protection, concurrent capacity-overflow protection, GPS ingestion & throttling, invalid coordinates, unauthorized tracking access, ETA calculation, delivery capacity release, and BullMQ retry-until-rider-available recovery.

---

## Load Testing

An optional k6 script is included at `load-test/dispatch-load.js`. Note that 50,000 orders/day capacity has **not** been claimed as verified until executed against production-sized infrastructure.

---

## Troubleshooting

- **`Transaction numbers are only allowed on a replica set member or mongos`**: Ensure MongoDB is started as replica set `rs0` via `docker compose up -d` and wait for `mongo-init` to complete. Check `GET /api/health` (`services.mongodb.transactionsSupported: true`).
- **Port 27017 already in use on Windows**: Stop any local standalone Windows MongoDB service (`Stop-Service MongoDB`) or change the host port mapping in `docker-compose.yml` and `MONGODB_URI`.
- **BullMQ ESM connection error**: This project uses `ioredis` instances via `createIORedisClient()` for BullMQ 6 compatibility under native ES Modules.
- **No riders matched**: Confirm rider `availabilityStatus` is `AVAILABLE`, `currentOrderCount < maxOrderCapacity`, and `lastLocationUpdate` is within `RIDER_LOCATION_MAX_AGE_SECONDS`.

---

## Future Improvements

- Road-network routing and live traffic ETA (OSRM / Google Routes API).
- Restaurant user role and dedicated restaurant management collection.
- Push notifications (FCM/APNs) for offline rider/customer alerts.
- OpenTelemetry tracing and Prometheus metrics for dispatch latency SLAs.
- Multi-order batching/route optimization and dead-letter queue dashboard (Bull Board).
