import Rider from '../models/Rider.js';
import {
  DEFAULT_DISPATCH_RADII_KM,
  RIDER_AVAILABILITY,
} from '../utils/constants.js';
import {
  calculateHaversineDistanceKm,
  fromGeoJSONPoint,
} from '../utils/distanceCalculator.js';
import logger from '../utils/logger.js';

/**
 * Returns expanding dispatch search radii bounded by MAX_DISPATCH_RADIUS_KM.
 * Defaults to [2, 5, 10] km.
 */
export const getDispatchRadiiKm = () => {
  const maxRadiusKm = Number(process.env.MAX_DISPATCH_RADIUS_KM) || 10;
  const configured = process.env.DISPATCH_RADII_KM
    ? process.env.DISPATCH_RADII_KM.split(',')
        .map((v) => Number(v.trim()))
        .filter((v) => Number.isFinite(v) && v > 0)
    : [...DEFAULT_DISPATCH_RADII_KM];

  const bounded = configured
    .filter((r) => r <= maxRadiusKm)
    .sort((a, b) => a - b);

  if (bounded.length === 0 || bounded[bounded.length - 1] < maxRadiusKm) {
    bounded.push(maxRadiusKm);
  }

  return [...new Set(bounded)];
};

/**
 * Uses MongoDB 2dsphere $geoNear aggregation to find nearby AVAILABLE riders
 * with remaining carrying capacity and fresh GPS location within radiusKm.
 * Avoids loading all riders into memory.
 */
export const findNearbyEligibleRiders = async ({
  restaurantLocation,
  radiusKm,
  excludedRiderIds = [],
  limit = 20,
  maxAgeSeconds = null,
}) => {
  const locationPoint = fromGeoJSONPoint(restaurantLocation);
  if (!locationPoint) {
    throw new Error('Invalid restaurantLocation GeoJSON point');
  }

  const effectiveMaxAgeSec =
    maxAgeSeconds !== null && maxAgeSeconds !== undefined
      ? Number(maxAgeSeconds)
      : Number(process.env.RIDER_LOCATION_MAX_AGE_SECONDS) || 30;

  const staleCutoff = new Date(Date.now() - effectiveMaxAgeSec * 1000);

  const matchQuery = {
    availabilityStatus: RIDER_AVAILABILITY.AVAILABLE,
    $expr: { $lt: ['$currentOrderCount', '$maxOrderCapacity'] },
    lastLocationUpdate: { $gte: staleCutoff },
  };

  if (Array.isArray(excludedRiderIds) && excludedRiderIds.length > 0) {
    matchQuery._id = { $nin: excludedRiderIds };
  }

  const candidates = await Rider.aggregate([
    {
      $geoNear: {
        near: {
          type: 'Point',
          coordinates: [locationPoint.longitude, locationPoint.latitude],
        },
        distanceField: 'geoDistanceMeters',
        maxDistance: radiusKm * 1000,
        spherical: true,
        query: matchQuery,
      },
    },
    { $limit: limit },
    {
      $project: {
        _id: 1,
        userId: 1,
        vehicleType: 1,
        currentLocation: 1,
        latitude: 1,
        longitude: 1,
        lastLocationUpdate: 1,
        availabilityStatus: 1,
        maxOrderCapacity: 1,
        currentOrderCount: 1,
        geoDistanceMeters: 1,
      },
    },
  ]);

  // Compute exact Haversine distance and sort deterministically ascending
  const scored = candidates
    .map((rider) => {
      const coords = fromGeoJSONPoint(rider.currentLocation);
      const distanceKm = calculateHaversineDistanceKm(
        locationPoint.latitude,
        locationPoint.longitude,
        rider.latitude ?? coords.latitude,
        rider.longitude ?? coords.longitude
      );
      return {
        ...rider,
        distanceKm,
      };
    })
    .sort((a, b) => {
      if (a.distanceKm !== b.distanceKm) return a.distanceKm - b.distanceKm;
      if (a.currentOrderCount !== b.currentOrderCount) {
        return a.currentOrderCount - b.currentOrderCount;
      }
      return String(a._id).localeCompare(String(b._id));
    });

  return scored;
};

/**
 * Performs expanding-radius geospatial search (e.g., 2km -> 5km -> 10km).
 * Returns the first radius band that yields eligible riders along with the sorted candidates.
 */
export const searchEligibleRidersByExpandingRadius = async ({
  restaurantLocation,
  excludedRiderIds = [],
  limit = 20,
}) => {
  const radii = getDispatchRadiiKm();

  for (const radiusKm of radii) {
    const candidates = await findNearbyEligibleRiders({
      restaurantLocation,
      radiusKm,
      excludedRiderIds,
      limit,
    });

    logger.debug('Rider geospatial search band evaluated', {
      radiusKm,
      candidateCount: candidates.length,
    });

    if (candidates.length > 0) {
      return {
        radiusKm,
        candidates,
        searchedRadii: radii.slice(0, radii.indexOf(radiusKm) + 1),
      };
    }
  }

  return {
    radiusKm: radii[radii.length - 1],
    candidates: [],
    searchedRadii: radii,
  };
};
