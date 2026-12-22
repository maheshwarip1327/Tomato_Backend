import mongoose from 'mongoose';
import Order from '../models/Order.js';
import OrderAssignment from '../models/OrderAssignment.js';
import {
  ACTIVE_ASSIGNMENT_STATUSES,
  ASSIGNMENT_STATUS,
  CANCELLABLE_ORDER_STATUSES,
  ERROR_CODES,
  ORDER_STATUS,
  ROLES,
  SOCKET_EVENTS,
} from '../utils/constants.js';
import { AppError } from '../utils/errors.js';
import { toGeoJSONPoint } from '../utils/distanceCalculator.js';
import { enqueueOrderDispatch } from '../queues/dispatchQueue.js';
import { releaseRiderCapacityAtomic } from './dispatchService.js';
import { getOrderRoom, publishRealtimeEvent } from '../config/socket.js';
import logger from '../utils/logger.js';

export const createOrder = async (customerId, payload) => {
  const computedTotal = payload.items.reduce(
    (sum, item) => sum + item.quantity * item.price,
    0
  );
  const totalAmount =
    payload.totalAmount !== undefined
      ? payload.totalAmount
      : Math.round(computedTotal * 100) / 100;

  const order = await Order.create({
    customerId,
    restaurantId: payload.restaurantId,
    items: payload.items,
    totalAmount,
    restaurantLocation: toGeoJSONPoint(
      payload.restaurantLocation.latitude,
      payload.restaurantLocation.longitude
    ),
    deliveryLocation: toGeoJSONPoint(
      payload.deliveryLocation.latitude,
      payload.deliveryLocation.longitude
    ),
    deliveryAddress: payload.deliveryAddress || '',
    status: ORDER_STATUS.CREATED,
  });

  return order.toJSON();
};

export const listOrders = async (user, { page = 1, limit = 20, status } = {}) => {
  const filter = {};

  if (user.role === ROLES.CUSTOMER) {
    filter.customerId = user.userId;
  } else if (user.role === ROLES.RIDER) {
    if (!user.riderId) {
      return {
        orders: [],
        pagination: { page, limit, total: 0, totalPages: 1 },
      };
    }
    filter.assignedRiderId = user.riderId;
  }

  if (status) {
    filter.status = status;
  }

  const skip = (page - 1) * limit;

  const [orders, total] = await Promise.all([
    Order.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('assignedRiderId', 'vehicleType currentLocation latitude longitude availabilityStatus')
      .lean(),
    Order.countDocuments(filter),
  ]);

  return {
    orders,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  };
};

export const getOrderById = async (orderId, user) => {
  const order = await Order.findById(orderId)
    .populate('customerId', 'firstName lastName email phone')
    .populate({
      path: 'assignedRiderId',
      select: 'vehicleType currentLocation latitude longitude availabilityStatus currentOrderCount maxOrderCapacity userId',
      populate: { path: 'userId', select: 'firstName lastName phone' },
    })
    .lean();

  if (!order) {
    throw new AppError('Order not found', 404, ERROR_CODES.NOT_FOUND);
  }

  const isOwner = order.customerId?._id?.toString() === user.userId;
  const isAssignedRider =
    user.role === ROLES.RIDER &&
    user.riderId &&
    order.assignedRiderId?._id?.toString() === user.riderId;
  const isAdmin = user.role === ROLES.ADMIN;

  if (!isOwner && !isAssignedRider && !isAdmin) {
    throw new AppError('You are not authorized to view this order', 403, ERROR_CODES.FORBIDDEN);
  }

  const assignment = await OrderAssignment.findOne({ orderId: order._id })
    .sort({ createdAt: -1 })
    .lean();

  return {
    ...order,
    assignment,
  };
};

/**
 * Transitions order CREATED -> READY and immediately enqueues an asynchronous
 * BullMQ dispatch job. Never waits for rider matching inside HTTP handler.
 */
