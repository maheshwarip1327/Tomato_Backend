import { ERROR_CODES } from './constants.js';

export class AppError extends Error {
  constructor(message, statusCode = 500, errorCode = ERROR_CODES.INTERNAL_ERROR, details = null) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.errorCode = errorCode;
    this.details = details;
    this.isOperational = true;
    Error.captureStackTrace(this, this.constructor);
  }
}

export class NoRiderAvailableError extends AppError {
  constructor(message = 'No available rider found within dispatch radius', details = null) {
    super(message, 503, ERROR_CODES.RIDER_UNAVAILABLE, details);
    this.name = 'NoRiderAvailableError';
    this.retryable = true;
  }
}
