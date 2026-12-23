 import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import mongoose from 'mongoose';
import { io as createSocketClient } from 'socket.io-client';
import app from '../src/app.js';
import {
  closeSocketConnections,
  initializeSocketIO,
  registerSocketHandlers,
} from '../src/config/socket.js';
import { updateRiderLocation } from '../src/services/locationService.js';
import { acceptAssignment, rejectAssignment } from '../src/services/dispatchService.js';
import { OrderAssignment, Rider } from '../src/models/index.js';
import { SOCKET_EVENTS } from '../src/utils/constants.js';
import {
  clearTestDatabase,
  setupTestEnvironment,
  teardownTestEnvironment,
} from './setup.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKER_SCRIPT = path.resolve(__dirname, '../src/queues/dispatchWorker.js');

const waitForEvent = (socket, eventName, timeoutMs = 15000) => {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for socket event: ${eventName}`));
    }, timeoutMs);
    socket.once(eventName, (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
};

const emitWithAck = (socket, eventName, payload) => {
  return new Promise((resolve, reject) => {
    socket.timeout(5000).emit(eventName, payload, (err, response) => {
      if (err) reject(err);
      else resolve(response);
    });
  });
};

const connectClient = (url, token = null) => {
  return new Promise((resolve, reject) => {
    const client = createSocketClient(url, {
      transports: ['websocket'],
      autoConnect: true,
      reconnection: false,
      ...(token ? { auth: { token } } : {}),
    });

    const onConnect = () => {
      client.off('connect_error', onError);
      resolve(client);
    };
    const onError = (err) => {
      client.off('connect', onConnect);
      client.close();
      reject(err);
    };

    client.once('connect', onConnect);
    client.once('connect_error', onError);
  });
};

const waitForCondition = async (predicate, timeoutMs = 15000, intervalMs = 150) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
};

/**
 * End-to-end real-time integration:
 *   Separate BullMQ worker process -> Redis Pub/Sub -> API process Socket.IO -> clients.
 *
 * This complements tests/socket.test.js (which exercises in-process dispatch) by proving
 * the cross-process Redis bridge that production relies on actually delivers every
 * real-time event to the right authenticated clients.
 */
describe('Socket.IO End-to-End Real-Time Flow (separate worker process)', () => {
  let httpServer;
  let serverUrl;
  let owner;
  let intruder;
  let rider;
  let admin;
  let orderId;
  let workerChild = null;
  let workerLogs = '';
  const openClients = [];

  const trackClient = (client) => {
    openClients.push(client);
    return client;
  };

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
        DISPATCH_JOB_ATTEMPTS: '3',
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

  beforeAll(async () => {
    await setupTestEnvironment();
    httpServer = http.createServer(app);
    registerSocketHandlers({
      onLocationUpdate: updateRiderLocation,
      onAssignmentAccepted: acceptAssignment,
      onAssignmentRejected: rejectAssignment,
    });
    await initializeSocketIO(httpServer, { enableRedisBridge: true });

    await new Promise((resolve) => {
      httpServer.listen(0, '127.0.0.1', resolve);
    });
    const addr = httpServer.address();
    serverUrl = `http://127.0.0.1:${addr.port}`;
  });

  beforeEach(async () => {
    await clearTestDatabase();

    owner = (
      await request(app).post('/api/auth/register').send({
        firstName: 'E2E',
        lastName: 'Owner',
        email: 'e2e_owner@test.dev',
        phone: '+919610000001',
        password: 'Password@123',
        role: 'CUSTOMER',
      })
    ).body.data;

    intruder = (
      await request(app).post('/api/auth/register').send({
        firstName: 'E2E',
        lastName: 'Intruder',
        email: 'e2e_intruder@test.dev',
        phone: '+919610000002',
        password: 'Password@123',
        role: 'CUSTOMER',
      })
    ).body.data;

    admin = (
      await request(app).post('/api/auth/register').send({
        firstName: 'E2E',
        lastName: 'Admin',
        email: 'e2e_admin@test.dev',
        phone: '+919610000003',
        password: 'Password@123',
        role: 'ADMIN',
      })
    ).body.data;

    rider = (
      await request(app).post('/api/auth/register').send({
        firstName: 'E2E',
        lastName: 'Rider',
        email: 'e2e_rider@test.dev',
        phone: '+919610000004',
        password: 'Password@123',
        role: 'RIDER',
        vehicleType: 'BIKE',
        latitude: 13.0827,
        longitude: 80.2707,
        maxOrderCapacity: 2,
      })
    ).body.data;

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        restaurantId: new mongoose.Types.ObjectId().toString(),
        items: [{ itemName: 'Dosa', quantity: 2, price: 100 }],
        restaurantLocation: { latitude: 13.082, longitude: 80.271 },
        deliveryLocation: { latitude: 13.065, longitude: 80.255 },
        deliveryAddress: 'E2E Test Street',
      });
    orderId = orderRes.body.data.order._id;
  });

  afterEach(async () => {
    while (openClients.length > 0) {
      const c = openClients.pop();
      if (c.connected) c.disconnect();
      else c.close();
    }
    await stopIndependentWorker();
  });

  afterAll(async () => {
    await closeSocketConnections();
    if (httpServer) {
      await new Promise((resolve) => httpServer.close(resolve));
    }
    await teardownTestEnvironment();
  });

  test('Customer + rider connect with valid JWTs and receive assignment, GPS, pickup and delivery events relayed from the independent worker', async () => {
    await startIndependentWorker();

    // 1 & 2. Customer and rider connect using valid authentication tokens
    const ownerSocket = trackClient(await connectClient(serverUrl, owner.token));
    const riderSocket = trackClient(await connectClient(serverUrl, rider.token));
    expect(ownerSocket.connected).toBe(true);
    expect(riderSocket.connected).toBe(true);

    // 3. Customer subscribes to the order tracking room
    const joinAck = await emitWithAck(ownerSocket, SOCKET_EVENTS.JOIN_ORDER_TRACKING, { orderId });
    expect(joinAck.success).toBe(true);
    expect(joinAck.room).toBe(`order:${orderId}`);

    // 6. Order assignment events delivered when the SEPARATE worker process assigns a rider
    // Collect every order_status_updated (READY is emitted by markOrderReady first, then
    // ASSIGNED is published by the worker) so we can assert on the sequence.
    const statusEvents = [];
    ownerSocket.on(SOCKET_EVENTS.ORDER_STATUS_UPDATED, (e) => statusEvents.push(e));
    const assignedPromise = waitForEvent(ownerSocket, SOCKET_EVENTS.RIDER_ASSIGNED);
    const etaPromise = waitForEvent(ownerSocket, SOCKET_EVENTS.ETA_UPDATED);
    const offerPromise = waitForEvent(riderSocket, SOCKET_EVENTS.ASSIGNMENT_RECEIVED);

    const readyRes = await request(app)
      .patch(`/api/orders/${orderId}/ready`)
      .set('Authorization', `Bearer ${admin.token}`);
    expect(readyRes.status).toBe(200);

    const [assignedEvent, etaEvent, offerEvent] = await Promise.all([
      assignedPromise,
      etaPromise,
      offerPromise,
    ]);

    // The worker's ASSIGNED status update may arrive right before/after rider_assigned
    const statusAssigned = await waitForCondition(
      () => statusEvents.some((e) => e.orderId === orderId && e.status === 'ASSIGNED'),
      5000
    ).then(() => statusEvents.find((e) => e.orderId === orderId && e.status === 'ASSIGNED'));
    expect(statusAssigned).toBeTruthy();
    const statuses = statusEvents.filter((e) => e.orderId === orderId).map((e) => e.status);
    expect(statuses).toContain('READY');
    // READY must precede ASSIGNED
    expect(statuses.indexOf('READY')).toBeLessThan(statuses.indexOf('ASSIGNED'));

    // Payload structure checks against the real implementation
    expect(assignedEvent).toMatchObject({
      orderId,
      riderId: rider.rider._id,
      assignmentId: expect.any(String),
    });
    expect(assignedEvent.eta).toMatchObject({
      orderId,
      estimatedMinutes: expect.any(Number),
    });
    expect(statusAssigned).toMatchObject({ orderId, status: 'ASSIGNED' });
    expect(etaEvent.orderId).toBe(orderId);
    expect(etaEvent.estimatedMinutes).toBeGreaterThan(0);
    expect(offerEvent).toMatchObject({
      orderId,
      assignmentId: assignedEvent.assignmentId,
      restaurantLocation: expect.any(Object),
      deliveryLocation: expect.any(Object),
    });

    // 4 & 5. Rider sends GPS location update via socket -> correct customer receives it live
    const locPromise = waitForEvent(ownerSocket, SOCKET_EVENTS.RIDER_LOCATION_UPDATED);
    const locAck = await emitWithAck(riderSocket, SOCKET_EVENTS.LOCATION_UPDATE, {
      latitude: 13.075,
      longitude: 80.265,
    });
    expect(locAck.success).toBe(true);

    const locEvent = await locPromise;
    expect(locEvent).toMatchObject({
      orderId,
      riderId: rider.rider._id,
      latitude: 13.075,
      longitude: 80.265,
    });

    // 7. Pickup and delivery status updates broadcast to the customer room
    const pickupStatusPromise = waitForEvent(ownerSocket, SOCKET_EVENTS.ORDER_STATUS_UPDATED);
    const pickupRes = await request(app)
      .patch(`/api/orders/${orderId}/pickup`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(pickupRes.status).toBe(200);
    const pickupEvent = await pickupStatusPromise;
    expect(pickupEvent).toMatchObject({ orderId, status: 'PICKED_UP' });

    const deliveredPromise = waitForEvent(ownerSocket, SOCKET_EVENTS.DELIVERY_COMPLETED);
    const deliveredStatusPromise = waitForEvent(ownerSocket, SOCKET_EVENTS.ORDER_STATUS_UPDATED);
    const deliverRes = await request(app)
      .patch(`/api/orders/${orderId}/deliver`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(deliverRes.status).toBe(200);

    const [deliveredEvent, deliveredStatus] = await Promise.all([
      deliveredPromise,
      deliveredStatusPromise,
    ]);
    expect(deliveredEvent).toMatchObject({
      orderId,
      riderId: rider.rider._id,
      status: 'DELIVERED',
    });
    expect(deliveredStatus).toMatchObject({ orderId, status: 'DELIVERED' });

    // Sanity: assignment persisted once and rider capacity released
    const activeAssignments = await OrderAssignment.countDocuments({
      orderId,
      status: { $in: ['PENDING', 'ACCEPTED'] },
    });
    expect(activeAssignments).toBe(0);
    const riderDoc = await Rider.findById(rider.rider._id).lean();
    expect(riderDoc.currentOrderCount).toBe(0);
  });

  test('8. Unauthorized user cannot join another customer order room even while the worker is active', async () => {
    await startIndependentWorker();

    const intruderSocket = trackClient(await connectClient(serverUrl, intruder.token));
    const errPromise = waitForEvent(intruderSocket, SOCKET_EVENTS.SOCKET_ERROR);

    const ack = await emitWithAck(intruderSocket, SOCKET_EVENTS.JOIN_ORDER_TRACKING, { orderId });
    const errEvent = await errPromise;

    expect(ack.success).toBe(false);
    expect(ack.error).toBe('FORBIDDEN');
    expect(errEvent.error).toBe('FORBIDDEN');

    // Intruder must NOT receive events after the order is dispatched
    let leaked = false;
    intruderSocket.on(SOCKET_EVENTS.RIDER_ASSIGNED, () => {
      leaked = true;
    });
    intruderSocket.on(SOCKET_EVENTS.RIDER_LOCATION_UPDATED, () => {
      leaked = true;
    });

    const ownerSocket = trackClient(await connectClient(serverUrl, owner.token));
    await emitWithAck(ownerSocket, SOCKET_EVENTS.JOIN_ORDER_TRACKING, { orderId });
    const assignedPromise = waitForEvent(ownerSocket, SOCKET_EVENTS.RIDER_ASSIGNED);

    await request(app)
      .patch(`/api/orders/${orderId}/ready`)
      .set('Authorization', `Bearer ${admin.token}`);

    await assignedPromise;

    const riderSocket = trackClient(await connectClient(serverUrl, rider.token));
    await emitWithAck(riderSocket, SOCKET_EVENTS.LOCATION_UPDATE, {
      latitude: 13.076,
      longitude: 80.266,
    });

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(leaked).toBe(false);
  });

  test('9. Client that disconnects mid-flow can reconnect and resume live tracking via Redis bridge', async () => {
    await startIndependentWorker();

    const ownerSocket1 = trackClient(await connectClient(serverUrl, owner.token));
    const riderSocket = trackClient(await connectClient(serverUrl, rider.token));
    await emitWithAck(ownerSocket1, SOCKET_EVENTS.JOIN_ORDER_TRACKING, { orderId });

    const assignedPromise = waitForEvent(ownerSocket1, SOCKET_EVENTS.RIDER_ASSIGNED);
    await request(app)
      .patch(`/api/orders/${orderId}/ready`)
      .set('Authorization', `Bearer ${admin.token}`);
    await assignedPromise;

    // Drop the customer connection
    const disconnected = new Promise((resolve) => ownerSocket1.once('disconnect', resolve));
    ownerSocket1.disconnect();
    await disconnected;

    // Reconnect and rejoin the order room
    const ownerSocket2 = trackClient(await connectClient(serverUrl, owner.token));
    const rejoinAck = await emitWithAck(ownerSocket2, SOCKET_EVENTS.JOIN_ORDER_TRACKING, { orderId });
    expect(rejoinAck.success).toBe(true);

    const locPromise = waitForEvent(ownerSocket2, SOCKET_EVENTS.RIDER_LOCATION_UPDATED);
    await emitWithAck(riderSocket, SOCKET_EVENTS.LOCATION_UPDATE, {
      latitude: 13.077,
      longitude: 80.267,
    });

    const locEvent = await locPromise;
    expect(locEvent).toMatchObject({
      orderId,
      latitude: 13.077,
      longitude: 80.267,
    });
  });
});
