import {
  calculateHaversineDistanceKm,
  fromGeoJSONPoint,
} from '../utils/distanceCalculator.js';

const getAverageSpeedKmh = () => {
  const speed = Number(process.env.AVERAGE_RIDER_SPEED_KMH);
  return Number.isFinite(speed) && speed > 0 ? speed : 20;
};

const getDefaultPrepMinutes = () => {
  const prep = Number(process.env.PREP_TIME_MINUTES);
  return Number.isFinite(prep) && prep >= 0 ? prep : 5;
};

/**
 * Calculates straight-line ETA from rider location to delivery destination
 * (optionally routing through the restaurant pickup location when not yet picked up).
 *
 * NOTE: Straight-line Haversine distance is an approximation. In production,
 * this service can be replaced with a road-network routing provider
 * (e.g., Google Maps Routes API, OSRM, or Mapbox Directions).
 */
export const calculateETA = ({
  orderId,
  riderLocation,
  deliveryLocation,
  restaurantLocation = null,
  includePickupLeg = false,
  prepTimeMinutes = null,
  speedKmh = null,
}) => {
  const riderPoint = riderLocation?.coordinates
    ? fromGeoJSONPoint(riderLocation)
    : riderLocation;
  const deliveryPoint = deliveryLocation?.coordinates
    ? fromGeoJSONPoint(deliveryLocation)
    : deliveryLocation;
  const restaurantPoint = restaurantLocation?.coordinates
    ? fromGeoJSONPoint(restaurantLocation)
    : restaurantLocation;

  if (!riderPoint || !deliveryPoint) {
    throw new Error('Rider and delivery coordinates are required to compute ETA');
  }

  let distanceKm = 0;
  if (includePickupLeg && restaurantPoint) {
    const toRestaurant = calculateHaversineDistanceKm(
      riderPoint.latitude,
      riderPoint.longitude,
      restaurantPoint.latitude,
      restaurantPoint.longitude
    );
    const toCustomer = calculateHaversineDistanceKm(
      restaurantPoint.latitude,
      restaurantPoint.longitude,
      deliveryPoint.latitude,
      deliveryPoint.longitude
    );
    distanceKm = Math.round((toRestaurant + toCustomer) * 1000) / 1000;
  } else {
    distanceKm = calculateHaversineDistanceKm(
      riderPoint.latitude,
      riderPoint.longitude,
      deliveryPoint.latitude,
      deliveryPoint.longitude
    );
  }

  const effectiveSpeed = speedKmh && speedKmh > 0 ? speedKmh : getAverageSpeedKmh();
  const effectivePrep =
    prepTimeMinutes !== null && prepTimeMinutes !== undefined
      ? Math.max(0, Number(prepTimeMinutes))
      : includePickupLeg
        ? getDefaultPrepMinutes()
        : 0;

  const travelMinutes = (distanceKm / effectiveSpeed) * 60;
  const estimatedMinutes = Math.max(1, Math.ceil(travelMinutes + effectivePrep));
  const estimatedArrivalTime = new Date(Date.now() + estimatedMinutes * 60 * 1000);

  return {
    orderId: orderId ? orderId.toString() : null,
    distanceKm,
    estimatedMinutes,
    estimatedArrivalTime: estimatedArrivalTime.toISOString(),
    estimatedArrivalDate: estimatedArrivalTime,
    averageSpeedKmh: effectiveSpeed,
    prepTimeMinutes: effectivePrep,
    approximationMethod: 'HAVERSINE_STRAIGHT_LINE',
  };
};

export const shouldRecalculateETA = (order, newLat, newLng) => {
  if (!order.estimatedDeliveryTime) return true;
  if (
    order.lastEtaLocation?.latitude === null ||
    order.lastEtaLocation?.latitude === undefined ||
    order.lastEtaLocation?.longitude === null ||
    order.lastEtaLocation?.longitude === undefined
  ) {
    return true;
  }

  const minMoveKm = Number(process.env.ETA_RECALC_MIN_DISTANCE_KM) || 0.1;
  const movedKm = calculateHaversineDistanceKm(
    order.lastEtaLocation.latitude,
    order.lastEtaLocation.longitude,
    newLat,
    newLng
  );

  return movedKm >= minMoveKm;
};
