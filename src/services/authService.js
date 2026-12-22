import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import User from '../models/User.js';
import Rider from '../models/Rider.js';
import { AppError } from '../utils/errors.js';
import { ERROR_CODES, RIDER_AVAILABILITY, ROLES } from '../utils/constants.js';
import { toGeoJSONPoint } from '../utils/distanceCalculator.js';

const BCRYPT_SALT_ROUNDS = 10;

const signAccessToken = (user) => {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new AppError('JWT_SECRET is not configured', 500, ERROR_CODES.INTERNAL_ERROR);
  }

  return jwt.sign(
    {
      userId: user._id.toString(),
      email: user.email,
      role: user.role,
    },
    secret,
    { expiresIn: process.env.JWT_EXPIRES_IN || '1d' }
  );
};

export const registerUser = async (payload) => {
  const {
    firstName,
    lastName,
    email,
    phone,
    password,
    role = ROLES.CUSTOMER,
    vehicleType,
    latitude,
    longitude,
    maxOrderCapacity = 3,
  } = payload;

  const existing = await User.findOne({
    $or: [{ email: email.toLowerCase() }, { phone }],
  }).lean();

  if (existing) {
    const conflictField = existing.email === email.toLowerCase() ? 'email' : 'phone';
    throw new AppError(
      `An account with this ${conflictField} already exists`,
      409,
      ERROR_CODES.DUPLICATE_RESOURCE
    );
  }

  const hashedPassword = await bcrypt.hash(password, BCRYPT_SALT_ROUNDS);

  const session = await mongoose.startSession();
  let createdUser;
  let createdRider = null;

  try {
    await session.withTransaction(async () => {
      const [user] = await User.create(
        [
          {
            firstName,
            lastName,
            email: email.toLowerCase(),
            phone,
            password: hashedPassword,
            role,
          },
        ],
        { session }
      );
      createdUser = user;

      if (role === ROLES.RIDER) {
        const [rider] = await Rider.create(
          [
            {
              userId: user._id,
              vehicleType,
              currentLocation: toGeoJSONPoint(latitude, longitude),
              latitude,
              longitude,
              lastLocationUpdate: new Date(),
              availabilityStatus: RIDER_AVAILABILITY.AVAILABLE,
              maxOrderCapacity,
              currentOrderCount: 0,
            },
          ],
          { session }
        );
        createdRider = rider;
      }
    });
  } finally {
    await session.endSession();
  }

  const token = signAccessToken(createdUser);

  return {
    token,
    user: createdUser.toJSON(),
    rider: createdRider ? createdRider.toJSON() : null,
  };
};

export const loginUser = async ({ email, password }) => {
  const user = await User.findOne({ email: email.toLowerCase() }).select('+password');
  if (!user) {
    throw new AppError('Invalid email or password', 401, ERROR_CODES.UNAUTHORIZED);
  }

  const isPasswordValid = await bcrypt.compare(password, user.password);
  if (!isPasswordValid) {
    throw new AppError('Invalid email or password', 401, ERROR_CODES.UNAUTHORIZED);
  }

  let rider = null;
  if (user.role === ROLES.RIDER) {
    rider = await Rider.findOne({ userId: user._id });
  }

  const token = signAccessToken(user);

  return {
    token,
    user: user.toJSON(),
    rider: rider ? rider.toJSON() : null,
  };
};

export const getUserProfile = async (userId) => {
  const user = await User.findById(userId);
  if (!user) {
    throw new AppError('User not found', 404, ERROR_CODES.NOT_FOUND);
  }

  let rider = null;
  if (user.role === ROLES.RIDER) {
    rider = await Rider.findOne({ userId: user._id });
  }

  return {
    user: user.toJSON(),
    rider: rider ? rider.toJSON() : null,
  };
};

export const updateUserProfile = async (userId, updates) => {
  const allowedFields = {};
  if (updates.firstName !== undefined) allowedFields.firstName = updates.firstName;
  if (updates.lastName !== undefined) allowedFields.lastName = updates.lastName;
  if (updates.phone !== undefined) allowedFields.phone = updates.phone;

  if (allowedFields.phone) {
    const existingPhone = await User.findOne({
      phone: allowedFields.phone,
      _id: { $ne: userId },
    }).lean();
    if (existingPhone) {
      throw new AppError(
        'Phone number is already registered to another account',
        409,
        ERROR_CODES.DUPLICATE_RESOURCE
      );
    }
  }

  const user = await User.findByIdAndUpdate(
    userId,
    { $set: allowedFields },
    { returnDocument: 'after', runValidators: true }
  );

  if (!user) {
    throw new AppError('User not found', 404, ERROR_CODES.NOT_FOUND);
  }

  return user.toJSON();
};
