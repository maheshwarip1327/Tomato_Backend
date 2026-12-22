import * as authService from '../services/authService.js';
import { sendSuccess } from '../utils/responseHandler.js';

export const register = async (req, res) => {
  const result = await authService.registerUser(req.body);
  return sendSuccess(res, 'User registered successfully', result, 201);
};

export const login = async (req, res) => {
  const result = await authService.loginUser(req.body);
  return sendSuccess(res, 'Login successful', result, 200);
};

export const getProfile = async (req, res) => {
  const profile = await authService.getUserProfile(req.user.userId);
  return sendSuccess(res, 'Profile retrieved successfully', profile, 200);
};

export const updateProfile = async (req, res) => {
  const user = await authService.updateUserProfile(req.user.userId, req.body);
  return sendSuccess(res, 'Profile updated successfully', { user }, 200);
};
