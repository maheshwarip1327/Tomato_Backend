import { Router } from 'express';
import * as riderController from '../controllers/riderController.js';
import { authenticate } from '../middlewares/authMiddleware.js';
import { authorizeRoles } from '../middlewares/roleMiddleware.js';
import { validate } from '../middlewares/validationMiddleware.js';
import { ROLES } from '../utils/constants.js';
import {
  idParamSchema,
  listRidersQuerySchema,
  locationHistoryQuerySchema,
  locationUpdateSchema,
  rejectAssignmentSchema,
  updateAvailabilitySchema,
} from '../utils/validators.js';

const router = Router();

router.use(authenticate);

router.get(
  '/',
  authorizeRoles(ROLES.ADMIN),
  validate(listRidersQuerySchema, 'query'),
  riderController.listRiders
);

router.get(
  '/me',
  authorizeRoles(ROLES.RIDER),
  riderController.getMyRiderProfile
);

router.post(
  '/location',
  authorizeRoles(ROLES.RIDER),
  validate(locationUpdateSchema),
  riderController.updateLocation
);

router.patch(
  '/availability',
  authorizeRoles(ROLES.RIDER),
  validate(updateAvailabilitySchema),
  riderController.updateAvailability
);

router.post(
  '/assignments/:id/accept',
  authorizeRoles(ROLES.RIDER),
  validate(idParamSchema, 'params'),
  riderController.acceptAssignment
);

router.post(
  '/assignments/:id/reject',
  authorizeRoles(ROLES.RIDER),
  validate(idParamSchema, 'params'),
  validate(rejectAssignmentSchema),
  riderController.rejectAssignment
);

router.get(
  '/:id/history',
  authorizeRoles(ROLES.RIDER, ROLES.ADMIN),
  validate(idParamSchema, 'params'),
  validate(locationHistoryQuerySchema, 'query'),
  riderController.getRiderHistory
);

export default router;
