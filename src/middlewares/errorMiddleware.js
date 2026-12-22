import { ERROR_CODES } from '../utils/constants.js';
import logger from '../utils/logger.js';
import { sendError } from '../utils/responseHandler.js';

export const notFound = (req, _res, next) => {
  const err = new Error(`Route not found: ${req.method} ${req.originalUrl}`);
  err.statusCode = 404;
  err.errorCode = ERROR_CODES.NOT_FOUND;
  next(err);
};

export const errorHandler = (err, req, res, _next) => {
  let statusCode = err.statusCode || 500;
  let errorCode = err.errorCode || ERROR_CODES.INTERNAL_ERROR;
  let message = err.message || 'Internal Server Error';
  let details = err.details || null;

  // Mongoose invalid ObjectId
  if (err.name === 'CastError') {
    statusCode = 400;
    errorCode = ERROR_CODES.VALIDATION_ERROR;
    message = `Invalid ${err.path}: ${err.value}`;
  }

  // Mongoose schema validation error
  if (err.name === 'ValidationError') {
    statusCode = 400;
    errorCode = ERROR_CODES.VALIDATION_ERROR;
    details = Object.values(err.errors || {}).map((e) => ({
      field: e.path,
      message: e.message,
    }));
    message = details.map((d) => d.message).join('; ') || 'Validation failed';
  }

  // MongoDB duplicate key error
  if (err.code === 11000) {
    statusCode = 409;
    errorCode = err.message?.includes('unique_active_assignment_per_order')
      ? ERROR_CODES.DUPLICATE_ASSIGNMENT
      : ERROR_CODES.DUPLICATE_RESOURCE;
    const duplicateFields = Object.keys(err.keyPattern || err.keyValue || {});
    message = duplicateFields.length
      ? `Duplicate value for field(s): ${duplicateFields.join(', ')}`
      : 'Resource already exists';
  }

  // MongoDB write conflict / transient transaction error
  if (
    err.code === 112 ||
    (typeof err.hasErrorLabel === 'function' && err.hasErrorLabel('TransientTransactionError'))
  ) {
    statusCode = 409;
    errorCode = ERROR_CODES.DISPATCH_CONFLICT;
    message = 'Concurrent transaction conflict. Please retry.';
  }

  // Malformed JSON body
  if (err.type === 'entity.parse.failed') {
    statusCode = 400;
    errorCode = ERROR_CODES.VALIDATION_ERROR;
    message = 'Malformed JSON request body';
  }

  // JWT errors
  if (err.name === 'JsonWebTokenError' || err.name === 'TokenExpiredError') {
    statusCode = 401;
    errorCode = ERROR_CODES.UNAUTHORIZED;
    message =
      err.name === 'TokenExpiredError'
        ? 'Authentication token has expired'
        : 'Invalid authentication token';
  }

  if (statusCode >= 500) {
    logger.error('Unhandled request error', {
      method: req.method,
      url: req.originalUrl,
      statusCode,
      errorCode,
      message: err.message,
      stack: err.stack,
    });
  } else {
    logger.warn('Operational request error', {
      method: req.method,
      url: req.originalUrl,
      statusCode,
      errorCode,
      message,
    });
  }

  if (statusCode >= 500 && process.env.NODE_ENV === 'production') {
    message = 'Internal Server Error';
    details = null;
  }

  return sendError(res, message, errorCode, statusCode, details);
};
