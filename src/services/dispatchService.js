import mongoose from 'mongoose';
import Order from '../models/Order.js';
import Rider from '../models/Rider.js';
import OrderAssignment from '../models/OrderAssignment.js';
import {
  ACTIVE_ASSIGNMENT_STATUSES,
  ASSIGNMENT_STATUS,
  ERROR_CODES,
  ORDER_STATUS,
  RIDER_AVAILABILITY,
  SOCKET_EVENTS,
} from '../utils/constants.js';
import { AppError, NoRiderAvailableError } from '../utils/errors.js';
import logger from '../utils/logger.js';
import { searchEligibleRidersByExpandingRadius } from './riderMatchingService.js';
import { calculateETA } from './etaService.js';
import { enqueueOrderDispatch } from '../queues/dispatchQueue.js';
import {
  getOrderRoom,
  getRiderRoom,
  publishRealtimeEvent,
} from '../config/socket.js';

/**
 * Atomically decrements a rider's currentOrderCount (floor 0) and restores
 * availabilityStatus from BUSY -> AVAILABLE when capacity frees up.
 * Respects OFFLINE status so offline riders are not accidentally re-enabled.
 */
export const releaseRiderCapacityAtomic = async (riderId, session = null) => {
  const options = {
    returnDocument: 'after',
    updatePipeline: true,
    ...(session ? { session } : {}),
  };

  return Rider.findOneAndUpdate(
    { _id: riderId },
    [
      {
        $set: {
          currentOrderCount: {
            $max: [0, { $subtract: ['$currentOrderCount', 1] }],
          },
          availabilityStatus: {
            $cond: [
              { $eq: ['$availabilityStatus', RIDER_AVAILABILITY.OFFLINE] },
              RIDER_AVAILABILITY.OFFLINE,
              {
                $cond: [
                  {
                    $lt: [
                      { $max: [0, { $subtract: ['$currentOrderCount', 1] }] },
                      '$maxOrderCapacity',
                    ],
                  },
                  RIDER_AVAILABILITY.AVAILABLE,
                  RIDER_AVAILABILITY.BUSY,
                ],
              },
            ],
          },
        },
      },
    ],
    options
  );
};

/**
 * Atomically attempts to reserve a single rider and assign them to an order
 * inside a MongoDB transaction.
 */
