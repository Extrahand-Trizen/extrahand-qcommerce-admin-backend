import mongoose, { Document, Schema } from 'mongoose';

export interface OrderEmailAttemptDocument extends Document {
  orderId: string;
  orderNumber: string;
  status: 'sent' | 'partial' | 'failed' | 'skipped';
  recipients: string[];
  sentRecipients: string[];
  failedRecipients: string[];
  lastAttemptAt: Date;
  error?: string;
  updatedAt: Date;
  createdAt: Date;
}

const OrderEmailAttemptSchema = new Schema<OrderEmailAttemptDocument>(
  {
    orderId: { type: String, required: true, unique: true },
    orderNumber: { type: String, required: true },
    status: { type: String, enum: ['sent', 'partial', 'failed', 'skipped'], required: true },
    recipients: { type: [String], default: [] },
    sentRecipients: { type: [String], default: [] },
    failedRecipients: { type: [String], default: [] },
    lastAttemptAt: { type: Date, required: true, default: Date.now },
    error: { type: String },
  },
  { timestamps: true }
);

export const OrderEmailAttempt = mongoose.model<OrderEmailAttemptDocument>(
  'OrderEmailAttempt',
  OrderEmailAttemptSchema
);

export default OrderEmailAttempt;