export const markOrderReady = async (orderId) => {
  const existing = await Order.findById(orderId).lean();
  if (!existing) {
    throw new AppError('Order not found', 404, ERROR_CODES.NOT_FOUND);
  }

  if (existing.status === ORDER_STATUS.READY) {
    // Idempotent: ensure a dispatch job exists without creating duplicates
    const dispatchJob = await enqueueOrderDispatch(orderId, { reason: 'order_ready_idempotent' });
    return {
      order: existing,
      dispatchJob,
    };
  }

  if (existing.status !== ORDER_STATUS.CREATED) {
    throw new AppError(
      `Cannot mark order as READY from status ${existing.status}`,
      409,
      ERROR_CODES.INVALID_STATUS_TRANSITION
    );
  }

  const order = await Order.findOneAndUpdate(
    { _id: orderId, status: ORDER_STATUS.CREATED },
    { $set: { status: ORDER_STATUS.READY, readyAt: new Date() } },
    { returnDocument: 'after' }
  );

  if (!order) {
    throw new AppError(
      'Order status changed concurrently; please retry',
      409,
      ERROR_CODES.DISPATCH_CONFLICT
    );
  }

  let dispatchJob;
  try {
    dispatchJob = await enqueueOrderDispatch(order._id, { reason: 'order_ready' });
  } catch (err) {
    logger.error('Failed to enqueue BullMQ dispatch job', {
      orderId: order._id.toString(),
      error: err.message,
    });
    throw new AppError(
      'Order marked READY, but failed to enqueue dispatch job',
      503,
      ERROR_CODES.QUEUE_ERROR
    );
  }

  await publishRealtimeEvent(SOCKET_EVENTS.ORDER_STATUS_UPDATED, getOrderRoom(order._id), {
    orderId: order._id.toString(),
    status: ORDER_STATUS.READY,
    updatedAt: order.readyAt?.toISOString() || new Date().toISOString(),
  });

  return {
    order: order.toJSON(),
    dispatchJob,
  };
};

/**
 * Assigned rider (or admin) marks order PICKED_UP.
 */
export const markOrderPickedUp = async (orderId, user) => {
  const session = await mongoose.startSession();
  let updatedOrder;

  try {
    await session.withTransaction(async () => {
      const order = await Order.findById(orderId).session(session);
      if (!order) {
        throw new AppError('Order not found', 404, ERROR_CODES.NOT_FOUND);
      }

      const isAdmin = user.role === ROLES.ADMIN;
      const isAssignedRider =
        user.role === ROLES.RIDER &&
        user.riderId &&
        order.assignedRiderId?.toString() === user.riderId;

      if (!isAdmin && !isAssignedRider) {
        throw new AppError(
          'Only the assigned rider or admin can mark this order picked up',
          403,
          ERROR_CODES.FORBIDDEN
        );
      }

      if (order.status !== ORDER_STATUS.ASSIGNED) {
        throw new AppError(
          `Cannot pick up order in status ${order.status}`,
          409,
          ERROR_CODES.INVALID_STATUS_TRANSITION
        );
      }

      const now = new Date();
      order.status = ORDER_STATUS.PICKED_UP;
      order.pickedUpAt = now;
      await order.save({ session });
      updatedOrder = order;

      // Ensure active assignment moves to ACCEPTED if still PENDING
      await OrderAssignment.findOneAndUpdate(
        { orderId: order._id, riderId: order.assignedRiderId, status: ASSIGNMENT_STATUS.PENDING },
        { $set: { status: ASSIGNMENT_STATUS.ACCEPTED, acceptedAt: now } },
        { session }
      );
    });
  } finally {
    await session.endSession();
  }

  await publishRealtimeEvent(SOCKET_EVENTS.ORDER_STATUS_UPDATED, getOrderRoom(updatedOrder._id), {
    orderId: updatedOrder._id.toString(),
    status: ORDER_STATUS.PICKED_UP,
    pickedUpAt: updatedOrder.pickedUpAt.toISOString(),
  });

  return updatedOrder.toJSON();
};

/**
 * Assigned rider (or admin) marks order DELIVERED inside a transaction:
 *  - Order -> DELIVERED
 *  - Active OrderAssignment -> COMPLETED
 *  - Atomically decrements rider's currentOrderCount & restores availability
 */
