import { AppError } from '../utils/errors.js';
import { ERROR_CODES } from '../utils/constants.js';

/**
 * Restricts route access to users having one of the specified roles.
 */
export const authorizeRoles = (...allowedRoles) => {
  return (req, _res, next) => {
    if (!req.user) {
      return next(new AppError('Authentication required', 401, ERROR_CODES.UNAUTHORIZED));
    }

    if (!allowedRoles.includes(req.user.role)) {
      return next(
        new AppError(
          `Access denied. Required role: ${allowedRoles.join(' or ')}`,
          403,
          ERROR_CODES.FORBIDDEN
        )
      );
    }

    next();
  };
};

export default authorizeRoles;
