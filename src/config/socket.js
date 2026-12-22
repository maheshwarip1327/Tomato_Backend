import crypto from 'node:crypto';
import { Server as SocketIO } from 'socket.io';
import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import Rider from '../models/Rider.js';
import Order from '../models/Order.js';
import { createIORedisClient } from './redis.js';
import logger from '../utils/logger.js';
import {
  REALTIME_EVENTS_CHANNEL,
  ROLES,
  SOCKET_EVENTS,
} from '../utils/constants.js';

const PROCESS_ID = crypto.randomUUID();

let ioInstance = null;
let publisherClient = null;
let subscriberClient = null;
let locationUpdateHandler = null;
let assignmentActionHandler = null;

export const getOrderRoom = (orderId) => `order:${orderId}`;
export const getRiderRoom = (riderId) => `rider:${riderId}`;
export const getUserRoom = (userId) => `user:${userId}`;

/**
 * Registers domain callbacks for rider socket events to keep socket.js decoupled
 * from service circular imports.
 */
export const registerSocketHandlers = ({ onLocationUpdate, onAssignmentAccepted, onAssignmentRejected }) => {
  locationUpdateHandler = onLocationUpdate || null;
  assignmentActionHandler = {
    accept: onAssignmentAccepted || null,
    reject: onAssignmentRejected || null,
  };
};

const emitToLocalSocket = (event, targetRooms, payload) => {
  if (!ioInstance) return;
  const rooms = Array.isArray(targetRooms) ? targetRooms : [targetRooms];
  for (const room of rooms) {
    if (room) {
      ioInstance.to(room).emit(event, payload);
    }
  }
};

const getPublisher = () => {
  if (!publisherClient) {
    publisherClient = createIORedisClient('realtime-pub');
  }
  return publisherClient;
};

/**
 * Emits a real-time event locally (if Socket.IO is attached in this process)
 * and publishes via Redis Pub/Sub so separate API/worker processes relay it.
 */
export const publishRealtimeEvent = async (event, rooms, payload) => {
  const targetRooms = Array.isArray(rooms) ? rooms.filter(Boolean) : [rooms].filter(Boolean);
  if (targetRooms.length === 0) return;

  // Immediate local delivery when running inside the API server process
  emitToLocalSocket(event, targetRooms, payload);

  try {
    const pub = getPublisher();
    const message = JSON.stringify({
      originId: PROCESS_ID,
      event,
      rooms: targetRooms,
      payload,
      emittedAt: new Date().toISOString(),
    });
    await pub.publish(REALTIME_EVENTS_CHANNEL, message);
  } catch (err) {
    logger.warn('Failed to publish realtime event to Redis', {
      event,
      error: err.message,
    });
  }
};

const startSubscriber = async () => {
  if (subscriberClient) return;
  subscriberClient = createIORedisClient('realtime-sub');
  await subscriberClient.subscribe(REALTIME_EVENTS_CHANNEL);

  subscriberClient.on('message', (channel, rawMessage) => {
    if (channel !== REALTIME_EVENTS_CHANNEL) return;
    try {
      const msg = JSON.parse(rawMessage);
      // Avoid duplicate emit if this same process already emitted locally
      if (msg.originId === PROCESS_ID) return;
      emitToLocalSocket(msg.event, msg.rooms, msg.payload);
    } catch (err) {
      logger.error('Failed to parse Redis realtime event', { error: err.message });
    }
  });

  logger.info('Subscribed to Redis realtime events channel', { channel: REALTIME_EVENTS_CHANNEL });
};

/**
 * Authenticates Socket.IO handshakes using JWT.
 */
