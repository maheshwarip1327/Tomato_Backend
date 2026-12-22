import Order from '../models/Order.js';
import {
  enqueueOrderDispatch,
  getDispatchQueueStats,
  getFailedDispatchJobs,
} from '../queues/dispatchQueue.js';
import { getOrderAssignments } from '../services/dispatchService.js';
import { AppError } from '../utils/errors.js';
import { ERROR_CODES, ORDER_STATUS } from '../utils/constants.js';
import { sendSuccess } from '../utils/responseHandler.js';

export const triggerOrderDispatch = async (req, res) => {
  const { orderId } = req.params;
  const order = await Order.findById(orderId).lean();
  if (!order) {
    throw new AppError('Order not found', 404, ERROR_CODES.NOT_FOUND);
  }

  if (order.status !== ORDER_STATUS.READY) {
    throw new AppError(
      `Order must be in READY status to dispatch (current: ${order.status})`,
      409,
      ERROR_CODES.INVALID_STATUS_TRANSITION
    );
  }

  const job = await enqueueOrderDispatch(orderId, {
    forceRetry: Boolean(req.body?.forceRetry),
    reason: 'manual_admin_dispatch',
  });

  return sendSuccess(res, 'Dispatch job queued successfully', { orderId, dispatchJob: job }, 202);
};

export const getQueueStatus = async (_req, res) => {
  const stats = await getDispatchQueueStats();
  return sendSuccess(res, 'Dispatch queue status retrieved successfully', stats, 200);
};

export const listFailedJobs = async (_req, res) => {
  const jobs = await getFailedDispatchJobs(0, 50);
  return sendSuccess(res, 'Failed dispatch jobs retrieved successfully', { jobs }, 200);
};

export const getOrderAssignmentHistory = async (req, res) => {
  const assignments = await getOrderAssignments(req.params.orderId);
  return sendSuccess(
    res,
    'Order assignment history retrieved successfully',
    { orderId: req.params.orderId, assignments },
    200
  );
};
