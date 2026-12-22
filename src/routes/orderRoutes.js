import { Router } from 'express';
import * as orderController from '../controllers/orderController.js';
import { authenticate } from '../middlewares/authMiddleware.js';
import { authorizeRoles } from '../middlewares/roleMiddleware.js';
import { validate } from '../middlewares/validationMiddleware.js';
import { ROLES } from '../utils/constants.js';
import {
  cancelOrderSchema,
  createOrderSchema,
  idParamSchema,
  listOrdersQuerySchema,
} from '../utils/validators.js';

const router = Router();

router.use(authenticate);

router.post(
  '/',
  authorizeRoles(ROLES.CUSTOMER, ROLES.ADMIN),
  validate(createOrderSchema),
  orderController.createOrder
);

router.get(
  '/',
  validate(listOrdersQuerySchema, 'query'),
  orderController.listOrders
);

router.get(
  '/:id',
  validate(idParamSchema, 'params'),
  orderController.getOrder
);

router.patch(
  '/:id/ready',
  authorizeRoles(ROLES.ADMIN),
  validate(idParamSchema, 'params'),
  orderController.markReady
);

router.patch(
  '/:id/pickup',
  authorizeRoles(ROLES.RIDER, ROLES.ADMIN),
  validate(idParamSchema, 'params'),
  orderController.markPickedUp
);

router.patch(
  '/:id/deliver',
  authorizeRoles(ROLES.RIDER, ROLES.ADMIN),
  validate(idParamSchema, 'params'),
  orderController.markDelivered
);

router.patch(
  '/:id/cancel',
  authorizeRoles(ROLES.CUSTOMER, ROLES.ADMIN),
  validate(idParamSchema, 'params'),
  validate(cancelOrderSchema),
  orderController.cancelOrder
);

export default router;
