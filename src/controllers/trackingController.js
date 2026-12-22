import Order from '../models/Order.js';
import { getLatestRiderLocation } from '../services/locationService.js';
import { calculateETA } from '../services/etaService.js';
import { AppError } from '../utils/errors.js';
import { ERROR_CODES, ORDER_STATUS, ROLES } from '../utils/constants.js';
import { sendSuccess } from '../utils/responseHandler.js';

const verifyTrackingAccess = (order, user) => {
  const isOwner = order.customerId.toString() === user.userId;
  const isAssignedRider =
    user.role === ROLES.RIDER &&
    user.riderId &&
    order.assignedRiderId?.toString() === user.riderId;
  const isAdmin = user.role === ROLES.ADMIN;

  if (!isOwner && !isAssignedRider && !isAdmin) {
    throw new AppError(
      'You are not authorized to access tracking for this order',
      403,
      ERROR_CODES.FORBIDDEN
    );
  }
};

export const getOrderTracking = async (req, res) => {
  const { orderId } = req.params;
  const order = await Order.findById(orderId).lean();
  if (!order) {
    throw new AppError('Order not found', 404, ERROR_CODES.NOT_FOUND);
  }

  verifyTrackingAccess(order, req.user);

  let riderLocation = null;
  let eta = null;

  if (order.assignedRiderId) {
    riderLocation = await getLatestRiderLocation(order.assignedRiderId.toString());

    if (
      riderLocation &&
      [ORDER_STATUS.ASSIGNED, ORDER_STATUS.PICKED_UP].includes(order.status)
    ) {
      const calculated = calculateETA({
        orderId: order._id,
        riderLocation: {
          latitude: riderLocation.latitude,
          longitude: riderLocation.longitude,
        },
        restaurantLocation: order.restaurantLocation,
        deliveryLocation: order.deliveryLocation,
        includePickupLeg: order.status === ORDER_STATUS.ASSIGNED,
      });

      eta = {
        orderId: calculated.orderId,
        distanceKm: calculated.distanceKm,
        estimatedMinutes: calculated.estimatedMinutes,
        estimatedArrivalTime: calculated.estimatedArrivalTime,
        approximationMethod: calculated.approximationMethod,
      };
    }
  }

  return sendSuccess(
    res,
    'Order tracking details retrieved successfully',
    {
      orderId: order._id.toString(),
      status: order.status,
      assignedRiderId: order.assignedRiderId?.toString() || null,
      restaurantLocation: order.restaurantLocation,
      deliveryLocation: order.deliveryLocation,
      deliveryAddress: order.deliveryAddress,
      riderLocation,
      eta,
      timestamps: {
        createdAt: order.createdAt,
        readyAt: order.readyAt,
        assignedAt: order.assignedAt,
        pickedUpAt: order.pickedUpAt,
        deliveredAt: order.deliveredAt,
        cancelledAt: order.cancelledAt,
      },
    },
    200
  );
};

export const getOrderETA = async (req, res) => {
  const { orderId } = req.params;
  const order = await Order.findById(orderId).lean();
  if (!order) {
    throw new AppError('Order not found', 404, ERROR_CODES.NOT_FOUND);
  }

  verifyTrackingAccess(order, req.user);

  if (!order.assignedRiderId) {
    throw new AppError(
      'No rider has been assigned to this order yet',
      404,
      ERROR_CODES.RIDER_UNAVAILABLE
    );
  }

  const riderLocation = await getLatestRiderLocation(order.assignedRiderId.toString());
  if (!riderLocation) {
    throw new AppError(
      'Assigned rider location is currently unavailable',
      404,
      ERROR_CODES.RIDER_UNAVAILABLE
    );
  }

  const eta = calculateETA({
    orderId: order._id,
    riderLocation: {
      latitude: riderLocation.latitude,
      longitude: riderLocation.longitude,
    },
    restaurantLocation: order.restaurantLocation,
    deliveryLocation: order.deliveryLocation,
    includePickupLeg: order.status === ORDER_STATUS.ASSIGNED,
  });

  return sendSuccess(
    res,
    'Order ETA calculated successfully',
    {
      orderId: eta.orderId,
      distanceKm: eta.distanceKm,
      estimatedMinutes: eta.estimatedMinutes,
      estimatedArrivalTime: eta.estimatedArrivalTime,
      approximationMethod: eta.approximationMethod,
    },
    200
  );
};
