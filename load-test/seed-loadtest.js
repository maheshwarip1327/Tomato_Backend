/**
 * Load-test data seeder (isolated local test DB ONLY).
 *
 * Safety guards:
 *  - Refuses to run unless LOAD_TEST_MONGODB_URI points at 127.0.0.1/localhost.
 *  - Writes to a dedicated database name (default: tomato_live_loadtest) and drops
 *    only that database before seeding. It NEVER touches production or the
 *    application's main database.
 *  - Tokens printed here are short-lived test-only JWTs signed with the local
 *    JWT_SECRET from the environment (never a hardcoded production secret).
 *
 * Usage:
 *   LOAD_TEST_MONGODB_URI=mongodb://localhost:27017/tomato_live_loadtest?replicaSet=rs0&directConnection=true \
 *   LOAD_RIDER_COUNT=200 LOAD_CUSTOMER_COUNT=40 LOAD_RIDER_CAPACITY=4 \
 *   node load-test/seed-loadtest.js
 */
import 'dotenv/config';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { Order, OrderAssignment, Rider, User, LocationHistory } from '../src/models/index.js';
import { toGeoJSONPoint } from '../src/utils/distanceCalculator.js';
import { connectMongoDB, disconnectMongoDB } from '../src/config/database.js';

const LOAD_TEST_URI =
  process.env.LOAD_TEST_MONGODB_URI ||
  'mongodb://localhost:27017/tomato_live_loadtest?replicaSet=rs0&directConnection=true';

if (!/^mongodb(\+srv)?:\/\/(127\.0\.0\.1|localhost)/i.test(LOAD_TEST_URI)) {
  console.error(
    'LOAD TEST SAFETY: LOAD_TEST_MONGODB_URI must point to a local 127.0.0.1/localhost database.'
  );
  process.exit(1);
}

const RIDER_COUNT = Number(process.env.LOAD_RIDER_COUNT) || 200;
const CUSTOMER_COUNT = Number(process.env.LOAD_CUSTOMER_COUNT) || 40;
const RIDER_CAPACITY = Number(process.env.LOAD_RIDER_CAPACITY) || 4;
const PASSWORD = process.env.LOAD_TEST_PASSWORD || 'LoadTest@123';
const JWT_SECRET = process.env.JWT_SECRET;
const JWT_EXPIRES_IN = process.env.LOAD_TEST_JWT_EXPIRES_IN || '2h';

if (!JWT_SECRET) {
  console.error('LOAD TEST SAFETY: JWT_SECRET must be set in the environment (no hardcoded secret).');
  process.exit(1);
}

// Chennai city centre — matches the seeded dispatch coordinates in tests/README.
const CITY_CENTER = { lat: 13.0827, lng: 80.2707 };
const SPREAD_DEG = 0.09; // ~10 km square around the city centre

const jitter = (value, spread) => value + (Math.random() - 0.5) * spread;

const signToken = (user) =>
  jwt.sign({ userId: user._id.toString(), role: user.role, email: user.email }, JWT_SECRET, {
    expiresIn: JWT_EXPIRES_IN,
  });

const main = async () => {
  process.env.NODE_ENV = process.env.NODE_ENV || 'test';
  await connectMongoDB(LOAD_TEST_URI);

  const dbName = mongoose.connection.name;
  if (!/loadtest/i.test(dbName)) {
    console.error(`LOAD TEST SAFETY: refusing to seed database "${dbName}" (expects *loadtest*).`);
    process.exit(1);
  }

  // Clean only this isolated load-test database.
  await mongoose.connection.dropDatabase();
  await Promise.all([
    User.init(),
    Rider.init(),
    Order.init(),
    OrderAssignment.init(),
    LocationHistory.init(),
  ]);

  const passwordHash = await bcrypt.hash(PASSWORD, 4); // low cost: test-only accounts
  const stamp = Date.now();

  const adminEmail = `lt_admin_${stamp}@loadtest.local`;
  const admin = await User.create({
    firstName: 'Load',
    lastName: 'Admin',
    email: adminEmail,
    phone: `+9170${String(stamp).slice(-8)}`,
    password: passwordHash,
    role: 'ADMIN',
  });

  const customerUsers = [];
  for (let i = 0; i < CUSTOMER_COUNT; i += 1) {
    customerUsers.push({
      firstName: 'Cust',
      lastName: `${i}`,
      email: `lt_cust_${i}_${stamp}@loadtest.local`,
      phone: `+9171${String(i).padStart(2, '0')}${String(stamp).slice(-6)}`,
      password: passwordHash,
      role: 'CUSTOMER',
    });
  }
  const customers = await User.insertMany(customerUsers);

  const riderUsers = [];
  for (let i = 0; i < RIDER_COUNT; i += 1) {
    riderUsers.push({
      firstName: 'Rider',
      lastName: `${i}`,
      email: `lt_rider_${i}_${stamp}@loadtest.local`,
      phone: `+9172${String(i).padStart(2, '0')}${String(stamp).slice(-6)}`,
      password: passwordHash,
      role: 'RIDER',
    });
  }
  const insertedRiders = await User.insertMany(riderUsers);

  const riderDocs = insertedRiders.map((u, idx) => {
    // Spread riders across the city so geoNear has a realistic candidate distribution.
    const lat = jitter(CITY_CENTER.lat, SPREAD_DEG);
    const lng = jitter(CITY_CENTER.lng, SPREAD_DEG);
    return {
      userId: u._id,
      vehicleType: idx % 2 === 0 ? 'BIKE' : 'SCOOTER',
      currentLocation: toGeoJSONPoint(lat, lng),
      latitude: lat,
      longitude: lng,
      lastLocationUpdate: new Date(),
      availabilityStatus: 'AVAILABLE',
      maxOrderCapacity: RIDER_CAPACITY,
      currentOrderCount: 0,
    };
  });
  const riders = await Rider.insertMany(riderDocs);

  const customerTokens = customers.map(signToken);
  const riderTokens = insertedRiders.map(signToken);
  const adminToken = signToken(admin);

  const payload = {
    dbName,
    adminEmail,
    password: PASSWORD,
    adminToken,
    customerTokens,
    riderTokens,
    riderIds: riders.map((r) => r._id.toString()),
    riderCount: riders.length,
    customerCount: customers.length,
    riderCapacity: RIDER_CAPACITY,
    totalSystemCapacity: riders.length * RIDER_CAPACITY,
    cityCenter: CITY_CENTER,
    spreadDeg: SPREAD_DEG,
  };

  // Machine-readable output for the runner script.
  console.log('LOAD_TEST_SEED=' + JSON.stringify(payload));

  await disconnectMongoDB();
};

main().catch(async (err) => {
  console.error('Load-test seed failed:', err.message);
  await disconnectMongoDB().catch(() => { });
  process.exit(1);
});
