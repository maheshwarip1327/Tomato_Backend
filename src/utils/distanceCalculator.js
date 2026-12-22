const EARTH_RADIUS_KM = 6371;

const toRadians = (degrees) => (degrees * Math.PI) / 180;

/**
 * Calculates great-circle distance in kilometers between two GPS points
 * using the Haversine formula.
 *
 * @param {number} lat1 - Origin latitude (-90 to 90)
 * @param {number} lon1 - Origin longitude (-180 to 180)
 * @param {number} lat2 - Destination latitude (-90 to 90)
 * @param {number} lon2 - Destination longitude (-180 to 180)
 * @returns {number} Distance in kilometers (rounded to 3 decimal places)
 */
export const calculateHaversineDistanceKm = (lat1, lon1, lat2, lon2) => {
  if (
    !isValidCoordinate(lat1, lon1) ||
    !isValidCoordinate(lat2, lon2)
  ) {
    throw new Error('Invalid latitude or longitude values for distance calculation');
  }

  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const distanceKm = EARTH_RADIUS_KM * c;

  return Math.round(distanceKm * 1000) / 1000;
};

/**
 * Validates numeric latitude and longitude bounds.
 */
export const isValidCoordinate = (latitude, longitude) => {
  return (
    typeof latitude === 'number' &&
    typeof longitude === 'number' &&
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180
  );
};

/**
 * Converts { latitude, longitude } into a GeoJSON Point object.
 */
export const toGeoJSONPoint = (latitude, longitude) => ({
  type: 'Point',
  coordinates: [longitude, latitude],
});

/**
 * Converts a GeoJSON Point into { latitude, longitude }.
 */
export const fromGeoJSONPoint = (point) => {
  if (!point || !Array.isArray(point.coordinates) || point.coordinates.length !== 2) {
    return null;
  }
  return {
    longitude: point.coordinates[0],
    latitude: point.coordinates[1],
  };
};
