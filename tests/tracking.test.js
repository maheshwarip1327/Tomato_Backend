import request from 'supertest';
import mongoose from 'mongoose';
import app from '../src/app.js';
import { Order } from '../src/models/index.js';
import { dispatchOrder } from '../src/services/dispatchService.js';
import { calculateETA } from '../src/services/etaService.js';
import {
  clearTestDatabase,
  setupTestEnvironment,
  teardownTestEnvironment,
} from './setup.js';

describe('Tracking & ETA API', () => {
  let owner;
  let intruder;
  let rider;
  let orderId;

  beforeAll(setupTestEnvironment);
  beforeEach(async () => {
    await clearTestDatabase();

    owner = (
      await request(app).post('/api/auth/register').send({
        firstName: 'Owner',
        lastName: 'Cust',
        email: 'owner@test.dev',
        phone: '+919300000001',
        password: 'Password@123',
        role: 'CUSTOMER',
      })
    ).body.data;

    intruder = (
      await request(app).post('/api/auth/register').send({
        firstName: 'Intruder',
        lastName: 'Cust',
        email: 'intruder@test.dev',
        phone: '+919300000002',
        password: 'Password@123',
        role: 'CUSTOMER',
      })
    ).body.data;

    rider = (
      await request(app).post('/api/auth/register').send({
        firstName: 'Track',
        lastName: 'Rider',
        email: 'trackrider@test.dev',
        phone: '+919300000003',
        password: 'Password@123',
        role: 'RIDER',
        vehicleType: 'BIKE',
        latitude: 13.0827,
        longitude: 80.2707,
      })
    ).body.data;

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        restaurantId: new mongoose.Types.ObjectId().toString(),
        items: [{ itemName: 'Pizza', quantity: 1, price: 399 }],
        restaurantLocation: { latitude: 13.082, longitude: 80.271 },
        deliveryLocation: { latitude: 13.065, longitude: 80.255 },
      });

    orderId = orderRes.body.data.order._id;
    await Order.findByIdAndUpdate(orderId, { status: 'READY', readyAt: new Date() });
    await dispatchOrder(orderId);
  });
  afterAll(teardownTestEnvironment);

  test('16. Unauthorized customer cannot access another customer tracking or ETA', async () => {
    const trackDenied = await request(app)
      .get(`/api/tracking/${orderId}`)
      .set('Authorization', `Bearer ${intruder.token}`);
    expect(trackDenied.status).toBe(403);
    expect(trackDenied.body.error).toBe('FORBIDDEN');

    const etaDenied = await request(app)
      .get(`/api/tracking/${orderId}/eta`)
      .set('Authorization', `Bearer ${intruder.token}`);
    expect(etaDenied.status).toBe(403);
  });

  test('17. ETA calculation service and API return accurate distance and arrival time', async () => {
    const directEta = calculateETA({
      orderId,
      riderLocation: { latitude: 13.0827, longitude: 80.2707 },
      deliveryLocation: { latitude: 13.065, longitude: 80.255 },
      includePickupLeg: false,
      prepTimeMinutes: 0,
      speedKmh: 20,
    });
    expect(directEta.distanceKm).toBeGreaterThan(2);
    expect(directEta.estimatedMinutes).toBeGreaterThan(0);
    expect(directEta.approximationMethod).toBe('HAVERSINE_STRAIGHT_LINE');

    const trackRes = await request(app)
      .get(`/api/tracking/${orderId}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(trackRes.status).toBe(200);
    expect(trackRes.body.data.riderLocation).toBeTruthy();
    expect(trackRes.body.data.eta).toBeTruthy();

    const etaRes = await request(app)
      .get(`/api/tracking/${orderId}/eta`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(etaRes.status).toBe(200);
    expect(etaRes.body.data.orderId).toBe(orderId);
    expect(etaRes.body.data.distanceKm).toBeGreaterThan(0);
    expect(etaRes.body.data.estimatedMinutes).toBeGreaterThan(0);
    expect(etaRes.body.data.estimatedArrivalTime).toBeTruthy();
  });

  test('Assigned rider can access tracking for their assigned order', async () => {
    const res = await request(app)
      .get(`/api/tracking/${orderId}`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(res.status).toBe(200);
    expect(res.body.data.assignedRiderId).toBe(rider.rider._id);
  });
});
