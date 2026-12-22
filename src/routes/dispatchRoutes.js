import { Router } from 'express';
import * as dispatchController from '../controllers/dispatchController.js';
import { authenticate } from '../middlewares/authMiddleware.js';
import { authorizeRoles } from '../middlewares/roleMiddleware.js';
import { validate } from '../middlewares/validationMiddleware.js';
import { ROLES } from '../utils/constants.js';
import { manualDispatchSchema, orderIdParamSchema } from '../utils/validators.js';

const router = Router();

router.use(authenticate, authorizeRoles(ROLES.ADMIN));

router.get('/queue', dispatchController.getQueueStatus);
router.get('/failed', dispatchController.listFailedJobs);
router.get(
  '/orders/:orderId/assignments',
  validate(orderIdParamSchema, 'params'),
  dispatchController.getOrderAssignmentHistory
);
router.post(
  '/orders/:orderId',
  validate(orderIdParamSchema, 'params'),
  validate(manualDispatchSchema),
  dispatchController.triggerOrderDispatch
);

export default router;
