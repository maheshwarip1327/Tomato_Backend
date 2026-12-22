import { AppError } from '../utils/errors.js';
import { ERROR_CODES } from '../utils/constants.js';

/**
 * Express 5-safe Joi validation middleware.
 * Note: req.query is a read-only getter in Express 5, so validated query values
 * are stored on req.validatedQuery.
 */
export const validate = (schema, source = 'body') => {
  return (req, _res, next) => {
    const target = req[source];
    const { error, value } = schema.validate(target, {
      abortEarly: false,
      stripUnknown: true,
      convert: true,
    });

    if (error) {
      const details = error.details.map((detail) => ({
        field: detail.path.join('.'),
        message: detail.message.replace(/"/g, ''),
      }));

      return next(
        new AppError(
          `Validation failed: ${details.map((d) => d.message).join('; ')}`,
          400,
          ERROR_CODES.VALIDATION_ERROR,
          details
        )
      );
    }

    if (source === 'query') {
      req.validatedQuery = value;
    } else {
      req[source] = value;
    }

    next();
  };
};

export default validate;
