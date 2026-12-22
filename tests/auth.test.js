import request from 'supertest';
import app from '../src/app.js';
import { User } from '../src/models/index.js';
import {
  clearTestDatabase,
  setupTestEnvironment,
  teardownTestEnvironment,
} from './setup.js';

describe('Authentication API', () => {
  beforeAll(setupTestEnvironment);
  beforeEach(clearTestDatabase);
  afterAll(teardownTestEnvironment);

  test('1. Customer registration creates hashed password and returns JWT', async () => {
    const res = await request(app).post('/api/auth/register').send({
      firstName: 'Arun',
      lastName: 'Kumar',
      email: 'arun@test.dev',
      phone: '+919876543210',
      password: 'Password@123',
      role: 'CUSTOMER',
    });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.token).toBeTruthy();
    expect(res.body.data.user.email).toBe('arun@test.dev');
    expect(res.body.data.user.role).toBe('CUSTOMER');
    expect(res.body.data.user.password).toBeUndefined();

    // Ensure password is stored hashed in MongoDB
    const storedUser = await User.findOne({ email: 'arun@test.dev' }).select('+password');
    expect(storedUser.password).not.toBe('Password@123');
    expect(storedUser.password.startsWith('$2')).toBe(true);
  });

  test('2. Customer login succeeds with valid credentials and fails with wrong password', async () => {
    await request(app).post('/api/auth/register').send({
      firstName: 'Priya',
      lastName: 'Sharma',
      email: 'priya@test.dev',
      phone: '+919876543211',
      password: 'Password@123',
      role: 'CUSTOMER',
    });

    const okRes = await request(app).post('/api/auth/login').send({
      email: 'priya@test.dev',
      password: 'Password@123',
    });
    expect(okRes.status).toBe(200);
    expect(okRes.body.success).toBe(true);
    expect(okRes.body.data.token).toBeTruthy();

    const badRes = await request(app).post('/api/auth/login').send({
      email: 'priya@test.dev',
      password: 'WrongPassword',
    });
    expect(badRes.status).toBe(401);
    expect(badRes.body.success).toBe(false);
    expect(badRes.body.error).toBe('UNAUTHORIZED');
  });

  test('3. Rider registration creates both User and Rider profile with GeoJSON location', async () => {
    const res = await request(app).post('/api/auth/register').send({
      firstName: 'Karthik',
      lastName: 'Raj',
      email: 'karthik@test.dev',
      phone: '+919876543212',
      password: 'Password@123',
      role: 'RIDER',
      vehicleType: 'BIKE',
      latitude: 13.0827,
      longitude: 80.2707,
      maxOrderCapacity: 2,
    });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.user.role).toBe('RIDER');
    expect(res.body.data.rider).toBeTruthy();
    expect(res.body.data.rider.vehicleType).toBe('BIKE');
    expect(res.body.data.rider.maxOrderCapacity).toBe(2);
    expect(res.body.data.rider.currentOrderCount).toBe(0);
    expect(res.body.data.rider.availabilityStatus).toBe('AVAILABLE');
    expect(res.body.data.rider.currentLocation.coordinates).toEqual([80.2707, 13.0827]);
  });

  test('Profile retrieval and update work with valid JWT and reject unauthenticated requests', async () => {
    const reg = await request(app).post('/api/auth/register').send({
      firstName: 'Ravi',
      lastName: 'Patel',
      email: 'ravi@test.dev',
      phone: '+919876543213',
      password: 'Password@123',
    });
    const token = reg.body.data.token;

    const unauth = await request(app).get('/api/auth/profile');
    expect(unauth.status).toBe(401);

    const profile = await request(app)
      .get('/api/auth/profile')
      .set('Authorization', `Bearer ${token}`);
    expect(profile.status).toBe(200);
    expect(profile.body.data.user.email).toBe('ravi@test.dev');

    const update = await request(app)
      .patch('/api/auth/profile')
      .set('Authorization', `Bearer ${token}`)
      .send({ firstName: 'Ravindra' });
    expect(update.status).toBe(200);
    expect(update.body.data.user.firstName).toBe('Ravindra');
  });

  test('Duplicate email registration returns 409 DUPLICATE_RESOURCE', async () => {
    const payload = {
      firstName: 'Dup',
      lastName: 'User',
      email: 'dup@test.dev',
      phone: '+919876543214',
      password: 'Password@123',
    };
    await request(app).post('/api/auth/register').send(payload);
    const second = await request(app)
      .post('/api/auth/register')
      .send({ ...payload, phone: '+919876543215' });

    expect(second.status).toBe(409);
    expect(second.body.error).toBe('DUPLICATE_RESOURCE');
  });
});
