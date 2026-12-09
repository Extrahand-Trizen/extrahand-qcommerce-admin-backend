import mongoose, { Document, Schema } from 'mongoose';
import DeliveryPartnerIssueCategory from './DeliveryPartnerIssueCategory';

export const DELIVERY_PARTNER_ISSUE_PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const;
export const DELIVERY_PARTNER_ISSUE_EVIDENCE_REQUIREMENTS = ['Mandatory', 'Optional'] as const;

export interface IDeliveryPartnerIssueSubcategory extends Document {
  subcategoryId: string;
  categoryId: string;
  subcategoryName: string;
  priority: (typeof DELIVERY_PARTNER_ISSUE_PRIORITIES)[number];
  evidenceRequirement: (typeof DELIVERY_PARTNER_ISSUE_EVIDENCE_REQUIREMENTS)[number];
  routingTeam: string;
  displayOrder: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const DeliveryPartnerIssueSubcategorySchema = new Schema<IDeliveryPartnerIssueSubcategory>(
  {
    subcategoryId: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      match: /^[A-Z]{3}\d{2}$/,
    },
    categoryId: {
      type: String,
      required: true,
      trim: true,
      ref: 'DeliveryPartnerIssueCategory',
      validate: {
        validator: async (categoryId: string) =>
          Boolean(await DeliveryPartnerIssueCategory.exists({ categoryId })),
        message: 'Unknown delivery partner issue category',
      },
    },
    subcategoryName: { type: String, required: true, trim: true },
    priority: { type: String, required: true, enum: DELIVERY_PARTNER_ISSUE_PRIORITIES },
    evidenceRequirement: {
      type: String,
      required: true,
      enum: DELIVERY_PARTNER_ISSUE_EVIDENCE_REQUIREMENTS,
    },
    routingTeam: { type: String, required: true, trim: true },
    displayOrder: { type: Number, required: true, min: 1 },
    isActive: { type: Boolean, default: true, index: true },
  },
  { timestamps: true, collection: 'delivery_partner_issue_subcategories' },
);

DeliveryPartnerIssueSubcategorySchema.index({ subcategoryId: 1 }, { unique: true });
DeliveryPartnerIssueSubcategorySchema.index({ categoryId: 1, isActive: 1, displayOrder: 1 });

export default mongoose.model<IDeliveryPartnerIssueSubcategory>(
  'DeliveryPartnerIssueSubcategory',
  DeliveryPartnerIssueSubcategorySchema,
);
