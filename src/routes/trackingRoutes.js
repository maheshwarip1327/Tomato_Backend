import { Router } from 'express';
import * as trackingController from '../controllers/trackingController.js';
import { authenticate } from '../middlewares/authMiddleware.js';
import { validate } from '../middlewares/validationMiddleware.js';
import { orderIdParamSchema } from '../utils/validators.js';

const router = Router();

router.use(authenticate);

router.get(
  '/:orderId',
  validate(orderIdParamSchema, 'params'),
  trackingController.getOrderTracking
);

router.get(
  '/:orderId/eta',
  validate(orderIdParamSchema, 'params'),
  trackingController.getOrderETA
);

export default router;