const tryAssignCandidateInTransaction = async ({ orderId, candidate }) => {
  const session = await mongoose.startSession();
  let result = null;

  try {
    await session.withTransaction(async () => {
      // Re-read order inside transaction to guard against stale reads
      const order = await Order.findById(orderId).session(session);
      if (!order) {
        result = { status: 'ORDER_NOT_FOUND' };
        return;
      }

      if (order.status !== ORDER_STATUS.READY || order.assignedRiderId) {
        result = {
          status: 'ALREADY_PROCESSED',
          orderStatus: order.status,
          assignedRiderId: order.assignedRiderId?.toString() || null,
        };
        return;
      }

      const existingActive = await OrderAssignment.findOne({
        orderId: order._id,
        status: { $in: [...ACTIVE_ASSIGNMENT_STATUSES] },
      }).session(session);

      if (existingActive) {
        result = {
          status: 'ALREADY_ASSIGNED',
          assignmentId: existingActive._id.toString(),
          riderId: existingActive.riderId.toString(),
        };
        return;
      }

      // Atomic conditional rider reservation (prevents capacity overflow)
      const reservedRider = await Rider.findOneAndUpdate(
        {
          _id: candidate._id,
          availabilityStatus: RIDER_AVAILABILITY.AVAILABLE,
          $expr: { $lt: ['$currentOrderCount', '$maxOrderCapacity'] },
        },
        [
          {
            $set: {
              currentOrderCount: { $add: ['$currentOrderCount', 1] },
              availabilityStatus: {
                $cond: [
                  { $gte: [{ $add: ['$currentOrderCount', 1] }, '$maxOrderCapacity'] },
                  RIDER_AVAILABILITY.BUSY,
                  RIDER_AVAILABILITY.AVAILABLE,
                ],
              },
            },
          },
        ],
        { returnDocument: 'after', updatePipeline: true, session }
      );

      if (!reservedRider) {
        result = { status: 'CANDIDATE_UNAVAILABLE' };
        return;
      }

      // Compute initial ETA including pickup leg
      const eta = calculateETA({
        orderId: order._id,
        riderLocation: reservedRider.currentLocation,
        restaurantLocation: order.restaurantLocation,
        deliveryLocation: order.deliveryLocation,
        includePickupLeg: true,
      });

      const now = new Date();
      const updatedOrder = await Order.findOneAndUpdate(
        {
          _id: order._id,
          status: ORDER_STATUS.READY,
          assignedRiderId: null,
        },
        {
          $set: {
            status: ORDER_STATUS.ASSIGNED,
            assignedRiderId: reservedRider._id,
            assignedAt: now,
            estimatedDeliveryTime: eta.estimatedArrivalDate,
            estimatedMinutes: eta.estimatedMinutes,
            lastEtaLocation: {
              latitude: reservedRider.latitude,
              longitude: reservedRider.longitude,
            },
          },
        },
        { returnDocument: 'after', session }
      );

      if (!updatedOrder) {
        // Trigger transaction rollback so rider capacity reservation is undone
        throw new AppError(
          'Order state changed during assignment',
          409,
          ERROR_CODES.DISPATCH_CONFLICT
        );
      }

      const [assignment] = await OrderAssignment.create(
        [
          {
            orderId: updatedOrder._id,
            riderId: reservedRider._id,
            assignedAt: now,
            distanceKm: candidate.distanceKm,
            status: ASSIGNMENT_STATUS.PENDING,
          },
        ],
        { session }
      );

      result = {
        status: 'ASSIGNED',
        order: updatedOrder.toJSON(),
        rider: reservedRider.toJSON(),
        assignment: assignment.toJSON(),
        distanceKm: candidate.distanceKm,
        eta: {
          orderId: eta.orderId,
          distanceKm: eta.distanceKm,
          estimatedMinutes: eta.estimatedMinutes,
          estimatedArrivalTime: eta.estimatedArrivalTime,
        },
      };
    });

    return result;
  } catch (err) {
    // Unique partial index caught a concurrent duplicate active assignment
    if (err.code === 11000 && err.message?.includes('unique_active_assignment_per_order')) {
      logger.warn('Prevented duplicate active assignment via unique index', { orderId });
      return { status: 'ALREADY_ASSIGNED' };
    }

    // Order state flipped mid-transaction -> abort cleanly without failing on rider
    if (err instanceof AppError && err.errorCode === ERROR_CODES.DISPATCH_CONFLICT) {
      return { status: 'ALREADY_PROCESSED' };
    }

    // WriteConflict or TransientTransactionError on the rider doc -> caller can try next candidate
    if (
      err.code === 112 ||
      (typeof err.hasErrorLabel === 'function' && err.hasErrorLabel('TransientTransactionError'))
    ) {
      logger.warn('Transient transaction conflict during rider assignment', {
        orderId,
        riderId: candidate._id.toString(),
        error: err.message,
      });
      return { status: 'CANDIDATE_CONFLICT' };
    }

    throw err;
  } finally {
    await session.endSession();
  }
};

/**
 * Main dispatch engine entry point executed by the BullMQ worker.
 * Finds nearest eligible riders across expanding radii and safely assigns one
 * using MongoDB transactions, atomic conditional capacity reservation, and unique indexes.
 */
