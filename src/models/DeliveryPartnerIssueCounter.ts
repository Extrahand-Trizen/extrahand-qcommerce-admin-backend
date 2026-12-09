import mongoose, { Schema } from 'mongoose';

export interface IDeliveryPartnerIssueCounter {
  _id: string;
  sequence: number;
}

const DeliveryPartnerIssueCounterSchema = new Schema<IDeliveryPartnerIssueCounter>(
  {
    _id: { type: String, required: true },
    sequence: { type: Number, required: true, min: 0 },
  },
  { versionKey: false, collection: 'delivery_partner_issue_counters' },
);

export default mongoose.model<IDeliveryPartnerIssueCounter>(
  'DeliveryPartnerIssueCounter',
  DeliveryPartnerIssueCounterSchema,
);
