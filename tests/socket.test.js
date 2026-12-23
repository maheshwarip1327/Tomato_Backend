import http from 'node:http';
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
import { acceptAssignment, dispatchOrder, rejectAssignment } from '../src/services/dispatchService.js';
import { Order, Rider } from '../src/models/index.js';
import { SOCKET_EVENTS } from '../src/utils/constants.js';
import {
  clearTestDatabase,
  setupTestEnvironment,
  teardownTestEnvironment,
} from './setup.js';

const waitForEvent = (socket, eventName, timeoutMs = 5000) => {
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

describe('Socket.IO Authentication, Room Authorization & Live Events', () => {
  let httpServer;
  let serverUrl;
  let owner;
  let intruder;
  let rider;
  let admin;
  let orderId;
  const openClients = [];

  const trackClient = (client) => {
    openClients.push(client);
    return client;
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
        firstName: 'Socket',
        lastName: 'Owner',
        email: 'sockowner@test.dev',
        phone: '+919600000001',
        password: 'Password@123',
        role: 'CUSTOMER',
      })
    ).body.data;

    intruder = (
      await request(app).post('/api/auth/register').send({
        firstName: 'Socket',
        lastName: 'Intruder',
        email: 'sockintruder@test.dev',
        phone: '+919600000002',
        password: 'Password@123',
        role: 'CUSTOMER',
      })
    ).body.data;

    admin = (
      await request(app).post('/api/auth/register').send({
        firstName: 'Socket',
        lastName: 'Admin',
        email: 'sockadmin@test.dev',
        phone: '+919600000003',
        password: 'Password@123',
        role: 'ADMIN',
      })
    ).body.data;

    rider = (
      await request(app).post('/api/auth/register').send({
        firstName: 'Socket',
        lastName: 'Rider',
        email: 'sockrider@test.dev',
        phone: '+919600000004',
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
        deliveryAddress: 'Socket Test Street',
      });
    orderId = orderRes.body.data.order._id;
  });

  afterEach(() => {
    while (openClients.length > 0) {
      const c = openClients.pop();
      if (c.connected) c.disconnect();
      else c.close();
    }
  });

  afterAll(async () => {
    await closeSocketConnections();
    if (httpServer) {
      await new Promise((resolve) => httpServer.close(resolve));
    }
    await teardownTestEnvironment();
  });

  test('Rejects unauthenticated and invalid-JWT socket connections', async () => {
    await expect(connectClient(serverUrl)).rejects.toThrow(/UNAUTHORIZED/i);
    await expect(connectClient(serverUrl, 'invalid.jwt.token')).rejects.toThrow(/UNAUTHORIZED/i);
  });

  test('Blocks unauthorized customer from joining another customer order room', async () => {
    const intruderSocket = trackClient(await connectClient(serverUrl, intruder.token));
    const errPromise = waitForEvent(intruderSocket, SOCKET_EVENTS.SOCKET_ERROR);

    const ack = await emitWithAck(intruderSocket, SOCKET_EVENTS.JOIN_ORDER_TRACKING, { orderId });
    const errEvent = await errPromise;

    expect(ack.success).toBe(false);
    expect(ack.error).toBe('FORBIDDEN');
    expect(errEvent.error).toBe('FORBIDDEN');

    // Admin can join any order room
    const adminSocket = trackClient(await connectClient(serverUrl, admin.token));
    const adminAck = await emitWithAck(adminSocket, SOCKET_EVENTS.JOIN_ORDER_TRACKING, { orderId });
    expect(adminAck.success).toBe(true);
    expect(adminAck.room).toBe(`order:${orderId}`);
  });

  test('Delivers rider_assigned, assignment_received, rider_location_updated, eta_updated, accept, and delivery_completed live', async () => {
    const ownerSocket = trackClient(await connectClient(serverUrl, owner.token));
    const riderSocket = trackClient(await connectClient(serverUrl, rider.token));

    const joinAck = await emitWithAck(ownerSocket, SOCKET_EVENTS.JOIN_ORDER_TRACKING, { orderId });
    expect(joinAck.success).toBe(true);

    // Prepare listeners before dispatching
    const assignedPromise = waitForEvent(ownerSocket, SOCKET_EVENTS.RIDER_ASSIGNED);
    const etaPromise = waitForEvent(ownerSocket, SOCKET_EVENTS.ETA_UPDATED);
    const offerPromise = waitForEvent(riderSocket, SOCKET_EVENTS.ASSIGNMENT_RECEIVED);

    await Order.findByIdAndUpdate(orderId, { status: 'READY', readyAt: new Date() });
    const dispatchResult = await dispatchOrder(orderId);
    expect(dispatchResult.assigned).toBe(true);

    const [assignedEvent, etaEvent, offerEvent] = await Promise.all([
      assignedPromise,
      etaPromise,
      offerPromise,
    ]);

    expect(assignedEvent.orderId).toBe(orderId);
    expect(assignedEvent.riderId).toBe(rider.rider._id);
    expect(etaEvent.estimatedMinutes).toBeGreaterThan(0);
    expect(offerEvent.orderId).toBe(orderId);
    expect(offerEvent.assignmentId).toBeTruthy();

    // Rider accepts assignment via socket
    const statusAcceptPromise = waitForEvent(ownerSocket, SOCKET_EVENTS.ORDER_STATUS_UPDATED);
    const acceptAck = await emitWithAck(riderSocket, SOCKET_EVENTS.ASSIGNMENT_ACCEPTED, {
      assignmentId: offerEvent.assignmentId,
    });
    expect(acceptAck.success).toBe(true);
    const acceptStatusEvent = await statusAcceptPromise;
    expect(acceptStatusEvent.assignmentStatus).toBe('ACCEPTED');

    // Rider rejects invalid / spoofed location updates
    const nullCoordAck = await emitWithAck(riderSocket, SOCKET_EVENTS.LOCATION_UPDATE, {
      latitude: null,
      longitude: '',
    });
    expect(nullCoordAck.success).toBe(false);

    const spoofAck = await emitWithAck(riderSocket, SOCKET_EVENTS.LOCATION_UPDATE, {
      riderId: '507f1f77bcf86cd799439011',
      latitude: 13.075,
      longitude: 80.265,
    });
    expect(spoofAck.success).toBe(false);
    expect(spoofAck.message).toMatch(/FORBIDDEN/i);

    // Rider emits meaningful valid movement -> customer receives location + recalculated ETA
    const locPromise = waitForEvent(ownerSocket, SOCKET_EVENTS.RIDER_LOCATION_UPDATED);
    const etaMovePromise = waitForEvent(ownerSocket, SOCKET_EVENTS.ETA_UPDATED);

    const locAck = await emitWithAck(riderSocket, SOCKET_EVENTS.LOCATION_UPDATE, {
      latitude: 13.072,
      longitude: 80.262,
    });
    expect(locAck.success).toBe(true);

    const [locEvent, movedEta] = await Promise.all([locPromise, etaMovePromise]);
    expect(locEvent.latitude).toBe(13.072);
    expect(locEvent.longitude).toBe(80.262);
    expect(movedEta.orderId).toBe(orderId);

    // Complete pickup and delivery via HTTP and verify live status + delivery_completed events
    const pickupStatusPromise = waitForEvent(ownerSocket, SOCKET_EVENTS.ORDER_STATUS_UPDATED);
    const pickupRes = await request(app)
      .patch(`/api/orders/${orderId}/pickup`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(pickupRes.status).toBe(200);
    const pickupEvent = await pickupStatusPromise;
    expect(pickupEvent.status).toBe('PICKED_UP');
    expect(pickupEvent.orderId).toBe(orderId);

    const completedPromise = waitForEvent(ownerSocket, SOCKET_EVENTS.DELIVERY_COMPLETED);
    const deliverRes = await request(app)
      .patch(`/api/orders/${orderId}/deliver`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(deliverRes.status).toBe(200);

    const completedEvent = await completedPromise;
    expect(completedEvent.status).toBe('DELIVERED');
    expect(completedEvent.orderId).toBe(orderId);
  });

  test('Rider rejecting assignment via socket releases capacity and reverts order to READY', async () => {
    const riderSocket = trackClient(await connectClient(serverUrl, rider.token));
    const ownerSocket = trackClient(await connectClient(serverUrl, owner.token));

    await emitWithAck(ownerSocket, SOCKET_EVENTS.JOIN_ORDER_TRACKING, { orderId });
    const offerPromise = waitForEvent(riderSocket, SOCKET_EVENTS.ASSIGNMENT_RECEIVED);

    await Order.findByIdAndUpdate(orderId, { status: 'READY', readyAt: new Date() });
    await dispatchOrder(orderId);
    const offer = await offerPromise;

    const statusRevertPromise = waitForEvent(ownerSocket, SOCKET_EVENTS.ORDER_STATUS_UPDATED);
    const rejectAck = await emitWithAck(riderSocket, SOCKET_EVENTS.ASSIGNMENT_REJECTED, {
      assignmentId: offer.assignmentId,
      reason: 'Bike flat tire',
    });

    expect(rejectAck.success).toBe(true);
    const revertEvent = await statusRevertPromise;
    expect(revertEvent.status).toBe('READY');

    const updatedRider = await Rider.findById(rider.rider._id);
    expect(updatedRider.currentOrderCount).toBe(0);
    expect(updatedRider.availabilityStatus).toBe('AVAILABLE');

    const updatedOrder = await Order.findById(orderId);
    expect(updatedOrder.status).toBe('READY');
    expect(updatedOrder.assignedRiderId).toBeNull();
    expect(updatedOrder.excludedRiderIds.map((id) => id.toString())).toContain(rider.rider._id);
  });

  test('Customer leaving order room stops receiving location updates', async () => {
    const ownerSocket = trackClient(await connectClient(serverUrl, owner.token));
    const riderSocket = trackClient(await connectClient(serverUrl, rider.token));

    await emitWithAck(ownerSocket, SOCKET_EVENTS.JOIN_ORDER_TRACKING, { orderId });
    await Order.findByIdAndUpdate(orderId, { status: 'READY', readyAt: new Date() });
    await dispatchOrder(orderId);

    const leaveAck = await emitWithAck(ownerSocket, SOCKET_EVENTS.LEAVE_ORDER_TRACKING, { orderId });
    expect(leaveAck.success).toBe(true);

    let receivedAfterLeave = false;
    ownerSocket.on(SOCKET_EVENTS.RIDER_LOCATION_UPDATED, () => {
      receivedAfterLeave = true;
    });

    await emitWithAck(riderSocket, SOCKET_EVENTS.LOCATION_UPDATE, {
      latitude: 13.079,
      longitude: 80.268,
    });

    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(receivedAfterLeave).toBe(false);
  });

  test('Disconnected customer can reconnect, rejoin order room, and resume live location updates', async () => {
    const ownerSocket1 = trackClient(await connectClient(serverUrl, owner.token));
    const riderSocket = trackClient(await connectClient(serverUrl, rider.token));

    const firstJoin = await emitWithAck(ownerSocket1, SOCKET_EVENTS.JOIN_ORDER_TRACKING, { orderId });
    expect(firstJoin.success).toBe(true);

    await Order.findByIdAndUpdate(orderId, { status: 'READY', readyAt: new Date() });
    await dispatchOrder(orderId);

    // Simulate client disconnect
    const disconnectedPromise = new Promise((resolve) => ownerSocket1.once('disconnect', resolve));
    ownerSocket1.disconnect();
    await disconnectedPromise;
    expect(ownerSocket1.connected).toBe(false);

    // Reconnect (new socket connection) and re-subscribe to order room
    const ownerSocket2 = trackClient(await connectClient(serverUrl, owner.token));
    const rejoinAck = await emitWithAck(ownerSocket2, SOCKET_EVENTS.JOIN_ORDER_TRACKING, { orderId });
    expect(rejoinAck.success).toBe(true);

    const locPromise = waitForEvent(ownerSocket2, SOCKET_EVENTS.RIDER_LOCATION_UPDATED);
    const locAck = await emitWithAck(riderSocket, SOCKET_EVENTS.LOCATION_UPDATE, {
      latitude: 13.074,
      longitude: 80.264,
    });
    expect(locAck.success).toBe(true);

    const locEvent = await locPromise;
    expect(locEvent.orderId).toBe(orderId);
    expect(locEvent.latitude).toBe(13.074);
    expect(locEvent.longitude).toBe(80.264);
  });

  test('Multiple customers and riders stay strictly isolated to their own rooms', async () => {
    // Register a second rider far enough that each order matches its own nearest rider
    const rider2 = (
      await request(app).post('/api/auth/register').send({
        firstName: 'Second',
        lastName: 'Rider',
        email: 'sockrider2@test.dev',
        phone: '+919600000005',
        password: 'Password@123',
        role: 'RIDER',
        vehicleType: 'SCOOTER',
        latitude: 13.150,
        longitude: 80.320,
        maxOrderCapacity: 2,
      })
    ).body.data;

    // Order B belongs to intruder (Customer B) near Rider 2
    const orderBRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${intruder.token}`)
      .send({
        restaurantId: new mongoose.Types.ObjectId().toString(),
        items: [{ itemName: 'Idli', quantity: 1, price: 80 }],
        restaurantLocation: { latitude: 13.149, longitude: 80.319 },
        deliveryLocation: { latitude: 13.140, longitude: 80.310 },
        deliveryAddress: 'Customer B Street',
      });
    const orderBId = orderBRes.body.data.order._id;

    const custASocket = trackClient(await connectClient(serverUrl, owner.token));
    const custBSocket = trackClient(await connectClient(serverUrl, intruder.token));
    const riderASocket = trackClient(await connectClient(serverUrl, rider.token));
    const riderBSocket = trackClient(await connectClient(serverUrl, rider2.token));

    await emitWithAck(custASocket, SOCKET_EVENTS.JOIN_ORDER_TRACKING, { orderId });
    await emitWithAck(custBSocket, SOCKET_EVENTS.JOIN_ORDER_TRACKING, { orderId: orderBId });

    const custALeaks = [];
    const custBLeaks = [];
    const riderALeaks = [];
    const riderBLeaks = [];

    custASocket.on(SOCKET_EVENTS.RIDER_LOCATION_UPDATED, (e) => {
      if (e.orderId !== orderId) custALeaks.push(e);
    });
    custBSocket.on(SOCKET_EVENTS.RIDER_LOCATION_UPDATED, (e) => {
      if (e.orderId !== orderBId) custBLeaks.push(e);
    });
    riderASocket.on(SOCKET_EVENTS.ASSIGNMENT_RECEIVED, (e) => {
      if (e.orderId !== orderId) riderALeaks.push(e);
    });
    riderBSocket.on(SOCKET_EVENTS.ASSIGNMENT_RECEIVED, (e) => {
      if (e.orderId !== orderBId) riderBLeaks.push(e);
    });

    const offerAPromise = waitForEvent(riderASocket, SOCKET_EVENTS.ASSIGNMENT_RECEIVED);
    const offerBPromise = waitForEvent(riderBSocket, SOCKET_EVENTS.ASSIGNMENT_RECEIVED);

    await Order.updateMany(
      { _id: { $in: [orderId, orderBId] } },
      { $set: { status: 'READY', readyAt: new Date() } }
    );
    await dispatchOrder(orderId);
    await dispatchOrder(orderBId);

    const [offerA, offerB] = await Promise.all([offerAPromise, offerBPromise]);
    expect(offerA.orderId).toBe(orderId);
    expect(offerB.orderId).toBe(orderBId);

    const locAPromise = waitForEvent(custASocket, SOCKET_EVENTS.RIDER_LOCATION_UPDATED);
    const locBPromise = waitForEvent(custBSocket, SOCKET_EVENTS.RIDER_LOCATION_UPDATED);

    await emitWithAck(riderASocket, SOCKET_EVENTS.LOCATION_UPDATE, {
      latitude: 13.081,
      longitude: 80.269,
    });
    await emitWithAck(riderBSocket, SOCKET_EVENTS.LOCATION_UPDATE, {
      latitude: 13.148,
      longitude: 80.318,
    });

    const [locA, locB] = await Promise.all([locAPromise, locBPromise]);
    expect(locA.orderId).toBe(orderId);
    expect(locA.riderId).toBe(rider.rider._id);
    expect(locB.orderId).toBe(orderBId);
    expect(locB.riderId).toBe(rider2.rider._id);

    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(custALeaks).toHaveLength(0);
    expect(custBLeaks).toHaveLength(0);
    expect(riderALeaks).toHaveLength(0);
    expect(riderBLeaks).toHaveLength(0);
  });
});
