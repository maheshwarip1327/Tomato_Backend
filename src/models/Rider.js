import mongoose from 'mongoose';
import { RIDER_AVAILABILITY, VEHICLE_TYPES } from '../utils/constants.js';

const geoPointSchema = new mongoose.Schema(
  {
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
  { _id: false }
);

const riderSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User reference is required'],
      unique: true,
    },
    vehicleType: {
      type: String,
      enum: {
        values: Object.values(VEHICLE_TYPES),
        message: 'Vehicle type must be BIKE, SCOOTER or BICYCLE',
      },
      required: [true, 'Vehicle type is required'],
    },
    // Strictly GeoJSON-compliant subdocument for MongoDB 2dsphere indexing
    currentLocation: {
      type: geoPointSchema,
      required: [true, 'Current location is required'],
    },
    // Denormalized scalars for fast reads and API parity
    latitude: {
      type: Number,
      min: [-90, 'Latitude must be between -90 and 90'],
      max: [90, 'Latitude must be between -90 and 90'],
    },
    longitude: {
      type: Number,
      min: [-180, 'Longitude must be between -180 and 180'],
      max: [180, 'Longitude must be between -180 and 180'],
    },
    lastLocationUpdate: {
      type: Date,
      default: Date.now,
    },
    availabilityStatus: {
      type: String,
      enum: {
        values: Object.values(RIDER_AVAILABILITY),
        message: 'Availability must be AVAILABLE, BUSY or OFFLINE',
      },
      default: RIDER_AVAILABILITY.OFFLINE,
    },
    maxOrderCapacity: {
      type: Number,
      default: 3,
      min: [1, 'Max order capacity must be at least 1'],
      max: [10, 'Max order capacity cannot exceed 10'],
    },
    currentOrderCount: {
      type: Number,
      default: 0,
      min: [0, 'Order count cannot be negative'],
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc, ret) => {
        if (ret.currentLocation && Array.isArray(ret.currentLocation.coordinates)) {
          const [lng, lat] = ret.currentLocation.coordinates;
          ret.currentLocation = {
            latitude: ret.latitude ?? lat,
            longitude: ret.longitude ?? lng,
            type: ret.currentLocation.type,
            coordinates: ret.currentLocation.coordinates,
          };
        }
        delete ret.__v;
        return ret;
      },
    },
  }
);

// Keep denormalized lat/lng aligned with GeoJSON coordinates on save
riderSchema.pre('validate', function syncLatLng() {
  if (this.currentLocation && Array.isArray(this.currentLocation.coordinates)) {
    const [lng, lat] = this.currentLocation.coordinates;
    if (this.longitude === undefined || this.longitude === null) {
      this.longitude = lng;
    }
    if (this.latitude === undefined || this.latitude === null) {
      this.latitude = lat;
    }
  }
});

// 2dsphere index for geospatial dispatch queries
riderSchema.index({ currentLocation: '2dsphere' });

// Compound index for high-throughput dispatch filtering
riderSchema.index({ availabilityStatus: 1, currentOrderCount: 1, lastLocationUpdate: -1 });

const Rider = mongoose.model('Rider', riderSchema);
export default Rider;
