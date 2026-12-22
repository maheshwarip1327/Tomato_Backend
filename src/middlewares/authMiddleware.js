import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import Rider from '../models/Rider.js';
import { AppError } from '../utils/errors.js';
import { ERROR_CODES, ROLES } from '../utils/constants.js';

export const authenticate = async (req, _res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new AppError(
        'Authentication token is missing or malformed',
        401,
        ERROR_CODES.UNAUTHORIZED
      );
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      throw new AppError('Authentication token is required', 401, ERROR_CODES.UNAUTHORIZED);
    }

    const secret = process.env.JWT_SECRET;
    if (!secret) {
      throw new AppError('Server JWT configuration missing', 500, ERROR_CODES.INTERNAL_ERROR);
    }

    let decoded;
    try {
      decoded = jwt.verify(token, secret);
    } catch (err) {
      const message =
        err.name === 'TokenExpiredError'
          ? 'Authentication token has expired'
          : 'Invalid authentication token';
      throw new AppError(message, 401, ERROR_CODES.UNAUTHORIZED);
    }

    const user = await User.findById(decoded.userId).lean();
    if (!user) {
      throw new AppError('User associated with token no longer exists', 401, ERROR_CODES.UNAUTHORIZED);
    }

    let riderId = null;
    if (user.role === ROLES.RIDER) {
      const rider = await Rider.findOne({ userId: user._id }).select('_id').lean();
      riderId = rider ? rider._id.toString() : null;
    }

    req.user = {
      userId: user._id.toString(),
      email: user.email,
      role: user.role,
      firstName: user.firstName,
      lastName: user.lastName,
      riderId,
    };

    next();
  } catch (err) {
    next(err);
  }
};

export default authenticate;
