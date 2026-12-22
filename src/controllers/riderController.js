import Rider from '../models/Rider.js';
import OrderAssignment from '../models/OrderAssignment.js';
import * as locationService from '../services/locationService.js';
import * as dispatchService from '../services/dispatchService.js';
import { AppError } from '../utils/errors.js';
import {
  ACTIVE_ASSIGNMENT_STATUSES,
  ERROR_CODES,
  RIDER_AVAILABILITY,
  ROLES,
} from '../utils/constants.js';
import { sendSuccess } from '../utils/responseHandler.js';

export const updateLocation = async (req, res) => {
  if (!req.user.riderId) {
    throw new AppError('Rider profile not found for this user', 404, ERROR_CODES.NOT_FOUND);
  }

  // Prevent a rider from spoofing updates for another rider
  if (req.body.riderId && req.body.riderId.toString() !== req.user.riderId) {
    throw new AppError(
      'You are not authorized to update another rider location',
      403,
      ERROR_CODES.FORBIDDEN
    );
  }

  const result = await locationService.updateRiderLocation(
    req.user.riderId,
    req.body.latitude,
    req.body.longitude
  );

  return sendSuccess(res, 'Rider location updated successfully', result, 200);
};

export const getMyRiderProfile = async (req, res) => {
  if (!req.user.riderId) {
    throw new AppError('Rider profile not found for this user', 404, ERROR_CODES.NOT_FOUND);
  }

  const rider = await Rider.findById(req.user.riderId).populate(
    'userId',
    'firstName lastName email phone role'
  );
  if (!rider) {
    throw new AppError('Rider profile not found', 404, ERROR_CODES.NOT_FOUND);
  }

  const activeAssignments = await OrderAssignment.find({
    riderId: rider._id,
    status: { $in: [...ACTIVE_ASSIGNMENT_STATUSES] },
  })
    .populate('orderId', 'status restaurantLocation deliveryLocation deliveryAddress estimatedDeliveryTime estimatedMinutes')
    .sort({ assignedAt: -1 })
    .lean();

  return sendSuccess(
    res,
    'Rider profile retrieved successfully',
    {
      rider: rider.toJSON(),
      activeAssignments,
    },
    200
  );
};

export const updateAvailability = async (req, res) => {
  if (!req.user.riderId) {
    throw new AppError('Rider profile not found for this user', 404, ERROR_CODES.NOT_FOUND);
  }

  const { availabilityStatus } = req.body;
  const rider = await Rider.findById(req.user.riderId);
  if (!rider) {
    throw new AppError('Rider profile not found', 404, ERROR_CODES.NOT_FOUND);
  }

  if (
    availabilityStatus === RIDER_AVAILABILITY.AVAILABLE &&
    rider.currentOrderCount >= rider.maxOrderCapacity
  ) {
    throw new AppError(
      'Cannot mark rider AVAILABLE while at maximum order capacity',
      409,
      ERROR_CODES.RIDER_CAPACITY_EXCEEDED
    );
  }

  rider.availabilityStatus = availabilityStatus;
  if (availabilityStatus === RIDER_AVAILABILITY.AVAILABLE) {
    rider.lastLocationUpdate = new Date();
  }
  await rider.save();

  return sendSuccess(
    res,
    'Rider availability updated successfully',
    { rider: rider.toJSON() },
    200
  );
};

export const acceptAssignment = async (req, res) => {
  if (!req.user.riderId) {
    throw new AppError('Rider profile not found for this user', 404, ERROR_CODES.NOT_FOUND);
  }

  const assignment = await dispatchService.acceptAssignment(req.params.id, req.user.riderId);
  return sendSuccess(res, 'Assignment accepted successfully', { assignment }, 200);
};

export const rejectAssignment = async (req, res) => {
  if (!req.user.riderId) {
    throw new AppError('Rider profile not found for this user', 404, ERROR_CODES.NOT_FOUND);
  }

  const result = await dispatchService.rejectAssignment(
    req.params.id,
    req.user.riderId,
    req.body?.reason || 'Rejected by rider'
  );
  return sendSuccess(
    res,
    'Assignment rejected; rider capacity released and order re-queued for dispatch',
    result,
    200
  );
};

export const listRiders = async (req, res) => {
  const { page = 1, limit = 20, availabilityStatus } = req.validatedQuery || req.query;
  const filter = {};
  if (availabilityStatus) {
    filter.availabilityStatus = availabilityStatus;
  }

  const skip = (page - 1) * limit;
  const [riders, total] = await Promise.all([
    Rider.find(filter)
      .populate('userId', 'firstName lastName email phone')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    Rider.countDocuments(filter),
  ]);

  return sendSuccess(
    res,
    'Riders retrieved successfully',
    {
      riders: riders.map((r) => r.toJSON()),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    },
    200
  );
};

export const getRiderHistory = async (req, res) => {
  const targetRiderId = req.params.id;
  if (req.user.role === ROLES.RIDER && req.user.riderId !== targetRiderId) {
    throw new AppError(
      'You are not authorized to view another rider location history',
      403,
      ERROR_CODES.FORBIDDEN
    );
  }

  const query = req.validatedQuery || req.query;
  const history = await locationService.getRiderLocationHistory(targetRiderId, query);
  return sendSuccess(res, 'Rider location history retrieved successfully', { history }, 200);
};
