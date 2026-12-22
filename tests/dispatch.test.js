import mongoose from 'mongoose';
import { Order, OrderAssignment, Rider, User } from '../src/models/index.js';
import { dispatchOrder } from '../src/services/dispatchService.js';
import { enqueueOrderDispatch, getDispatchQueue } from '../src/queues/dispatchQueue.js';
import {
  closeDispatchWorker,
  createDispatchWorker,
} from '../src/queues/dispatchWorker.js';
import { toGeoJSONPoint } from '../src/utils/distanceCalculator.js';
import {
  clearTestDatabase,
  setupTestEnvironment,
  teardownTestEnvironment,
} from './setup.js';

let seq = 0;

const seedRider = async ({
  lat,
  lng,
  availabilityStatus = 'AVAILABLE',
  maxOrderCapacity = 3,
  currentOrderCount = 0,
  lastLocationUpdate = new Date(),
  vehicleType = 'BIKE',
}) => {
  seq += 1;
  const user = await User.create({
    firstName: 'Rider',
    lastName: `${seq}`,
    email: `dispatch_rider_${seq}_${Date.now()}@test.dev`,
    phone: `+9194${String(seq).padStart(8, '0')}`,
    password: 'hashed_password_placeholder',
    role: 'RIDER',
  });

  return Rider.create({
    userId: user._id,
    vehicleType,
    currentLocation: toGeoJSONPoint(lat, lng),
    latitude: lat,
    longitude: lng,
    availabilityStatus,
    maxOrderCapacity,
    currentOrderCount,
    lastLocationUpdate,
  });
};

const seedOrder = async ({ restaurantLat = 13.0827, restaurantLng = 80.2707 } = {}) => {
  seq += 1;
  const customer = await User.create({
    firstName: 'Cust',
    lastName: `${seq}`,
    email: `dispatch_cust_${seq}_${Date.now()}@test.dev`,
    phone: `+9195${String(seq).padStart(8, '0')}`,
    password: 'hashed_password_placeholder',
    role: 'CUSTOMER',
  });

  return Order.create({
    customerId: customer._id,
    restaurantId: new mongoose.Types.ObjectId(),
    items: [{ itemName: 'Idli', quantity: 2, price: 80 }],
    totalAmount: 160,
    restaurantLocation: toGeoJSONPoint(restaurantLat, restaurantLng),
    deliveryLocation: toGeoJSONPoint(restaurantLat - 0.02, restaurantLng - 0.02),
    status: 'READY',
    readyAt: new Date(),
  });
};

