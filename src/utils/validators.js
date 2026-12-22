import Joi from 'joi';
import {
  ORDER_STATUS,
  RIDER_AVAILABILITY,
  ROLES,
  VEHICLE_TYPES,
} from './constants.js';

const objectIdSchema = Joi.string()
  .trim()
  .pattern(/^[0-9a-fA-F]{24}$/)
  .message('Invalid resource ID format');

const coordinatePairSchema = Joi.object({
  latitude: Joi.number().min(-90).max(90).required().strict(),
  longitude: Joi.number().min(-180).max(180).required().strict(),
});

export const registerSchema = Joi.object({
  firstName: Joi.string().trim().min(1).max(50).required(),
  lastName: Joi.string().trim().min(1).max(50).required(),
  email: Joi.string().trim().lowercase().email().required(),
  phone: Joi.string()
    .trim()
    .pattern(/^\+?[1-9]\d{7,14}$/)
    .message('Phone number must be a valid E.164 format (8-15 digits)')
    .required(),
  password: Joi.string().min(6).max(128).required(),
  role: Joi.string()
    .valid(ROLES.CUSTOMER, ROLES.RIDER, ROLES.ADMIN)
    .default(ROLES.CUSTOMER),
  // Optional rider profile fields when role === 'RIDER'
  vehicleType: Joi.when('role', {
    is: ROLES.RIDER,
    then: Joi.string().valid(...Object.values(VEHICLE_TYPES)).required(),
    otherwise: Joi.forbidden(),
  }),
  latitude: Joi.when('role', {
    is: ROLES.RIDER,
    then: Joi.number().min(-90).max(90).required(),
    otherwise: Joi.forbidden(),
  }),
  longitude: Joi.when('role', {
    is: ROLES.RIDER,
    then: Joi.number().min(-180).max(180).required(),
    otherwise: Joi.forbidden(),
  }),
  maxOrderCapacity: Joi.when('role', {
    is: ROLES.RIDER,
    then: Joi.number().integer().min(1).max(10).default(3),
    otherwise: Joi.forbidden(),
  }),
});

export const loginSchema = Joi.object({
  email: Joi.string().trim().lowercase().email().required(),
  password: Joi.string().min(1).required(),
});

export const updateProfileSchema = Joi.object({
  firstName: Joi.string().trim().min(1).max(50),
  lastName: Joi.string().trim().min(1).max(50),
  phone: Joi.string()
    .trim()
    .pattern(/^\+?[1-9]\d{7,14}$/)
    .message('Phone number must be a valid E.164 format (8-15 digits)'),
}).min(1);

export const createOrderSchema = Joi.object({
  restaurantId: objectIdSchema.required(),
  items: Joi.array()
    .items(
      Joi.object({
        itemName: Joi.string().trim().min(1).max(120).required(),
        quantity: Joi.number().integer().min(1).max(100).required(),
        price: Joi.number().min(0).max(100000).required(),
      })
    )
    .min(1)
    .required(),
  totalAmount: Joi.number().min(0).max(1000000),
  restaurantLocation: coordinatePairSchema.required(),
  deliveryLocation: coordinatePairSchema.required(),
  deliveryAddress: Joi.string().trim().max(300).allow('').default(''),
});

export const cancelOrderSchema = Joi.object({
  reason: Joi.string().trim().max(300).allow('', null).default('Cancelled by user'),
});

export const listOrdersQuerySchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
  status: Joi.string().valid(...Object.values(ORDER_STATUS)),
});

export const idParamSchema = Joi.object({
  id: objectIdSchema.required(),
});

export const orderIdParamSchema = Joi.object({
  orderId: objectIdSchema.required(),
});

export const riderIdParamSchema = Joi.object({
  riderId: objectIdSchema.required(),
});

export const locationUpdateSchema = Joi.object({
  latitude: Joi.number().min(-90).max(90).required().strict(),
  longitude: Joi.number().min(-180).max(180).required().strict(),
  riderId: objectIdSchema.optional(),
});

export const updateAvailabilitySchema = Joi.object({
  availabilityStatus: Joi.string()
    .valid(RIDER_AVAILABILITY.AVAILABLE, RIDER_AVAILABILITY.OFFLINE)
    .required(),
});

export const rejectAssignmentSchema = Joi.object({
  reason: Joi.string().trim().max(300).allow('', null).default('Rejected by rider'),
});

export const listRidersQuerySchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
  availabilityStatus: Joi.string().valid(...Object.values(RIDER_AVAILABILITY)),
});

export const locationHistoryQuerySchema = Joi.object({
  limit: Joi.number().integer().min(1).max(500).default(50),
  from: Joi.date().iso(),
  to: Joi.date().iso(),
});

export const manualDispatchSchema = Joi.object({
  forceRetry: Joi.boolean().default(false),
});
