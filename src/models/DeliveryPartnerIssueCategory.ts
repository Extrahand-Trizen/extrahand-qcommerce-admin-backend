import mongoose, { Document, Schema } from 'mongoose';

export interface IDeliveryPartnerIssueCategory extends Document {
  categoryId: string;
  categoryName: string;
  categoryGroup: string;
  displayOrder: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const DeliveryPartnerIssueCategorySchema = new Schema<IDeliveryPartnerIssueCategory>(
  {
    categoryId: {
      type: String,
      required: true,
      trim: true,
      match: /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/,
    },
    categoryName: { type: String, required: true, trim: true },
    categoryGroup: { type: String, required: true, trim: true },
    displayOrder: { type: Number, required: true, min: 1, max: 16 },
    isActive: { type: Boolean, default: true, index: true },
  },
  { timestamps: true, collection: 'delivery_partner_issue_categories' },
);

DeliveryPartnerIssueCategorySchema.index({ categoryId: 1 }, { unique: true });
DeliveryPartnerIssueCategorySchema.index({ isActive: 1, displayOrder: 1 });

export default mongoose.model<IDeliveryPartnerIssueCategory>(
  'DeliveryPartnerIssueCategory',
  DeliveryPartnerIssueCategorySchema,
);
