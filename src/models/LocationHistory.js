import mongoose from 'mongoose';

const DEFAULT_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

const locationHistorySchema = new mongoose.Schema({
  riderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Rider',
    required: [true, 'Rider reference is required'],
  },
  latitude: {
    type: Number,
    required: [true, 'Latitude is required'],
    min: [-90, 'Latitude must be between -90 and 90'],
    max: [90, 'Latitude must be between -90 and 90'],
  },
  longitude: {
    type: Number,
    required: [true, 'Longitude is required'],
    min: [-180, 'Longitude must be between -180 and 180'],
    max: [180, 'Longitude must be between -180 and 180'],
  },
  location: {
    type: {
      type: String,
      enum: ['Point'],
      required: true,
      default: 'Point',
    },
    coordinates: {
      type: [Number], // [longitude, latitude]
      required: true,
      validate: {
        validator: (coords) =>
          Array.isArray(coords) &&
          coords.length === 2 &&
          Number.isFinite(coords[0]) &&
          Number.isFinite(coords[1]) &&
          coords[0] >= -180 &&
          coords[0] <= 180 &&
          coords[1] >= -90 &&
          coords[1] <= 90,
        message: 'Coordinates must be [longitude, latitude] with valid ranges',
      },
    },
  },
  timestamp: {
    type: Date,
    default: Date.now,
  },
});

locationHistorySchema.index({ location: '2dsphere' });
locationHistorySchema.index({ riderId: 1, timestamp: -1 });
locationHistorySchema.index(
  { timestamp: 1 },
  {
    expireAfterSeconds: Number(process.env.LOCATION_HISTORY_TTL_SECONDS) || DEFAULT_TTL_SECONDS,
    name: 'location_history_ttl',
  }
);

const LocationHistory = mongoose.model('LocationHistory', locationHistorySchema);
export default LocationHistory;
