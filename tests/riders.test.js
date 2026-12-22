import request from 'supertest';
import { LocationHistory, Rider } from '../src/models/index.js';
import app from '../src/app.js';
import {
  clearTestDatabase,
  setupTestEnvironment,
  teardownTestEnvironment,
} from './setup.js';

describe('Riders GPS Ingestion & Availability API', () => {
  let rider;
  let customer;

  beforeAll(setupTestEnvironment);
  beforeEach(async () => {
    await clearTestDatabase();
    const riderRes = await request(app).post('/api/auth/register').send({
      firstName: 'Rider',
      lastName: 'GPS',
      email: 'ridergps@test.dev',
      phone: '+919200000001',
      password: 'Password@123',
      role: 'RIDER',
      vehicleType: 'SCOOTER',
      latitude: 13.08,
      longitude: 80.27,
      maxOrderCapacity: 3,
    });
    rider = riderRes.body.data;

    const custRes = await request(app).post('/api/auth/register').send({
      firstName: 'Cust',
      lastName: 'User',
      email: 'custgps@test.dev',
      phone: '+919200000002',
      password: 'Password@123',
      role: 'CUSTOMER',
    });
    customer = custRes.body.data;
  });
  afterAll(teardownTestEnvironment);

  test('14. Rider GPS updates persist GeoJSON point and throttle history writes', async () => {
    const first = await request(app)
      .post('/api/riders/location')
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ latitude: 13.085, longitude: 80.275 });

    expect(first.status).toBe(200);
    expect(first.body.data.latitude).toBe(13.085);
    expect(first.body.data.longitude).toBe(80.275);
    expect(first.body.data.historyPersisted).toBe(true);

    // Immediate second update within throttle window should skip history write
    const second = await request(app)
      .post('/api/riders/location')
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ latitude: 13.086, longitude: 80.276 });

    expect(second.status).toBe(200);
    expect(second.body.data.historyPersisted).toBe(false);

    const updatedRider = await Rider.findById(rider.rider._id);
    expect(updatedRider.currentLocation.coordinates).toEqual([80.276, 13.086]);

    const historyCount = await LocationHistory.countDocuments({ riderId: rider.rider._id });
    expect(historyCount).toBe(1);
  });

  test('15. Invalid GPS coordinates are rejected with 400 VALIDATION_ERROR', async () => {
    const badLat = await request(app)
      .post('/api/riders/location')
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ latitude: 95, longitude: 80.27 });
    expect(badLat.status).toBe(400);
    expect(badLat.body.error).toBe('VALIDATION_ERROR');

    const badLng = await request(app)
      .post('/api/riders/location')
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ latitude: 13.08, longitude: -190 });
    expect(badLng.status).toBe(400);
    expect(badLng.body.error).toBe('VALIDATION_ERROR');
  });

  test('Rider cannot update another rider location or be updated by customer', async () => {
    const spoof = await request(app)
      .post('/api/riders/location')
      .set('Authorization', `Bearer ${rider.token}`)
      .send({
        riderId: '507f1f77bcf86cd799439011',
        latitude: 13.09,
        longitude: 80.28,
      });
    expect(spoof.status).toBe(403);

    const custAttempt = await request(app)
      .post('/api/riders/location')
      .set('Authorization', `Bearer ${customer.token}`)
      .send({ latitude: 13.09, longitude: 80.28 });
    expect(custAttempt.status).toBe(403);
  });

  test('Rider can toggle availability between AVAILABLE and OFFLINE', async () => {
    const offRes = await request(app)
      .patch('/api/riders/availability')
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ availabilityStatus: 'OFFLINE' });
    expect(offRes.status).toBe(200);
    expect(offRes.body.data.rider.availabilityStatus).toBe('OFFLINE');

    const onRes = await request(app)
      .patch('/api/riders/availability')
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ availabilityStatus: 'AVAILABLE' });
    expect(onRes.status).toBe(200);
    expect(onRes.body.data.rider.availabilityStatus).toBe('AVAILABLE');
  });
});
