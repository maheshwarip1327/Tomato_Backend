import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import { rateLimit } from 'express-rate-limit';

import healthRoutes from './routes/healthRoutes.js';
import authRoutes from './routes/authRoutes.js';
import orderRoutes from './routes/orderRoutes.js';
import riderRoutes from './routes/riderRoutes.js';
import dispatchRoutes from './routes/dispatchRoutes.js';
import trackingRoutes from './routes/trackingRoutes.js';
import { notFound, errorHandler } from './middlewares/errorMiddleware.js';
import logger from './utils/logger.js';
import { ERROR_CODES } from './utils/constants.js';

const app = express();

app.set('trust proxy', 1);

// Security middleware
app.use(helmet());

const corsOrigin = process.env.CORS_ORIGIN || '*';
app.use(
  cors({
    origin: corsOrigin === '*' ? '*' : corsOrigin.split(',').map((s) => s.trim()),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  })
);

// HTTP request logging (piped to Winston)
if (process.env.NODE_ENV !== 'test') {
  app.use(morgan('combined', { stream: logger.stream }));
}

// Body parsers
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Rate limiters (disabled during automated tests)
const isTest = process.env.NODE_ENV === 'test';
const rateLimitHandler = (_req, res) => {
  res.status(429).json({
    success: false,
    message: 'Too many requests. Please slow down and retry later.',
    error: ERROR_CODES.RATE_LIMIT_EXCEEDED,
  });
};

const apiLimiter = rateLimit({
  windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000,
  max: Number(process.env.RATE_LIMIT_MAX_REQUESTS) || 300,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => isTest,
  handler: rateLimitHandler,
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.AUTH_RATE_LIMIT_MAX_REQUESTS) || 30,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => isTest,
  handler: rateLimitHandler,
});

const locationLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.LOCATION_RATE_LIMIT_MAX_REQUESTS) || 120,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => isTest,
  handler: rateLimitHandler,
});

// Routes
app.use('/api', healthRoutes);
app.use('/api/auth', authLimiter, authRoutes);
app.use('/api/riders/location', locationLimiter);
app.use('/api/riders', apiLimiter, riderRoutes);
app.use('/api/orders', apiLimiter, orderRoutes);
app.use('/api/dispatch', apiLimiter, dispatchRoutes);
app.use('/api/tracking', apiLimiter, trackingRoutes);

// Centralized 404 & error handlers
app.use(notFound);
app.use(errorHandler);

export default app;