export const dispatchOrder = async (orderId, options = {}) => {
  const { excludedRiderIds: jobExcludedIds = [] } = options;

  const order = await Order.findById(orderId).lean();
  if (!order) {
    logger.warn('Dispatch skipped: order not found', { orderId });
    return { assigned: false, reason: 'ORDER_NOT_FOUND' };
  }

  // Idempotency guard: only READY unassigned orders should be dispatched
  if (order.status !== ORDER_STATUS.READY || order.assignedRiderId) {
    logger.info('Dispatch skipped: order already processed', {
      orderId,
      status: order.status,
      assignedRiderId: order.assignedRiderId?.toString() || null,
    });
    return {
      assigned: false,
      alreadyAssigned: Boolean(order.assignedRiderId),
      reason: `ORDER_STATUS_${order.status}`,
    };
  }

  // Check if an active assignment already exists
  const activeAssignment = await OrderAssignment.findOne({
    orderId: order._id,
    status: { $in: [...ACTIVE_ASSIGNMENT_STATUSES] },
  }).lean();

  if (activeAssignment) {
    logger.info('Dispatch skipped: active assignment already exists', {
      orderId,
      assignmentId: activeAssignment._id.toString(),
    });
    return {
      assigned: false,
      alreadyAssigned: true,
      assignmentId: activeAssignment._id.toString(),
      reason: 'ACTIVE_ASSIGNMENT_EXISTS',
    };
  }

  const excludedSet = new Set([
    ...(order.excludedRiderIds || []).map((id) => id.toString()),
    ...jobExcludedIds.map((id) => id.toString()),
  ]);
  const excludedObjectIds = [...excludedSet]
    .filter((id) => mongoose.isValidObjectId(id))
    .map((id) => new mongoose.Types.ObjectId(id));

  const { candidates, radiusKm, searchedRadii } = await searchEligibleRidersByExpandingRadius({
    restaurantLocation: order.restaurantLocation,
    excludedRiderIds: excludedObjectIds,
    limit: 20,
  });

  if (candidates.length === 0) {
    logger.warn('No eligible riders found for order', {
      orderId,
      searchedRadii,
    });
    throw new NoRiderAvailableError(
      `No available rider found within ${searchedRadii[searchedRadii.length - 1]} km for order ${orderId}`,
      { orderId, searchedRadii }
    );
  }

  // Attempt candidates in strict nearest-distance order
  for (const candidate of candidates) {
    const attempt = await tryAssignCandidateInTransaction({
      orderId: order._id,
      candidate,
    });

    if (attempt.status === 'ASSIGNED') {
      logger.info('Order assigned to nearest eligible rider', {
        orderId: order._id.toString(),
        riderId: attempt.rider._id.toString(),
        distanceKm: attempt.distanceKm,
        radiusKm,
        riderLoad: `${attempt.rider.currentOrderCount}/${attempt.rider.maxOrderCapacity}`,
      });

      const orderRoom = getOrderRoom(attempt.order._id);
      const riderRoom = getRiderRoom(attempt.rider._id);

      await Promise.all([
        publishRealtimeEvent(SOCKET_EVENTS.RIDER_ASSIGNED, orderRoom, {
          orderId: attempt.order._id,
          riderId: attempt.rider._id,
          assignmentId: attempt.assignment._id,
          vehicleType: attempt.rider.vehicleType,
          riderLocation: attempt.rider.currentLocation,
          distanceToRestaurantKm: attempt.distanceKm,
          eta: attempt.eta,
          assignedAt: attempt.assignment.assignedAt,
        }),
        publishRealtimeEvent(SOCKET_EVENTS.ORDER_STATUS_UPDATED, orderRoom, {
          orderId: attempt.order._id,
          status: ORDER_STATUS.ASSIGNED,
          assignedRiderId: attempt.rider._id,
          updatedAt: new Date().toISOString(),
        }),
        publishRealtimeEvent(SOCKET_EVENTS.ETA_UPDATED, orderRoom, attempt.eta),
        publishRealtimeEvent(SOCKET_EVENTS.ASSIGNMENT_RECEIVED, riderRoom, {
          assignmentId: attempt.assignment._id,
          orderId: attempt.order._id,
          restaurantLocation: attempt.order.restaurantLocation,
          deliveryLocation: attempt.order.deliveryLocation,
          deliveryAddress: attempt.order.deliveryAddress,
          distanceToRestaurantKm: attempt.distanceKm,
          estimatedMinutes: attempt.eta.estimatedMinutes,
          assignedAt: attempt.assignment.assignedAt,
        }),
      ]);

      return {
        assigned: true,
        orderId: attempt.order._id.toString(),
        riderId: attempt.rider._id.toString(),
        assignmentId: attempt.assignment._id.toString(),
        distanceKm: attempt.distanceKm,
        radiusKm,
        eta: attempt.eta,
      };
    }

    if (attempt.status === 'ALREADY_ASSIGNED' || attempt.status === 'ALREADY_PROCESSED') {
      return {
        assigned: false,
        alreadyAssigned: true,
        reason: attempt.status,
      };
    }

    if (attempt.status === 'ORDER_NOT_FOUND') {
      return { assigned: false, reason: 'ORDER_NOT_FOUND' };
    }

    // CANDIDATE_UNAVAILABLE or CANDIDATE_CONFLICT -> continue to next nearest candidate
    logger.debug('Candidate skipped due to concurrency/availability, trying next rider', {
      orderId,
      candidateId: candidate._id.toString(),
      status: attempt.status,
    });
  }

  // All candidates in the band were contended/taken concurrently; retry via BullMQ backoff
  throw new NoRiderAvailableError(
    `All candidate riders were concurrently claimed for order ${orderId}; scheduling retry`,
    { orderId, searchedRadii }
  );
};

