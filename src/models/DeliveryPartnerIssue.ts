import mongoose, { Document, Schema, Types } from 'mongoose';
import {
  DELIVERY_PARTNER_ISSUE_EVIDENCE_REQUIREMENTS,
  DELIVERY_PARTNER_ISSUE_PRIORITIES,
} from './DeliveryPartnerIssueSubcategory';

export const DELIVERY_PARTNER_ISSUE_STATUSES = [
  'NEW',
  'ASSIGNED',
  'IN_PROGRESS',
  'WAITING_FOR_SELLER',
  'WAITING_FOR_PARTNER',
  'ESCALATED',
  'RESOLVED',
  'CLOSED',
  'REOPENED',
] as const;

export const DELIVERY_PARTNER_ISSUE_EVIDENCE_TYPES = ['PHOTO', 'VIDEO', 'VOICE_NOTE'] as const;
export const DELIVERY_PARTNER_ISSUE_ACTIVITY_TYPES = [
  'TICKET_CREATED',
  'STATUS_CHANGED',
  'SUPPORT_RESPONSE',
  'ADDITIONAL_INFO_REQUESTED',
  'SELLER_RESPONSE',
  'RESOLUTION_RECORDED',
] as const;

export type DeliveryPartnerIssueStatus = (typeof DELIVERY_PARTNER_ISSUE_STATUSES)[number];
export type DeliveryPartnerIssueActivityType = (typeof DELIVERY_PARTNER_ISSUE_ACTIVITY_TYPES)[number];

export interface IIssueEvidence {
  type: (typeof DELIVERY_PARTNER_ISSUE_EVIDENCE_TYPES)[number];
  storageProvider: 'minio' | 'local';
  bucket?: string;
  storageKey: string;
  originalFilename: string;
  mimeType: string;
  fileSize: number;
  uploadedAt: Date;
}

export interface IIssueActivity {
  type: DeliveryPartnerIssueActivityType;
  at: Date;
  actorId?: string;
  actorRole?: string;
  actorName?: string;
  fromStatus?: DeliveryPartnerIssueStatus;
  toStatus?: DeliveryPartnerIssueStatus;
  remarks?: string;
  actionTaken?: string;
  evidence?: IIssueEvidence[];
}

