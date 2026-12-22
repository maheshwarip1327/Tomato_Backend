import { ERROR_CODES } from './constants.js';

/**
 * Standard success response helper.
 */
export const sendSuccess = (res, message, data = null, statusCode = 200) => {
  return res.status(statusCode).json({
    success: true,
    message,
    data: data ?? {},
  });
};

/**
 * Standard error response helper.
 */
export const sendError = (
  res,
  message,
  error = ERROR_CODES.INTERNAL_ERROR,
  statusCode = 500,
  details = null
) => {
  const payload = {
    success: false,
    message,
    error,
  };

  if (details !== null && details !== undefined) {
    payload.details = details;
  }

  return res.status(statusCode).json(payload);
};