export const markOrderDelivered = async (orderId, user) => {
  const session = await mongoose.startSession();
  let updatedOrder;
  let updatedRider = null;

  try {
    await session.withTransaction(async () => {
      const order = await Order.findById(orderId).session(session);
      if (!order) {
        throw new AppError('Order not found', 404, ERROR_CODES.NOT_FOUND);
      }

      const isAdmin = user.role === ROLES.ADMIN;
      const isAssignedRider =
        user.role === ROLES.RIDER &&
        user.riderId &&
        order.assignedRiderId?.toString() === user.riderId;

      if (!isAdmin && !isAssignedRider) {
        throw new AppError(
          'Only the assigned rider or admin can deliver this order',
          403,
          ERROR_CODES.FORBIDDEN
        );
      }

      if (order.status !== ORDER_STATUS.PICKED_UP) {
        throw new AppError(
          `Cannot mark order DELIVERED from status ${order.status}`,
          409,
          ERROR_CODES.INVALID_STATUS_TRANSITION
        );
      }

      const now = new Date();
      order.status = ORDER_STATUS.DELIVERED;
      order.deliveredAt = now;
      await order.save({ session });
      updatedOrder = order;

      await OrderAssignment.findOneAndUpdate(
        {
          orderId: order._id,
          riderId: order.assignedRiderId,
          status: { $in: [...ACTIVE_ASSIGNMENT_STATUSES] },
        },
        {
          $set: {
            status: ASSIGNMENT_STATUS.COMPLETED,
            completedAt: now,
          },
        },
        { session }
      );

      if (order.assignedRiderId) {
        updatedRider = await releaseRiderCapacityAtomic(order.assignedRiderId, session);
      }
    });
  } finally {
    await session.endSession();
  }

  const orderRoom = getOrderRoom(updatedOrder._id);
  const deliveredPayload = {
    orderId: updatedOrder._id.toString(),
    riderId: updatedOrder.assignedRiderId?.toString() || null,
    status: ORDER_STATUS.DELIVERED,
    deliveredAt: updatedOrder.deliveredAt.toISOString(),
  };

  await Promise.all([
    publishRealtimeEvent(SOCKET_EVENTS.DELIVERY_COMPLETED, orderRoom, deliveredPayload),
    publishRealtimeEvent(SOCKET_EVENTS.ORDER_STATUS_UPDATED, orderRoom, deliveredPayload),
  ]);

  return {
    order: updatedOrder.toJSON(),
    rider: updatedRider ? updatedRider.toJSON() : null,
  };
};

/**
 * Safely cancels an order inside a transaction.
 * Releases rider capacity and marks any active assignment CANCELLED.
 */
export const cancelOrder = async (orderId, user, reason = 'Cancelled by user') => {
  const session = await mongoose.startSession();
  let updatedOrder;
  let releasedRider = null;

  try {
    await session.withTransaction(async () => {
      const order = await Order.findById(orderId).session(session);
      if (!order) {
        throw new AppError('Order not found', 404, ERROR_CODES.NOT_FOUND);
      }

      const isAdmin = user.role === ROLES.ADMIN;
      const isOwner = order.customerId.toString() === user.userId;

      if (!isAdmin && !isOwner) {
        throw new AppError(
          'You are not authorized to cancel this order',
          403,
          ERROR_CODES.FORBIDDEN
        );
      }

      if (!CANCELLABLE_ORDER_STATUSES.includes(order.status)) {
        throw new AppError(
          `Order cannot be cancelled in status ${order.status}`,
          409,
          ERROR_CODES.INVALID_STATUS_TRANSITION
        );
      }

      const now = new Date();
      const previousRiderId = order.assignedRiderId;

      order.status = ORDER_STATUS.CANCELLED;
      order.cancelledAt = now;
      order.cancellationReason = reason;
      await order.save({ session });
      updatedOrder = order;

      // Cancel active assignment and release rider capacity atomically
      const cancelledAssignment = await OrderAssignment.findOneAndUpdate(
        {
          orderId: order._id,
          status: { $in: [...ACTIVE_ASSIGNMENT_STATUSES] },
        },
        {
          $set: {
            status: ASSIGNMENT_STATUS.CANCELLED,
            cancelledAt: now,
          },
        },
        { returnDocument: 'after', session }
      );

      const riderToRelease = cancelledAssignment?.riderId || previousRiderId;
      if (riderToRelease) {
        releasedRider = await releaseRiderCapacityAtomic(riderToRelease, session);
      }
    });
  } finally {
    await session.endSession();
  }

  await publishRealtimeEvent(SOCKET_EVENTS.ORDER_STATUS_UPDATED, getOrderRoom(updatedOrder._id), {
    orderId: updatedOrder._id.toString(),
    status: ORDER_STATUS.CANCELLED,
    reason,
    cancelledAt: updatedOrder.cancelledAt.toISOString(),
  });

  return {
    order: updatedOrder.toJSON(),
    releasedRider: releasedRider ? releasedRider.toJSON() : null,
  };
};
