import * as orderService from '../services/orderService.js';
import { sendSuccess } from '../utils/responseHandler.js';

export const createOrder = async (req, res) => {
  const order = await orderService.createOrder(req.user.userId, req.body);
  return sendSuccess(res, 'Order created successfully', { order }, 201);
};

export const listOrders = async (req, res) => {
  const query = req.validatedQuery || req.query;
  const result = await orderService.listOrders(req.user, query);
  return sendSuccess(res, 'Orders retrieved successfully', result, 200);
};

export const getOrder = async (req, res) => {
  const order = await orderService.getOrderById(req.params.id, req.user);
  return sendSuccess(res, 'Order retrieved successfully', { order }, 200);
};

export const markReady = async (req, res) => {
  const result = await orderService.markOrderReady(req.params.id);
  return sendSuccess(
    res,
    'Order marked as READY and queued for asynchronous dispatch',
    result,
    200
  );
};

export const markPickedUp = async (req, res) => {
  const order = await orderService.markOrderPickedUp(req.params.id, req.user);
  return sendSuccess(res, 'Order marked as PICKED_UP', { order }, 200);
};

export const markDelivered = async (req, res) => {
  const result = await orderService.markOrderDelivered(req.params.id, req.user);
  return sendSuccess(res, 'Order delivered successfully and rider capacity released', result, 200);
};

export const cancelOrder = async (req, res) => {
  const reason = req.body?.reason || 'Cancelled by user';
  const result = await orderService.cancelOrder(req.params.id, req.user, reason);
  return sendSuccess(res, 'Order cancelled successfully', result, 200);
};