/**
 * Rider accepts a pending assignment.
 */
export const acceptAssignment = async (assignmentId, riderId) => {
  const assignment = await OrderAssignment.findOneAndUpdate(
    {
      _id: assignmentId,
      riderId,
      status: ASSIGNMENT_STATUS.PENDING,
    },
    {
      $set: {
        status: ASSIGNMENT_STATUS.ACCEPTED,
        acceptedAt: new Date(),
      },
    },
    { returnDocument: 'after' }
  );

  if (!assignment) {
    throw new AppError(
      'Pending assignment not found for this rider',
      404,
      ERROR_CODES.NOT_FOUND
    );
  }

  const orderRoom = getOrderRoom(assignment.orderId);
  await publishRealtimeEvent(SOCKET_EVENTS.ORDER_STATUS_UPDATED, orderRoom, {
    orderId: assignment.orderId.toString(),
    status: ORDER_STATUS.ASSIGNED,
    assignmentStatus: ASSIGNMENT_STATUS.ACCEPTED,
    riderId: riderId.toString(),
    acceptedAt: assignment.acceptedAt,
  });

  return assignment.toJSON();
};

/**
 * Rider rejects a pending assignment:
 *  - Marks assignment REJECTED
 *  - Atomically releases rider capacity
 *  - Resets order to READY and excludes rejecting rider
 *  - Re-enqueues async dispatch job
 */
export const rejectAssignment = async (assignmentId, riderId, reason = 'Rejected by rider') => {
  const session = await mongoose.startSession();
  let orderId = null;
  let updatedAssignment = null;

  try {
    await session.withTransaction(async () => {
      const assignment = await OrderAssignment.findOneAndUpdate(
        {
          _id: assignmentId,
          riderId,
          status: ASSIGNMENT_STATUS.PENDING,
        },
        {
          $set: {
            status: ASSIGNMENT_STATUS.REJECTED,
            rejectedAt: new Date(),
            rejectionReason: reason,
          },
        },
        { returnDocument: 'after', session }
      );

      if (!assignment) {
        throw new AppError(
          'Pending assignment not found for this rider',
          404,
          ERROR_CODES.NOT_FOUND
        );
      }

      updatedAssignment = assignment;
      orderId = assignment.orderId;

      await releaseRiderCapacityAtomic(riderId, session);

      await Order.findOneAndUpdate(
        {
          _id: orderId,
          assignedRiderId: riderId,
          status: ORDER_STATUS.ASSIGNED,
        },
        {
          $set: {
            status: ORDER_STATUS.READY,
            assignedRiderId: null,
            assignedAt: null,
          },
          $addToSet: {
            excludedRiderIds: new mongoose.Types.ObjectId(riderId),
          },
        },
        { session }
      );
    });
  } finally {
    await session.endSession();
  }

  let dispatchJob = null;
  try {
    dispatchJob = await enqueueOrderDispatch(orderId, {
      forceRetry: true,
      reason: 'rider_rejected',
      excludedRiderIds: [riderId],
    });
  } catch (err) {
    logger.error('Failed to re-enqueue dispatch job after rejection', {
      orderId: orderId.toString(),
      error: err.message,
    });
  }

  await publishRealtimeEvent(SOCKET_EVENTS.ORDER_STATUS_UPDATED, getOrderRoom(orderId), {
    orderId: orderId.toString(),
    status: ORDER_STATUS.READY,
    reason: 'rider_rejected_redispatching',
    updatedAt: new Date().toISOString(),
  });

  return {
    assignment: updatedAssignment.toJSON(),
    redispatchJob: dispatchJob,
  };
};

export const getOrderAssignments = async (orderId) => {
  return OrderAssignment.find({ orderId })
    .populate('riderId', 'vehicleType currentLocation latitude longitude availabilityStatus')
    .sort({ createdAt: -1 })
    .lean();
};
