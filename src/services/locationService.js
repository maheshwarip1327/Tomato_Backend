import Rider from '../models/Rider.js';
import Order from '../models/Order.js';
import LocationHistory from '../models/LocationHistory.js';
import { redisClient } from '../config/redis.js';
import {
  getOrderRoom,
  publishRealtimeEvent,
} from '../config/socket.js';
import {
  ACTIVE_ORDER_STATUSES,
  ERROR_CODES,
  ORDER_STATUS,
  SOCKET_EVENTS,
} from '../utils/constants.js';
import { AppError } from '../utils/errors.js';
import {
  isValidCoordinate,
  toGeoJSONPoint,
} from '../utils/distanceCalculator.js';
import { calculateETA, shouldRecalculateETA } from './etaService.js';
import logger from '../utils/logger.js';

const getLocationCacheKey = (riderId) => `rider:location:${riderId}`;
const getHistoryThrottleKey = (riderId) => `rider:history_throttle:${riderId}`;

const getCachedLocation = async (riderId) => {
  if (!redisClient.isOpen) return null;
  try {
    const raw = await redisClient.get(getLocationCacheKey(riderId));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

const setCachedLocation = async (riderId, payload) => {
  if (!redisClient.isOpen) return;
  try {
    const ttl = Number(process.env.LOCATION_CACHE_TTL_SECONDS) || 120;
    await redisClient.set(getLocationCacheKey(riderId), JSON.stringify(payload), {
      EX: ttl,
    });
  } catch (err) {
    logger.debug('Redis location cache write skipped', { error: err.message });
  }
};

const shouldWriteLocationHistory = async (riderId) => {
  const intervalSeconds = Number(process.env.LOCATION_HISTORY_INTERVAL_SECONDS) || 15;
  if (!redisClient.isOpen) {
    return true;
  }
  try {
    // Atomic SET NX EX ensures at most one history record per interval per rider
    const acquired = await redisClient.set(getHistoryThrottleKey(riderId), '1', {
      NX: true,
      EX: intervalSeconds,
    });
    return acquired === 'OK';
  } catch {
    return true;
  }
};

/**
 * Ingests a rider GPS update:
 *  - Validates coordinates
 *  - Updates Rider currentLocation (GeoJSON + scalars + lastLocationUpdate)
 *  - Caches latest location in Redis
 *  - Throttles LocationHistory writes to protect MongoDB write throughput
 *  - Broadcasts live updates to active order Socket.IO rooms
 *  - Recalculates ETA when the rider has moved meaningfully
 */
export const updateRiderLocation = async (riderId, latitude, longitude) => {
  if (!isValidCoordinate(latitude, longitude)) {
    throw new AppError(
      'Invalid GPS coordinates. Latitude must be [-90, 90] and longitude [-180, 180].',
      400,
      ERROR_CODES.VALIDATION_ERROR
    );
  }

  const now = new Date();
  const geoPoint = toGeoJSONPoint(latitude, longitude);

  const rider = await Rider.findByIdAndUpdate(
    riderId,
    {
      $set: {
        currentLocation: geoPoint,
        latitude,
        longitude,
        lastLocationUpdate: now,
      },
    },
    { returnDocument: 'after', runValidators: true }
  );

  if (!rider) {
    throw new AppError('Rider profile not found', 404, ERROR_CODES.NOT_FOUND);
  }

  const locationPayload = {
    riderId: rider._id.toString(),
    latitude,
    longitude,
    coordinates: [longitude, latitude],
    timestamp: now.toISOString(),
  };

  // Cache latest location in Redis
  await setCachedLocation(rider._id.toString(), locationPayload);

  // Throttled history persistence
  let historyPersisted = false;
  if (await shouldWriteLocationHistory(rider._id.toString())) {
    await LocationHistory.create({
      riderId: rider._id,
      latitude,
      longitude,
      location: geoPoint,
      timestamp: now,
    });
    historyPersisted = true;
  }

  // Notify customers tracking active orders assigned to this rider
  const activeOrders = await Order.find({
    assignedRiderId: rider._id,
    status: { $in: [...ACTIVE_ORDER_STATUSES] },
  });

  const etaUpdates = [];

  for (const order of activeOrders) {
    const orderRoom = getOrderRoom(order._id);

    await publishRealtimeEvent(SOCKET_EVENTS.RIDER_LOCATION_UPDATED, orderRoom, {
      orderId: order._id.toString(),
      riderId: rider._id.toString(),
      latitude,
      longitude,
      location: geoPoint,
      timestamp: now.toISOString(),
    });

    if (shouldRecalculateETA(order, latitude, longitude)) {
      const includePickupLeg = order.status === ORDER_STATUS.ASSIGNED;
      const eta = calculateETA({
        orderId: order._id,
        riderLocation: { latitude, longitude },
        restaurantLocation: order.restaurantLocation,
        deliveryLocation: order.deliveryLocation,
        includePickupLeg,
      });

      order.estimatedDeliveryTime = eta.estimatedArrivalDate;
      order.estimatedMinutes = eta.estimatedMinutes;
      order.lastEtaLocation = { latitude, longitude };
      await order.save();

      const etaPayload = {
        orderId: eta.orderId,
        distanceKm: eta.distanceKm,
        estimatedMinutes: eta.estimatedMinutes,
        estimatedArrivalTime: eta.estimatedArrivalTime,
      };
      etaUpdates.push(etaPayload);

      await publishRealtimeEvent(SOCKET_EVENTS.ETA_UPDATED, orderRoom, etaPayload);
    }
  }

  return {
    ...locationPayload,
    historyPersisted,
    notifiedOrders: activeOrders.length,
    etaUpdates,
  };
};

export const getLatestRiderLocation = async (riderId) => {
  const cached = await getCachedLocation(riderId);
  if (cached) {
    return { ...cached, source: 'redis_cache' };
  }

  const rider = await Rider.findById(riderId)
    .select('currentLocation latitude longitude lastLocationUpdate availabilityStatus')
    .lean();

  if (!rider) {
    return null;
  }

  return {
    riderId: rider._id.toString(),
    latitude: rider.latitude ?? rider.currentLocation.coordinates[1],
    longitude: rider.longitude ?? rider.currentLocation.coordinates[0],
    coordinates: rider.currentLocation.coordinates,
    timestamp: rider.lastLocationUpdate?.toISOString() || null,
    availabilityStatus: rider.availabilityStatus,
    source: 'mongodb',
  };
};

export const getRiderLocationHistory = async (riderId, { limit = 50, from, to } = {}) => {
  const filter = { riderId };
  if (from || to) {
    filter.timestamp = {};
    if (from) filter.timestamp.$gte = new Date(from);
    if (to) filter.timestamp.$lte = new Date(to);
  }

  return LocationHistory.find(filter)
    .sort({ timestamp: -1 })
    .limit(limit)
    .lean();
};
