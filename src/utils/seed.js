import 'dotenv/config';
import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import { connectMongoDB, disconnectMongoDB } from '../config/database.js';
import { User, Rider, Order } from '../models/index.js';
import { ORDER_STATUS, RIDER_AVAILABILITY, ROLES, VEHICLE_TYPES } from './constants.js';
import { toGeoJSONPoint } from './distanceCalculator.js';

const DEFAULT_PASSWORD = process.env.SEED_DEFAULT_PASSWORD || 'Tomato@123';

const SEED_USERS = [
  {
    firstName: 'Admin',
    lastName: 'Tomato',
    email: 'admin@tomatolive.dev',
    phone: '+911000000001',
    role: ROLES.ADMIN,
  },
  {
    firstName: 'Arun',
    lastName: 'Kumar',
    email: 'arun@tomatolive.dev',
    phone: '+911000000002',
    role: ROLES.CUSTOMER,
  },
  {
    firstName: 'Priya',
    lastName: 'Sharma',
    email: 'priya@tomatolive.dev',
    phone: '+911000000003',
    role: ROLES.CUSTOMER,
  },
  {
    firstName: 'Ravi',
    lastName: 'Patel',
    email: 'ravi@tomatolive.dev',
    phone: '+911000000004',
    role: ROLES.CUSTOMER,
  },
  {
    firstName: 'Karthik',
    lastName: 'Raj',
    email: 'karthik@tomatolive.dev',
    phone: '+911000000005',
    role: ROLES.RIDER,
  },
  {
    firstName: 'Suresh',
    lastName: 'Babu',
    email: 'suresh@tomatolive.dev',
    phone: '+911000000006',
    role: ROLES.RIDER,
  },
  {
    firstName: 'Deepa',
    lastName: 'Nair',
    email: 'deepa@tomatolive.dev',
    phone: '+911000000007',
    role: ROLES.RIDER,
  },
  {
    firstName: 'Vijay',
    lastName: 'Mohan',
    email: 'vijay@tomatolive.dev',
    phone: '+911000000008',
    role: ROLES.RIDER,
  },
  {
    firstName: 'Anitha',
    lastName: 'Selvam',
    email: 'anitha@tomatolive.dev',
    phone: '+911000000009',
    role: ROLES.RIDER,
  },
];

// Chennai, India GPS coordinates (latitude, longitude)
const RIDER_PROFILES = [
  {
    vehicleType: VEHICLE_TYPES.BIKE,
    availabilityStatus: RIDER_AVAILABILITY.AVAILABLE,
    latitude: 13.0827,
    longitude: 80.2707,
    maxOrderCapacity: 3,
  },
  {
    vehicleType: VEHICLE_TYPES.SCOOTER,
    availabilityStatus: RIDER_AVAILABILITY.AVAILABLE,
    latitude: 13.0600,
    longitude: 80.2500,
    maxOrderCapacity: 2,
  },
  {
    vehicleType: VEHICLE_TYPES.BICYCLE,
    availabilityStatus: RIDER_AVAILABILITY.OFFLINE,
    latitude: 13.1000,
    longitude: 80.2800,
    maxOrderCapacity: 1,
  },
  {
    vehicleType: VEHICLE_TYPES.BIKE,
    availabilityStatus: RIDER_AVAILABILITY.BUSY,
    latitude: 13.0700,
    longitude: 80.2600,
    maxOrderCapacity: 2,
    currentOrderCount: 2,
  },
  {
    vehicleType: VEHICLE_TYPES.SCOOTER,
    availabilityStatus: RIDER_AVAILABILITY.AVAILABLE,
    latitude: 13.0900,
    longitude: 80.2900,
    maxOrderCapacity: 3,
  },
];

const seed = async () => {
  await connectMongoDB();
  console.log('Connected to MongoDB for seeding');

  const passwordHash = await bcrypt.hash(DEFAULT_PASSWORD, 10);

  const upsertedUsers = [];
  for (const userData of SEED_USERS) {
    const user = await User.findOneAndUpdate(
      { email: userData.email },
      {
        $set: { password: passwordHash },
        $setOnInsert: {
          firstName: userData.firstName,
          lastName: userData.lastName,
          email: userData.email,
          phone: userData.phone,
          role: userData.role,
        },
      },
      { upsert: true, returnDocument: 'after', runValidators: true }
    );
    upsertedUsers.push(user);
    console.log(`User ready: ${user.email} [${user.role}]`);
  }

  const riderUsers = upsertedUsers.filter((u) => u.role === ROLES.RIDER);
  for (let i = 0; i < riderUsers.length; i++) {
    const profile = RIDER_PROFILES[i];
    const rider = await Rider.findOneAndUpdate(
      { userId: riderUsers[i]._id },
      {
        $set: {
          lastLocationUpdate: new Date(),
        },
        $setOnInsert: {
          userId: riderUsers[i]._id,
          vehicleType: profile.vehicleType,
          availabilityStatus: profile.availabilityStatus,
          currentLocation: toGeoJSONPoint(profile.latitude, profile.longitude),
          latitude: profile.latitude,
          longitude: profile.longitude,
          maxOrderCapacity: profile.maxOrderCapacity,
          currentOrderCount: profile.currentOrderCount || 0,
        },
      },
      { upsert: true, returnDocument: 'after', runValidators: true }
    );
    console.log(
      `Rider ready: ${riderUsers[i].email} | ${rider.vehicleType} | ${rider.availabilityStatus} | cap ${rider.currentOrderCount}/${rider.maxOrderCapacity}`
    );
  }

  // Create one sample CREATED order if none exist yet
  const orderCount = await Order.countDocuments();
  if (orderCount === 0) {
    const customer = upsertedUsers.find((u) => u.role === ROLES.CUSTOMER);
    const sampleOrder = await Order.create({
      customerId: customer._id,
      restaurantId: new mongoose.Types.ObjectId(),
      items: [
        { itemName: 'Masala Dosa', quantity: 2, price: 120 },
        { itemName: 'Filter Coffee', quantity: 2, price: 60 },
      ],
      totalAmount: 360,
      restaurantLocation: toGeoJSONPoint(13.0815, 80.2715),
      deliveryLocation: toGeoJSONPoint(13.0650, 80.2550),
      deliveryAddress: '12 Anna Salai, Chennai, TN',
      status: ORDER_STATUS.CREATED,
    });
    console.log(`Sample order created: ${sampleOrder._id}`);
  }

  console.log(`\nSeed complete. Default login password for seeded users: ${DEFAULT_PASSWORD}`);
  await disconnectMongoDB();
};

seed().catch(async (err) => {
  console.error('Seed failed:', err.message);
  await disconnectMongoDB().catch(() => {});
  process.exit(1);
});