describe('Intelligent Dispatch Engine, Concurrency & BullMQ Worker', () => {
  beforeAll(setupTestEnvironment);
  beforeEach(async () => {
    await clearTestDatabase();
  });
  afterEach(async () => {
    await closeDispatchWorker();
  });
  afterAll(teardownTestEnvironment);

  test('8. Selects nearest available rider accurately using geoNear + Haversine', async () => {
    const farRider = await seedRider({ lat: 13.1200, lng: 80.3000 }); // ~5.2 km away
    const nearRider = await seedRider({ lat: 13.0850, lng: 80.2720 }); // ~0.3 km away
    const midRider = await seedRider({ lat: 13.0950, lng: 80.2800 }); // ~1.7 km away

    const order = await seedOrder({ restaurantLat: 13.0827, restaurantLng: 80.2707 });
    const result = await dispatchOrder(order._id.toString());

    expect(result.assigned).toBe(true);
    expect(result.riderId).toBe(nearRider._id.toString());
    expect(result.riderId).not.toBe(farRider._id.toString());
    expect(result.riderId).not.toBe(midRider._id.toString());
    expect(result.distanceKm).toBeLessThan(1);
  });

  test('9. Excludes BUSY, OFFLINE, and stale-GPS riders', async () => {
    // Very close but ineligible
    await seedRider({ lat: 13.0828, lng: 80.2708, availabilityStatus: 'BUSY' });
    await seedRider({ lat: 13.0828, lng: 80.2708, availabilityStatus: 'OFFLINE' });
    await seedRider({
      lat: 13.0828,
      lng: 80.2708,
      availabilityStatus: 'AVAILABLE',
      lastLocationUpdate: new Date(Date.now() - 5 * 60 * 1000), // 5 min stale
    });

    // Slightly further but eligible
    const eligibleRider = await seedRider({ lat: 13.0900, lng: 80.2750 });

    const order = await seedOrder({ restaurantLat: 13.0827, restaurantLng: 80.2707 });
    const result = await dispatchOrder(order._id.toString());

    expect(result.assigned).toBe(true);
    expect(result.riderId).toBe(eligibleRider._id.toString());
  });

  test('10. Excludes riders who have reached maxOrderCapacity', async () => {
    await seedRider({
      lat: 13.0828,
      lng: 80.2708,
      availabilityStatus: 'AVAILABLE',
      maxOrderCapacity: 2,
      currentOrderCount: 2, // full capacity
    });

    const openRider = await seedRider({
      lat: 13.0920,
      lng: 80.2800,
      availabilityStatus: 'AVAILABLE',
      maxOrderCapacity: 2,
      currentOrderCount: 1,
    });

    const order = await seedOrder({ restaurantLat: 13.0827, restaurantLng: 80.2707 });
    const result = await dispatchOrder(order._id.toString());

    expect(result.assigned).toBe(true);
    expect(result.riderId).toBe(openRider._id.toString());

    const updatedRider = await Rider.findById(openRider._id);
    expect(updatedRider.currentOrderCount).toBe(2);
    expect(updatedRider.availabilityStatus).toBe('BUSY');
  });

  test('11. Concurrent dispatch calls for the SAME order assign strictly ONE rider', async () => {
    await seedRider({ lat: 13.0830, lng: 80.2710 });
    await seedRider({ lat: 13.0840, lng: 80.2720 });
    await seedRider({ lat: 13.0850, lng: 80.2730 });

    const order = await seedOrder({ restaurantLat: 13.0827, restaurantLng: 80.2707 });

    const results = await Promise.all([
      dispatchOrder(order._id.toString()),
      dispatchOrder(order._id.toString()),
      dispatchOrder(order._id.toString()),
      dispatchOrder(order._id.toString()),
      dispatchOrder(order._id.toString()),
    ]);

    const assignedCount = results.filter((r) => r.assigned).length;
    expect(assignedCount).toBe(1);

    const activeAssignments = await OrderAssignment.countDocuments({
      orderId: order._id,
      status: { $in: ['PENDING', 'ACCEPTED'] },
    });
    expect(activeAssignments).toBe(1);
  });

  test('12 & 13. Concurrent dispatch of 10 orders across riders never overflows rider capacity', async () => {
    // 2 riders with capacity 2 each -> total system capacity = 4
    const rider1 = await seedRider({
      lat: 13.0830,
      lng: 80.2710,
      maxOrderCapacity: 2,
      currentOrderCount: 0,
    });
    const rider2 = await seedRider({
      lat: 13.0840,
      lng: 80.2720,
      maxOrderCapacity: 2,
      currentOrderCount: 0,
    });

    const orders = await Promise.all(
      Array.from({ length: 10 }, () => seedOrder({ restaurantLat: 13.0827, restaurantLng: 80.2707 }))
    );

    const settled = await Promise.allSettled(
      orders.map((o) => dispatchOrder(o._id.toString()))
    );

    const fulfilledAssigned = settled.filter(
      (s) => s.status === 'fulfilled' && s.value.assigned
    ).length;
    const failedNoRider = settled.filter(
      (s) => s.status === 'rejected' && s.reason?.errorCode === 'RIDER_UNAVAILABLE'
    ).length;

    expect(fulfilledAssigned).toBe(4);
    expect(failedNoRider).toBe(6);

    const [r1, r2] = await Promise.all([
      Rider.findById(rider1._id),
      Rider.findById(rider2._id),
    ]);
    expect(r1.currentOrderCount).toBe(2);
    expect(r1.availabilityStatus).toBe('BUSY');
    expect(r2.currentOrderCount).toBe(2);
    expect(r2.availabilityStatus).toBe('BUSY');

    const totalAssignments = await OrderAssignment.countDocuments();
    expect(totalAssignments).toBe(4);
  });

  test('20. BullMQ worker processes async jobs, retries when no rider exists, and succeeds when rider arrives', async () => {
    const order = await seedOrder({ restaurantLat: 13.0827, restaurantLng: 80.2707 });

    // Start worker with concurrency 5
    let attemptsSeen = 0;
    const worker = createDispatchWorker({ concurrency: 5 });

    const jobFailedPromise = new Promise((resolve) => {
      worker.on('failed', (job) => {
        attemptsSeen += 1;
        if (job.data.orderId === order._id.toString() && attemptsSeen === 1) {
          resolve(job);
        }
      });
    });

    const jobCompletedPromise = new Promise((resolve) => {
      worker.on('completed', (job, result) => {
        if (job.data.orderId === order._id.toString() && result.assigned) {
          resolve(result);
        }
      });
    });

    await enqueueOrderDispatch(order._id.toString(), { reason: 'test_retry' });

    // Wait for first failed attempt (no rider available yet)
    await jobFailedPromise;

    const midOrder = await Order.findById(order._id);
    expect(midOrder.status).toBe('READY');
    expect(midOrder.assignedRiderId).toBeNull();

    // Now a rider comes online nearby before BullMQ retries
    const newRider = await seedRider({ lat: 13.0835, lng: 80.2715 });

    const completedResult = await jobCompletedPromise;
    expect(completedResult.assigned).toBe(true);
    expect(completedResult.riderId).toBe(newRider._id.toString());

    const finalOrder = await Order.findById(order._id);
    expect(finalOrder.status).toBe('ASSIGNED');
    expect(finalOrder.assignedRiderId.toString()).toBe(newRider._id.toString());

    const queue = getDispatchQueue();
    const counts = await queue.getJobCounts('completed');
    expect(counts.completed).toBeGreaterThanOrEqual(1);
  });
});
