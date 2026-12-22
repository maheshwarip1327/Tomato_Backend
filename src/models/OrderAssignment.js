import mongoose from 'mongoose';
import { ACTIVE_ASSIGNMENT_STATUSES, ASSIGNMENT_STATUS } from '../utils/constants.js';

const orderAssignmentSchema = new mongoose.Schema(
  {
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Order',
      required: [true, 'Order reference is required'],
    },
    riderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Rider',
      required: [true, 'Rider reference is required'],
    },
    assignedAt: {
      type: Date,
      default: Date.now,
    },
    acceptedAt: {
      type: Date,
      default: null,
    },
    rejectedAt: {
      type: Date,
      default: null,
    },
    completedAt: {
      type: Date,
      default: null,
    },
    cancelledAt: {
      type: Date,
      default: null,
    },
    distanceKm: {
      type: Number,
      default: null,
      min: [0, 'Distance cannot be negative'],
    },
    rejectionReason: {
      type: String,
      trim: true,
      default: null,
    },
    status: {
      type: String,
      enum: {
        values: Object.values(ASSIGNMENT_STATUS),
        message: 'Invalid assignment status',
      },
      default: ASSIGNMENT_STATUS.PENDING,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc, ret) => {
        delete ret.__v;
        return ret;
      },
    },
  }
);

orderAssignmentSchema.index({ orderId: 1, createdAt: -1 });
orderAssignmentSchema.index({ riderId: 1, status: 1 });
orderAssignmentSchema.index({ orderId: 1, status: 1 });

// Partial unique index — guarantees at the database level that an order
// can NEVER have more than one active (PENDING or ACCEPTED) assignment.
orderAssignmentSchema.index(
  { orderId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: [...ACTIVE_ASSIGNMENT_STATUSES] } },
    name: 'unique_active_assignment_per_order',
  }
);

const OrderAssignment = mongoose.model('OrderAssignment', orderAssignmentSchema);
export default OrderAssignment;