export interface IDeliveryPartnerIssue extends Document {
  ticketId: string;
  status: DeliveryPartnerIssueStatus;
  orderId: Types.ObjectId;
  orderReference: string;
  sellerId: Types.ObjectId;
  storeId: string;
  orderStatus: string;
  fulfillmentStatus?: string;
  orderTimeline: Array<{ action: string; by: string; at: Date }>;
  dispatchNotifiedAt?: Date;
  assignmentStatus?: string;
  assignmentReference?: { attempt?: number; status: string; assignedAt?: Date };
  deliveryPartnerId: string;
  deliveryPartnerUid?: string;
  deliveryPartnerName?: string;
  reporterId: string;
  reporterRole: string;
  categoryId: string;
  categoryName: string;
  categoryGroup: string;
  subcategoryId: string;
  subcategoryName: string;
  priority: (typeof DELIVERY_PARTNER_ISSUE_PRIORITIES)[number];
  evidenceRequirement: (typeof DELIVERY_PARTNER_ISSUE_EVIDENCE_REQUIREMENTS)[number];
  routingTeam: string;
  description: string;
  evidence: IIssueEvidence[];
  activities: IIssueActivity[];
  idempotencyKey: string;
  requestFingerprint: string;
  submittedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const IssueTimelineEventSchema = new Schema(
  {
    action: { type: String, required: true },
    by: { type: String, required: true },
    at: { type: Date, required: true },
  },
  { _id: false },
);

const AssignmentReferenceSchema = new Schema(
  {
    attempt: { type: Number },
    status: { type: String, required: true },
    assignedAt: { type: Date },
  },
  { _id: false },
);

const IssueEvidenceSchema = new Schema<IIssueEvidence>(
  {
    type: { type: String, enum: DELIVERY_PARTNER_ISSUE_EVIDENCE_TYPES, required: true },
    storageProvider: { type: String, enum: ['minio', 'local'], required: true },
    bucket: { type: String },
    storageKey: { type: String, required: true },
    originalFilename: { type: String, required: true, trim: true },
    mimeType: { type: String, required: true, trim: true },
    fileSize: { type: Number, required: true, min: 1, max: 25 * 1024 * 1024 },
    uploadedAt: { type: Date, required: true },
  },
  { _id: false },
);

const IssueActivitySchema = new Schema<IIssueActivity>(
  {
    type: { type: String, enum: DELIVERY_PARTNER_ISSUE_ACTIVITY_TYPES, required: true },
    at: { type: Date, required: true },
    actorId: { type: String, trim: true },
    actorRole: { type: String, trim: true },
    actorName: { type: String, trim: true },
    fromStatus: { type: String, enum: DELIVERY_PARTNER_ISSUE_STATUSES },
    toStatus: { type: String, enum: DELIVERY_PARTNER_ISSUE_STATUSES },
    remarks: { type: String, trim: true, maxlength: 4000 },
    actionTaken: { type: String, trim: true, maxlength: 2000 },
    evidence: { type: [IssueEvidenceSchema], default: undefined },
  },
  { _id: false },
);

const DeliveryPartnerIssueSchema = new Schema<IDeliveryPartnerIssue>(
  {
    ticketId: { type: String, required: true, unique: true, trim: true },
    status: { type: String, enum: DELIVERY_PARTNER_ISSUE_STATUSES, default: 'NEW', required: true },
    orderId: { type: Schema.Types.ObjectId, ref: 'CustomerOrder', required: true, index: true },
    orderReference: { type: String, required: true, trim: true },
    sellerId: { type: Schema.Types.ObjectId, ref: 'Seller', required: true, index: true },
    storeId: { type: String, required: true, trim: true },
    orderStatus: { type: String, required: true },
    fulfillmentStatus: { type: String },
    orderTimeline: { type: [IssueTimelineEventSchema], default: [] },
    dispatchNotifiedAt: { type: Date },
    assignmentStatus: { type: String },
    assignmentReference: { type: AssignmentReferenceSchema },
    deliveryPartnerId: { type: String, required: true, trim: true },
    deliveryPartnerUid: { type: String, trim: true },
    deliveryPartnerName: { type: String, trim: true },
    reporterId: { type: String, required: true, trim: true },
    reporterRole: { type: String, required: true, trim: true },
    categoryId: { type: String, required: true, trim: true },
    categoryName: { type: String, required: true, trim: true },
    categoryGroup: { type: String, required: true, trim: true },
    subcategoryId: { type: String, required: true, trim: true },
    subcategoryName: { type: String, required: true, trim: true },
    priority: { type: String, enum: DELIVERY_PARTNER_ISSUE_PRIORITIES, required: true },
    evidenceRequirement: {
      type: String,
      enum: DELIVERY_PARTNER_ISSUE_EVIDENCE_REQUIREMENTS,
      required: true,
    },
    routingTeam: { type: String, required: true, trim: true },
    description: { type: String, required: true, trim: true, minlength: 1, maxlength: 2000 },
    evidence: { type: [IssueEvidenceSchema], default: [] },
    activities: { type: [IssueActivitySchema], default: [] },
    idempotencyKey: { type: String, required: true, trim: true, maxlength: 128 },
    requestFingerprint: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
    submittedAt: { type: Date, required: true },
  },
  { timestamps: true, collection: 'delivery_partner_issues' },
);

DeliveryPartnerIssueSchema.index({ sellerId: 1, idempotencyKey: 1 }, { unique: true });
DeliveryPartnerIssueSchema.index({ sellerId: 1, createdAt: -1 });
DeliveryPartnerIssueSchema.index({ orderId: 1, createdAt: -1 });
DeliveryPartnerIssueSchema.index({ deliveryPartnerId: 1, createdAt: -1 });
DeliveryPartnerIssueSchema.index({ status: 1, priority: 1, createdAt: -1 });

export default mongoose.model<IDeliveryPartnerIssue>('DeliveryPartnerIssue', DeliveryPartnerIssueSchema);