const authenticateSocket = async (socket, next) => {
  try {
    const authToken =
      socket.handshake.auth?.token ||
      socket.handshake.headers?.authorization?.replace(/^Bearer\s+/i, '') ||
      socket.handshake.query?.token;

    if (!authToken) {
      return next(new Error('UNAUTHORIZED: Authentication token required'));
    }

    const decoded = jwt.verify(authToken, process.env.JWT_SECRET);
    const user = await User.findById(decoded.userId).lean();
    if (!user) {
      return next(new Error('UNAUTHORIZED: User not found'));
    }

    let riderId = null;
    if (user.role === ROLES.RIDER) {
      const rider = await Rider.findOne({ userId: user._id }).select('_id').lean();
      riderId = rider ? rider._id.toString() : null;
    }

    socket.user = {
      userId: user._id.toString(),
      email: user.email,
      role: user.role,
      riderId,
    };

    return next();
  } catch (err) {
    logger.warn('Socket authentication failed', { error: err.message });
    return next(new Error('UNAUTHORIZED: Invalid or expired token'));
  }
};

export const initializeSocketIO = async (httpServer, options = {}) => {
  const corsOrigin = process.env.CORS_ORIGIN || '*';
  ioInstance = new SocketIO(httpServer, {
    cors: {
      origin: corsOrigin === '*' ? '*' : corsOrigin.split(',').map((s) => s.trim()),
      methods: ['GET', 'POST', 'PATCH'],
    },
    pingInterval: 25000,
    pingTimeout: 20000,
  });

  ioInstance.use(authenticateSocket);

  ioInstance.on('connection', (socket) => {
    const { userId, role, riderId } = socket.user;
    logger.info('Socket connected', { socketId: socket.id, userId, role });

    // Join personal room for direct notifications
    socket.join(getUserRoom(userId));
    if (riderId) {
      socket.join(getRiderRoom(riderId));
    }

    // Customer joins order tracking room (strict ownership check)
    socket.on(SOCKET_EVENTS.JOIN_ORDER_TRACKING, async (payload = {}, ack) => {
      try {
        const orderId = typeof payload === 'string' ? payload : payload?.orderId;
        if (!orderId || !/^[0-9a-fA-F]{24}$/.test(orderId)) {
          throw new Error('Invalid orderId');
        }

        const order = await Order.findById(orderId)
          .select('customerId assignedRiderId status')
          .lean();
        if (!order) {
          throw new Error('Order not found');
        }

        const isOwner = order.customerId.toString() === userId;
        const isAssignedRider =
          role === ROLES.RIDER && riderId && order.assignedRiderId?.toString() === riderId;
        const isAdmin = role === ROLES.ADMIN;

        if (!isOwner && !isAssignedRider && !isAdmin) {
          const errPayload = {
            error: 'FORBIDDEN',
            message: 'You are not authorized to track this order',
            orderId,
          };
          socket.emit(SOCKET_EVENTS.SOCKET_ERROR, errPayload);
          if (typeof ack === 'function') ack({ success: false, ...errPayload });
          return;
        }

        const room = getOrderRoom(orderId);
        await socket.join(room);
        const result = { success: true, orderId, room, status: order.status };
        if (typeof ack === 'function') ack(result);
        logger.debug('Socket joined order room', { socketId: socket.id, room, userId });
      } catch (err) {
        const errPayload = { error: 'JOIN_FAILED', message: err.message };
        socket.emit(SOCKET_EVENTS.SOCKET_ERROR, errPayload);
        if (typeof ack === 'function') ack({ success: false, ...errPayload });
      }
    });

    socket.on(SOCKET_EVENTS.LEAVE_ORDER_TRACKING, async (payload = {}, ack) => {
      const orderId = typeof payload === 'string' ? payload : payload?.orderId;
      if (orderId) {
        await socket.leave(getOrderRoom(orderId));
      }
      if (typeof ack === 'function') ack({ success: true, orderId });
    });

    // Rider live location update via Socket.IO
    socket.on(SOCKET_EVENTS.LOCATION_UPDATE, async (payload = {}, ack) => {
      try {
        if (role !== ROLES.RIDER || !riderId) {
          throw new Error('FORBIDDEN: Only riders can emit location updates');
        }
        if (payload?.riderId && payload.riderId.toString() !== riderId) {
          throw new Error('FORBIDDEN: Cannot update another rider location');
        }
        if (!locationUpdateHandler) {
          throw new Error('Location update handler unavailable');
        }
        if (
          typeof payload?.latitude !== 'number' ||
          typeof payload?.longitude !== 'number' ||
          !Number.isFinite(payload.latitude) ||
          !Number.isFinite(payload.longitude)
        ) {
          throw new Error('VALIDATION_ERROR: latitude and longitude must be finite numbers');
        }

        const updated = await locationUpdateHandler(riderId, payload.latitude, payload.longitude);
        if (typeof ack === 'function') ack({ success: true, data: updated });
      } catch (err) {
        const errPayload = { error: 'LOCATION_UPDATE_FAILED', message: err.message };
        socket.emit(SOCKET_EVENTS.SOCKET_ERROR, errPayload);
        if (typeof ack === 'function') ack({ success: false, ...errPayload });
      }
    });

    // Rider assignment accept via Socket.IO
    socket.on(SOCKET_EVENTS.ASSIGNMENT_ACCEPTED, async (payload = {}, ack) => {
      try {
        if (role !== ROLES.RIDER || !riderId) {
          throw new Error('FORBIDDEN: Only riders can accept assignments');
        }
        if (!payload?.assignmentId || !/^[0-9a-fA-F]{24}$/.test(String(payload.assignmentId))) {
          throw new Error('VALIDATION_ERROR: Valid assignmentId is required');
        }
        if (!assignmentActionHandler?.accept) {
          throw new Error('Assignment accept handler unavailable');
        }
        const assignment = await assignmentActionHandler.accept(payload.assignmentId, riderId);
        if (typeof ack === 'function') ack({ success: true, data: assignment });
      } catch (err) {
        const errPayload = { error: 'ASSIGNMENT_ACCEPT_FAILED', message: err.message };
        socket.emit(SOCKET_EVENTS.SOCKET_ERROR, errPayload);
        if (typeof ack === 'function') ack({ success: false, ...errPayload });
      }
    });

    // Rider assignment reject via Socket.IO
    socket.on(SOCKET_EVENTS.ASSIGNMENT_REJECTED, async (payload = {}, ack) => {
      try {
        if (role !== ROLES.RIDER || !riderId) {
          throw new Error('FORBIDDEN: Only riders can reject assignments');
        }
        if (!payload?.assignmentId || !/^[0-9a-fA-F]{24}$/.test(String(payload.assignmentId))) {
          throw new Error('VALIDATION_ERROR: Valid assignmentId is required');
        }
        if (!assignmentActionHandler?.reject) {
          throw new Error('Assignment reject handler unavailable');
        }
        const result = await assignmentActionHandler.reject(
          payload.assignmentId,
          riderId,
          payload.reason || 'Rejected via socket'
        );
        if (typeof ack === 'function') ack({ success: true, data: result });
      } catch (err) {
        const errPayload = { error: 'ASSIGNMENT_REJECT_FAILED', message: err.message };
        socket.emit(SOCKET_EVENTS.SOCKET_ERROR, errPayload);
        if (typeof ack === 'function') ack({ success: false, ...errPayload });
      }
    });

    socket.on('disconnect', (reason) => {
      logger.info('Socket disconnected', { socketId: socket.id, userId, reason });
    });
  });

  if (options.enableRedisBridge !== false) {
    try {
      await startSubscriber();
    } catch (err) {
      logger.warn('Redis realtime subscriber failed to start; running local-only Socket.IO', {
        error: err.message,
      });
    }
  }

  return ioInstance;
};

export const getIO = () => ioInstance;

export const closeSocketConnections = async () => {
  if (ioInstance) {
    await new Promise((resolve) => ioInstance.close(resolve));
    ioInstance = null;
  }
  if (subscriberClient) {
    await subscriberClient.quit().catch(() => {});
    subscriberClient = null;
  }
  if (publisherClient) {
    await publisherClient.quit().catch(() => {});
    publisherClient = null;
  }
};
