import request from 'supertest';
import mongoose from 'mongoose';
import app from '../src/app.js';
import { Order, OrderAssignment, Rider } from '../src/models/index.js';
import { getDispatchQueue } from '../src/queues/dispatchQueue.js';
import { dispatchOrder } from '../src/services/dispatchService.js';
import {
  clearTestDatabase,
  setupTestEnvironment,
  teardownTestEnvironment,
} from './setup.js';

const createAccount = async (payload) => {
  const res = await request(app).post('/api/auth/register').send(payload);
  return res.body.data;
};

describe('Orders API & Lifecycle', () => {
  let customer;
  let otherCustomer;
  let admin;
  let rider;

  beforeAll(setupTestEnvironment);
  beforeEach(async () => {
    await clearTestDatabase();
    customer = await createAccount({
      firstName: 'Cust',
      lastName: 'One',
      email: 'cust1@test.dev',
      phone: '+919100000001',
      password: 'Password@123',
      role: 'CUSTOMER',
    });
    otherCustomer = await createAccount({
      firstName: 'Cust',
      lastName: 'Two',
      email: 'cust2@test.dev',
      phone: '+919100000002',
      password: 'Password@123',
      role: 'CUSTOMER',
    });
    admin = await createAccount({
      firstName: 'Admin',
      lastName: 'User',
      email: 'admin@test.dev',
      phone: '+919100000003',
      password: 'Password@123',
      role: 'ADMIN',
    });
    rider = await createAccount({
      firstName: 'Rider',
      lastName: 'One',
      email: 'rider1@test.dev',
      phone: '+919100000004',
      password: 'Password@123',
      role: 'RIDER',
      vehicleType: 'BIKE',
      latitude: 13.0827,
      longitude: 80.2707,
      maxOrderCapacity: 1,
    });
  });
  afterAll(teardownTestEnvironment);

  const sampleOrderPayload = () => ({
    restaurantId: new mongoose.Types.ObjectId().toString(),
    items: [
      { itemName: 'Biryani', quantity: 2, price: 250 },
      { itemName: 'Raita', quantity: 1, price: 50 },
    ],
    restaurantLocation: { latitude: 13.082, longitude: 80.271 },
    deliveryLocation: { latitude: 13.065, longitude: 80.255 },
    deliveryAddress: '10 Mount Road, Chennai',
  });

  test('4. Order creation stores items and sets initial status to CREATED', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .send(sampleOrderPayload());

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.order.status).toBe('CREATED');
    expect(res.body.data.order.totalAmount).toBe(550);
    expect(res.body.data.order.customerId).toBe(customer.user._id);
  });

  test('5. Order retrieval supports pagination, filtering, and ownership enforcement', async () => {
    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .send(sampleOrderPayload());
    const orderId = created.body.data.order._id;

    const listCust = await request(app)
      .get('/api/orders?page=1&limit=10&status=CREATED')
      .set('Authorization', `Bearer ${customer.token}`);
    expect(listCust.status).toBe(200);
    expect(listCust.body.data.orders).toHaveLength(1);
    expect(listCust.body.data.pagination.total).toBe(1);

    const listOther = await request(app)
      .get('/api/orders')
      .set('Authorization', `Bearer ${otherCustomer.token}`);
    expect(listOther.status).toBe(200);
    expect(listOther.body.data.orders).toHaveLength(0);

    const denied = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${otherCustomer.token}`);
    expect(denied.status).toBe(403);

    const detailAdmin = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${admin.token}`);
    expect(detailAdmin.status).toBe(200);
    expect(detailAdmin.body.data.order._id).toBe(orderId);
  });

  test('6 & 7. Marking order READY immediately enqueues deterministic BullMQ dispatch job', async () => {
    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .send(sampleOrderPayload());
    const orderId = created.body.data.order._id;

    const readyRes = await request(app)
      .patch(`/api/orders/${orderId}/ready`)
      .set('Authorization', `Bearer ${admin.token}`);

    expect(readyRes.status).toBe(200);
    expect(readyRes.body.data.order.status).toBe('READY');
    expect(readyRes.body.data.dispatchJob.jobId).toBe(`dispatch-order-${orderId}`);

    const queue = getDispatchQueue();
    const job = await queue.getJob(`dispatch-order-${orderId}`);
    expect(job).toBeTruthy();
    expect(job.data.orderId).toBe(orderId);

    // Calling READY again must be idempotent and not duplicate jobs
    const readyAgain = await request(app)
      .patch(`/api/orders/${orderId}/ready`)
      .set('Authorization', `Bearer ${admin.token}`);
    expect(readyAgain.status).toBe(200);
    expect(readyAgain.body.data.dispatchJob.deduplicated).toBe(true);
  });

  test('18 & 19. Delivery completion releases rider capacity and sets availability back to AVAILABLE', async () => {
    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .send(sampleOrderPayload());
    const orderId = created.body.data.order._id;

    await Order.findByIdAndUpdate(orderId, { status: 'READY', readyAt: new Date() });
    const dispatchResult = await dispatchOrder(orderId);
    expect(dispatchResult.assigned).toBe(true);

    let riderDoc = await Rider.findById(rider.rider._id);
    expect(riderDoc.currentOrderCount).toBe(1);
    expect(riderDoc.availabilityStatus).toBe('BUSY');

    const pickupRes = await request(app)
      .patch(`/api/orders/${orderId}/pickup`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(pickupRes.status).toBe(200);
    expect(pickupRes.body.data.order.status).toBe('PICKED_UP');

    const deliverRes = await request(app)
      .patch(`/api/orders/${orderId}/deliver`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(deliverRes.status).toBe(200);
    expect(deliverRes.body.data.order.status).toBe('DELIVERED');
    expect(deliverRes.body.data.rider.currentOrderCount).toBe(0);
    expect(deliverRes.body.data.rider.availabilityStatus).toBe('AVAILABLE');

    const assignment = await OrderAssignment.findOne({ orderId });
    expect(assignment.status).toBe('COMPLETED');
  });

  test('Cancelling an assigned order safely cancels assignment and releases rider capacity', async () => {
    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .send(sampleOrderPayload());
    const orderId = created.body.data.order._id;

    await Order.findByIdAndUpdate(orderId, { status: 'READY', readyAt: new Date() });
    await dispatchOrder(orderId);

    const cancelRes = await request(app)
      .patch(`/api/orders/${orderId}/cancel`)
      .set('Authorization', `Bearer ${customer.token}`)
      .send({ reason: 'Changed my mind' });

    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.data.order.status).toBe('CANCELLED');
    expect(cancelRes.body.data.releasedRider.currentOrderCount).toBe(0);
    expect(cancelRes.body.data.releasedRider.availabilityStatus).toBe('AVAILABLE');

    const assignment = await OrderAssignment.findOne({ orderId });
    expect(assignment.status).toBe('CANCELLED');
  });
});
