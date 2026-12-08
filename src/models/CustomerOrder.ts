import mongoose, { Schema, Document, Types } from 'mongoose';

export const QC_ORDER_STATUS = [
  'PENDING_PAYMENT',
  'PAID',
  'CONFIRMED',
  'DELIVERED',
  'CANCELLED',
  'FAILED',
  'open',
  'assigned',
  'started',
  'in_progress',
  'ongoing',
  'review',
  'arrived',
  'ready',
  'handed_over',
  'completed',
  'cancelled',
] as const;
export type QcOrderStatus = (typeof QC_ORDER_STATUS)[number];

export const QC_PAYMENT_STATUS = ['PENDING', 'PAID', 'FAILED'] as const;
export type QcPaymentStatus = (typeof QC_PAYMENT_STATUS)[number];

/**
 * Seller-driven fulfilment lifecycle, tracked separately from `status`
 * (payment/settlement) so the customer app's reading of `status` is untouched.
 * Set to PENDING_ACCEPT the moment payment is confirmed.
 */
export const QC_FULFILLMENT_STATUS = [
  /**
   * Paid scheduled order waiting for its delivery window.
   * Does not start the accept countdown or partner notify until activated.
   */
  'SCHEDULED',
  'PENDING_ACCEPT',
  'ACCEPTED',
  'PREPARING',
  'READY',
  'HANDED_OVER',
  /** Delivery partner has delivered the order to the customer. Terminal.
   *  Reached only from HANDED_OVER via the partner complete endpoint. */
  'COMPLETED',
  'REJECTED',
  'CANCELLED',
] as const;
export type QcFulfillmentStatus = (typeof QC_FULFILLMENT_STATUS)[number];

/** Customer-selected delivery mode at checkout. */
export const QC_DELIVERY_TYPE = ['EXPRESS', 'SCHEDULED'] as const;
export type QcDeliveryType = (typeof QC_DELIVERY_TYPE)[number];

export const QC_REJECT_REASON = [
  'ITEM_UNAVAILABLE',
  'TOO_BUSY',
  'CLOSING_SOON',
  'CANNOT_DELIVER_AREA',
  'OTHER',
  /** System-set only — the shop didn't accept before `acceptDeadline`. Never
   *  shown in the seller reject sheet. */
  'TIMEOUT',
] as const;
export type QcRejectReason = (typeof QC_REJECT_REASON)[number];


/** A refund issued against this order's payment (Track B timeout, later Track C/E). */
export const QC_REFUND_STATUS = ['PENDING', 'ISSUED', 'FAILED'] as const;
export type QcRefundStatus = (typeof QC_REFUND_STATUS)[number];

export interface IQcOrderRefund {
  amountPaise: number;
  /** Why the refund was issued: 'TIMEOUT' | 'ITEM_UNAVAILABLE' | 'CANCELLED' ... */
  reason: string;
  status: QcRefundStatus;
  razorpayRefundId?: string;
  at: Date;
  note?: string;
}

export interface IQcFulfillmentEvent {
  action: string;
  by: 'seller' | 'system' | 'customer';
  at: Date;
  meta?: Record<string, unknown>;
}

export interface IQcAssignmentAttempt {
  attempt: number;
  partnerId?: Types.ObjectId | string | null;
  partnerUid?: string | null;
  partnerName?: string | null;
  partnerPhone?: string | null;
  assignedAt?: Date;
  status: 'assigned' | 'accepted' | 'rejected' | 'cancelled' | 'unassigned' | 'timed_out';
  cancelledAt?: Date;
  cancellationReason?: string | null;
  rejectedAt?: Date;
  rejectionReason?: string | null;
}

export interface IQcNotifiedCandidate {
  partnerId?: Types.ObjectId | string | null;
  partnerUid?: string | null;
  name: string;
  phone?: string | null;
  vehicleType?: string | null;
  distKm?: number | null;
  distanceKm?: number | null;
  rating?: number | null;
  pushStatus: 'sent' | 'failed' | 'pending';
  pushSentAt?: Date | null;
  pushDeliveryConfirmedAt?: Date | null;
  responseStatus?: 'pending' | 'accepted' | 'rejected' | 'timed_out' | 'declined';
  rejectionReason?: string | null;
  notifiedAt?: Date;
  respondedAt?: Date;
}

export interface IQcOrderItem {
  itemId?: string;
  productSlug: string;
  masterProductId: Types.ObjectId;
  name: string;
  unit: string;
  quantity: number;
  unitPricePaise: number;
  lineTotalPaise: number;
  imageUrl?: string;
  /** Pre-discount unit price when an automatic offer applied to this line. */
  mrpPaise?: number;
  /** Total saved on this line from an automatic offer (paise). */
  savingsPaise?: number;
  /** The AUTOMATIC promotion that discounted this line. */
  offerPromotionId?: Types.ObjectId;
  /** Track E prep checklist — the shopkeeper has collected/packed this line.
   *  Reset to false on start-preparing; all must be true to mark the order ready. */
  preparationChecked?: boolean;
  categorySlug?: string;
  subcategorySlug?: string;
  platformFeePercent?: number;
  platformFeePaise?: number;
  isRemoved?: boolean;
  /** Food product variant selected by customer */
  selectedVariant?: {
    variantId: string;
    variantName: string;
    servingSize?: string;
    servingUnit?: string;
    pricePaise: number;
    mrpPaise?: number;
  };
  /** Food product add-ons selected by customer */
  selectedAddons?: Array<{
    groupId: string;
    groupName: string;
    optionId: string;
    name: string;
    additionalPricePaise: number;
  }>;
}

export interface IQcOrderAddress {
  label?: string;
  line1: string;
  line2?: string;
  city: string;
  state?: string;
  pinCode: string;
  coordinates?: [number, number];
  name?: string;
  phone?: string;
}

export interface IQcAssignedHelper {
  userId?: string;
  profileId?: string;
  name?: string;
  phone?: string;
  role?: string;
  vehicleType?: string;
  assignedAt?: Date;
}

export interface IQcOpsAdmin {
  userId?: string;
  name?: string;
  email?: string;
}

export interface ICustomerOrder extends Document {
  userId: string;
  sellerId?: Types.ObjectId;
  shopName?: string;
  shopCity?: string;
  shopImage?: string;
  shopImageUrl?: string;
  orderNumber: string;
  shopId?: string;
  shopCategory?: string;
  shopSubcategory?: string;
  shopAddress?: string;
  shopArea?: string;
  shopCoordinates?: [number, number];
  status: QcOrderStatus;
  paymentStatus: QcPaymentStatus;
  /** Absent on orders created before the fulfilment feature; set to
   *  PENDING_ACCEPT when payment is confirmed. */
  fulfillmentStatus?: QcFulfillmentStatus;
  /** Set once, when the seller has been sent the new order alert push notification. */
  sellerNotifiedAt?: Date;
  /** Track B — when PENDING_ACCEPT lapses into an auto-reject. Set at payment. */
  acceptDeadline?: Date;
  acceptedAt?: Date;
  /** Track E — when the shopkeeper hit "Start Preparing". */
  preparingStartedAt?: Date;
  /** The shopkeeper's ORIGINAL prep estimate at accept (minutes). Extensions
   *  don't change this — they add to `prepMinutesAdded`. */
  prepMinutes?: number;
  /** Track E — total extra minutes added via "Add time" while preparing. */
  prepMinutesAdded?: number;
  /** acceptedAt + prepMinutes + prepMinutesAdded. Recomputed on each extension. */
  readyBy?: Date;
  /** Track E — set when the order was marked ready. */
  readyAt?: Date;
  /** Track E — true if `readyAt` was after `readyBy` (prep-time SLA breach). */
  prepBreached?: boolean;
  rejectedReason?: QcRejectReason;
  rejectedNote?: string;
  reservationStatus?: 'RESERVED' | 'FINALIZED' | 'RELEASED';
  /** 4-digit code the delivery partner presents at pickup. Seller-facing only. */
  handoverCode?: string;
  fulfillmentEvents: IQcFulfillmentEvent[];
  refunds: IQcOrderRefund[];
  items: IQcOrderItem[];
  address: IQcOrderAddress;
  deliveryInstructions: string[];
  partnerTipPaise: number;
  /** Separate Razorpay tip charges added after the original grocery payment. */
  tipPayments?: Array<{
    tipPaise: number;
    razorpayOrderId: string;
    razorpayPaymentId: string;
    at: Date;
  }>;
  itemTotalPaise: number;
  deliveryFeePaise: number;
  handlingFeePaise: number;
  /** The discount-code the customer applied, if any (uppercase). */
  couponCode?: string;
  couponDiscountPaise: number;
  amountPaise: number;
  assignedTo?: IQcAssignedHelper;
  opsAdmin?: IQcOpsAdmin;
  deadline?: Date;
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
  /** Backend-issued invoice id — set when payment is confirmed (or lazily on first invoice fetch). */
  invoiceNumber?: string;
  invoiceGeneratedAt?: Date;

  // ─── Task Collection Alignment Fields ──────────────────────────────────────
  title?: string;
  description?: string;
  category?: string;
  categorySlug?: string;
  categoryLabel?: string;
  subcategory?: string;

  budget?: {
    amount?: number;
    min?: number;
    max?: number;
    currency: 'INR';
    type?: 'fixed' | 'hourly';
  };
  isNegotiable?: boolean;

  location?: {
    type: 'Point';
    coordinates?: [number, number];
    address?: string;
    city?: string;
    state?: string;
    pinCode?: string;
    country?: string;
    taskArea?: string;
  };

  urgency?: 'low' | 'medium' | 'high' | 'urgent';
  priority?: 'low' | 'normal' | 'high';

  bookingSource?: 'marketplace' | 'book_now' | 'quick_commerce';
  bookingOrderId?: string;
  bookingItemId?: string;

  requesterId?: Types.ObjectId | string;
  requesterUid?: string;

  assigneeId?: Types.ObjectId | string | null;
  assigneeUid?: string | null;
  assignedHelperName?: string | null;
  assignedToName?: string | null;
  assigneeName?: string | null;
  assignedAt?: Date;
  assignmentStatus?: 'pending' | 'assigned' | 'failed';
  assignmentAttempts?: IQcAssignmentAttempt[];
  dispatchNotifiedAt?: Date;
  notifiedPartnerCount?: number;
  notifiedCandidates?: IQcNotifiedCandidate[];
  partnerDispatchClaimedAt?: Date;
  partnerDispatchAttemptedAt?: Date;

  partnerId?: Types.ObjectId | string | null;
  partnerUid?: string | null;
  partnerAcceptedAt?: Date;
  /** Delivery-partner snapshot, captured when the partner scans the pickup QR.
   *  Shown to the seller in the Handover tab; not kept in sync afterwards. */
  partnerName?: string | null;
  partnerPhone?: string | null;

  confirmed?: boolean;
  confirmedAt?: Date | null;
  confirmed_at?: Date | null;

  executionPhase?: 'assigned' | 'on_the_way' | 'arrived';
  executionPhaseUpdatedAt?: Date;
  onTheWayAt?: Date;
  arrivedAt?: Date;

  startOtp?: {
    codeHash: string;
    codePlain?: string;
    requestedAt: Date;
    verifiedAt?: Date;
    attempts: number;
    resendCount: number;
    requestedById?: Types.ObjectId | string;
  };

  startedAt?: Date;
  inProgressAt?: Date;
  reviewAt?: Date;
  /**
   * Customer “Rate your experience” — delivery partner + per-item ratings.
   * Stored on the QC order so product ratings stay order-scoped (not task reviews).
   */
  customerReview?: {
    deliveryPartnerRating: number;
    deliveryPartnerUid?: string | null;
    deliveryPartnerName?: string | null;
    itemRatings: Array<{
      productSlug: string;
      name: string;
      rating: number;
      /** Optional customer comment for this product. */
      description?: string;
    }>;
    submittedAt: Date;
  };
  completionSubmittedAt?: Date;
  completedAt?: Date;
  /** Set once, when the seller has been told the order is COMPLETED. The claim is
   *  atomic so the partner-complete endpoint and the DB change-stream watcher
   *  never both notify for the same order. */
  completionNotifiedAt?: Date;
  /** Set once, when the seller has been told a partner is assigned. The claim is
   *  atomic so multiple change-stream watcher updates or backend instances
   *  never notify more than once for the same order. */
  partnerAssignedNotifiedAt?: Date;
  firstCompletedAt?: Date;
  cancelledAt?: Date;
  cancelledById?: Types.ObjectId | string;
  cancellationReason?: string;

  completionProof?: Array<{
    url: string;
    filename?: string;
    uploadedAt?: Date;
    uploadedBy?: string;
  }>;
  completionStatus?: 'pending_approval' | 'approved' | 'rejected' | 'revision_requested';
  completionNotes?: string;
  completionRejectedReason?: string;
  completionApprovedAt?: Date;
  completionRejectedAt?: Date;

  /** EXPRESS (default) or SCHEDULED. */
  deliveryType?: QcDeliveryType;
  /** QcDeliverySlot _id when deliveryType is SCHEDULED. */
  scheduledSlotId?: Types.ObjectId;
  scheduledDate?: Date;
  /** ISO start of selected window (SCHEDULED) or legacy string. */
  scheduledTimeStart?: string;
  /** ISO end of selected window (SCHEDULED) or legacy string. */
  scheduledTimeEnd?: string;

  isDeletedByCustomer?: boolean;
  deletedByCustomerAt?: Date;
  deletedByCustomerId?: string;
  isDeletedBySupport?: boolean;
  deletedBySupportAt?: Date;
  deletedBySupportId?: string;
  deleteReason?: string;

  createdAt: Date;
  updatedAt: Date;
}

const QcOrderItemSchema = new Schema<IQcOrderItem>(
  {
    itemId: { type: String },
    productSlug: { type: String, required: true },
    masterProductId: { type: Schema.Types.ObjectId, ref: 'MasterProduct', required: true },
    name: { type: String, required: true },
    unit: { type: String, required: true },
    quantity: { type: Number, required: true, min: 1 },
    unitPricePaise: { type: Number, required: true, min: 0 },
    lineTotalPaise: { type: Number, required: true, min: 0 },
    imageUrl: { type: String },
    mrpPaise: { type: Number, min: 0 },
    savingsPaise: { type: Number, min: 0 },
    offerPromotionId: { type: Schema.Types.ObjectId, ref: 'Promotion' },
    preparationChecked: { type: Boolean, default: false },
    categorySlug: { type: String, trim: true },
    subcategorySlug: { type: String, trim: true },
    platformFeePercent: { type: Number, min: 0, max: 100 },
    platformFeePaise: { type: Number, min: 0 },
    isRemoved: { type: Boolean, default: false },
    selectedVariant: { type: Schema.Types.Mixed, default: null },
    selectedAddons: { type: [Schema.Types.Mixed], default: [] },
  },
  { _id: false },
);

const QcOrderAddressSchema = new Schema<IQcOrderAddress>(
  {
    label: String,
    line1: { type: String, required: true },
    line2: String,
    city: { type: String, required: true },
    state: String,
    pinCode: { type: String, required: true },
    coordinates: { type: [Number] },
    name: String,
    phone: String,
  },
  { _id: false },
);

const QcFulfillmentEventSchema = new Schema<IQcFulfillmentEvent>(
  {
    action: { type: String, required: true },
    by: { type: String, enum: ['seller', 'system', 'customer'], required: true },
    at: { type: Date, required: true },
    meta: { type: Schema.Types.Mixed },
  },
  { _id: false },
);

const QcOrderRefundSchema = new Schema<IQcOrderRefund>(
  {
    amountPaise: { type: Number, required: true, min: 0 },
    reason: { type: String, required: true },
    status: { type: String, enum: QC_REFUND_STATUS, default: 'PENDING' },
    razorpayRefundId: { type: String },
    at: { type: Date, required: true },
    note: { type: String, trim: true },
  },
  { _id: false },
);

const CustomerOrderSchema = new Schema<ICustomerOrder>(
  {
    userId: { type: String, required: true, index: true },
    sellerId: { type: Schema.Types.ObjectId, ref: 'Seller', index: true },
    shopName: { type: String, trim: true },
    shopCity: { type: String, trim: true },
    shopImage: { type: String, trim: true },
    shopImageUrl: { type: String, trim: true },
    orderNumber: { type: String, required: true, unique: true },
    status: { type: String, enum: QC_ORDER_STATUS, default: 'PENDING_PAYMENT' },
    paymentStatus: { type: String, enum: QC_PAYMENT_STATUS, default: 'PENDING' },
    fulfillmentStatus: { type: String, enum: QC_FULFILLMENT_STATUS },
    sellerNotifiedAt: { type: Date },
    acceptDeadline: { type: Date },
    acceptedAt: { type: Date },
    preparingStartedAt: { type: Date },
    prepMinutes: { type: Number, min: 1, max: 180 },
    prepMinutesAdded: { type: Number, default: 0, min: 0 },
    readyBy: { type: Date },
    readyAt: { type: Date },
    prepBreached: { type: Boolean },
    rejectedReason: { type: String, enum: QC_REJECT_REASON },
    rejectedNote: { type: String, trim: true },
    reservationStatus: { type: String, enum: ['RESERVED', 'FINALIZED', 'RELEASED'] },
    handoverCode: { type: String },
    fulfillmentEvents: { type: [QcFulfillmentEventSchema], default: [] },
    refunds: { type: [QcOrderRefundSchema], default: [] },
    items: { type: [QcOrderItemSchema], default: [] },
    address: { type: QcOrderAddressSchema, required: true },
    deliveryInstructions: { type: [String], default: [] },
    partnerTipPaise: { type: Number, default: 0, min: 0 },
    tipPayments: {
      type: [
        {
          tipPaise: { type: Number, required: true, min: 1 },
          razorpayOrderId: { type: String, required: true },
          razorpayPaymentId: { type: String, required: true },
          at: { type: Date, required: true },
        },
      ],
      default: [],
    },

    dispatchNotifiedAt: { type: Date },
    notifiedPartnerCount: { type: Number, default: 0 },
    partnerDispatchClaimedAt: { type: Date },
    partnerDispatchAttemptedAt: { type: Date },
    notifiedCandidates: {
      type: [
        {
          partnerId: { type: Schema.Types.Mixed, default: null },
          partnerUid: { type: String, default: null },
          name: { type: String, required: true },
          phone: { type: String, default: null },
          vehicleType: { type: String, default: null },
          distKm: { type: Number, default: null },
          rating: { type: Number, default: 5.0 },
          pushStatus: { type: String, enum: ['sent', 'failed', 'pending'], default: 'sent' },
          pushSentAt: { type: Date, default: null },
          pushDeliveryConfirmedAt: { type: Date, default: null },
          responseStatus: { type: String, enum: ['pending', 'accepted', 'rejected', 'timed_out'], default: 'pending' },
          rejectionReason: { type: String, default: null },
          notifiedAt: { type: Date, default: Date.now },
          respondedAt: { type: Date },
        },
      ],
      default: [],
    },
    itemTotalPaise: { type: Number, required: true, min: 0 },
    deliveryFeePaise: { type: Number, required: true, min: 0 },
    handlingFeePaise: { type: Number, required: true, min: 0 },
    couponCode: { type: String, uppercase: true, trim: true },
    couponDiscountPaise: { type: Number, default: 0, min: 0 },
    amountPaise: { type: Number, required: true, min: 0 },
    shopId: { type: String },
    shopCategory: { type: String },
    shopSubcategory: { type: String },
    shopAddress: { type: String },
    shopArea: { type: String },
    shopCoordinates: { type: [Number], default: undefined },
    assignedTo: {
      userId: String,
      profileId: String,
      name: String,
      phone: String,
      role: String,
      vehicleType: String,
      assignedAt: Date,
    },
    opsAdmin: {
      userId: String,
      name: String,
      email: String,
    },
    deadline: { type: Date },
    razorpayOrderId: { type: String },
    razorpayPaymentId: { type: String },
    invoiceNumber: { type: String, trim: true, sparse: true, unique: true },
    invoiceGeneratedAt: { type: Date },

    // ─── Task Collection Alignment Fields ──────────────────────────────────────
    title: { type: String, trim: true },
    description: { type: String, trim: true },
    category: { type: String, default: 'delivery' },
    categorySlug: { type: String, default: 'delivery_logistics' },
    categoryLabel: { type: String, default: 'Delivery & Logistics' },
    subcategory: { type: String, default: 'quick_commerce_delivery' },

    budget: {
      amount: { type: Number, min: 0 },
      min: { type: Number, min: 0 },
      max: { type: Number, min: 0 },
      currency: { type: String, default: 'INR' },
      type: { type: String, enum: ['fixed', 'hourly'], default: 'fixed' },
    },
    isNegotiable: { type: Boolean, default: false },

    location: {
      type: { type: String, enum: ['Point'], default: 'Point' },
      coordinates: { type: [Number], default: [0, 0] },
      address: String,
      city: String,
      state: String,
      pinCode: String,
      country: { type: String, default: 'India' },
      taskArea: String,
    },

    urgency: { type: String, enum: ['low', 'medium', 'high', 'urgent'], default: 'urgent' },
    priority: { type: String, enum: ['low', 'normal', 'high'], default: 'high' },

    bookingSource: {
      type: String,
      enum: ['marketplace', 'book_now', 'quick_commerce'],
      default: 'quick_commerce',
    },
    bookingOrderId: { type: String, trim: true },
    bookingItemId: { type: String, trim: true },

    requesterId: { type: Schema.Types.ObjectId, ref: 'Profile' },
    requesterUid: { type: String },

    assigneeId: { type: Schema.Types.ObjectId, ref: 'Profile', default: null },
    assigneeUid: { type: String, default: null },
    assignedHelperName: { type: String, default: null },
    assignedToName: { type: String, default: null },
    assigneeName: { type: String, default: null },
    assignedAt: { type: Date },
    assignmentStatus: {
      type: String,
      enum: ['pending', 'assigned', 'failed'],
      default: 'pending',
    },
    assignmentAttempts: {
      type: [
        {
          attempt: { type: Number, required: true },
          partnerId: { type: Schema.Types.Mixed, default: null },
          partnerUid: { type: String, default: null },
          partnerName: { type: String, default: null },
          partnerPhone: { type: String, default: null },
          assignedAt: { type: Date, default: Date.now },
          status: {
            type: String,
            enum: ['assigned', 'accepted', 'rejected', 'cancelled', 'unassigned', 'timed_out'],
            default: 'assigned',
          },
          cancelledAt: { type: Date, default: null },
          cancellationReason: { type: String, default: null },
          rejectedAt: { type: Date, default: null },
          rejectionReason: { type: String, default: null },
        },
      ],
      default: [],
    },

    partnerId: { type: Schema.Types.Mixed, default: null },
    partnerUid: { type: String, default: null },
    partnerAcceptedAt: { type: Date },
    partnerName: { type: String, default: null },
    partnerPhone: { type: String, default: null },

    confirmed: { type: Boolean, default: false },
    confirmedAt: { type: Date, default: null },
    confirmed_at: { type: Date, default: null },

    executionPhase: { type: String, enum: ['assigned', 'on_the_way', 'arrived'] },
    executionPhaseUpdatedAt: { type: Date },
    onTheWayAt: { type: Date },
    arrivedAt: { type: Date },

    startOtp: {
      codeHash: String,
      codePlain: String,
      requestedAt: { type: Date, default: Date.now },
      verifiedAt: Date,
      attempts: { type: Number, default: 0 },
      resendCount: { type: Number, default: 0 },
      requestedById: { type: Schema.Types.ObjectId, ref: 'Profile' },
    },

    startedAt: { type: Date },
    inProgressAt: { type: Date },
    reviewAt: { type: Date },
    customerReview: {
      deliveryPartnerRating: { type: Number, min: 1, max: 5 },
      deliveryPartnerUid: { type: String, default: null },
      deliveryPartnerName: { type: String, default: null },
      itemRatings: [
        {
          productSlug: { type: String, required: true },
          name: { type: String, required: true },
          rating: { type: Number, required: true, min: 1, max: 5 },
          description: { type: String, maxlength: 500, default: '' },
        },
      ],
      submittedAt: { type: Date },
    },
    completionSubmittedAt: { type: Date },
    completedAt: { type: Date },
    completionNotifiedAt: { type: Date },
    partnerAssignedNotifiedAt: { type: Date },
    firstCompletedAt: { type: Date },
    cancelledAt: { type: Date },
    cancelledById: { type: Schema.Types.ObjectId, ref: 'Profile' },
    cancellationReason: { type: String },

    completionProof: [
      {
        url: { type: String, required: true },
        filename: String,
        uploadedAt: { type: Date, default: Date.now },
        uploadedBy: String,
      },
    ],
    completionStatus: {
      type: String,
      enum: ['pending_approval', 'approved', 'rejected', 'revision_requested'],
    },
    completionNotes: String,
    completionRejectedReason: String,
    completionApprovedAt: Date,
    completionRejectedAt: Date,

    deliveryType: {
      type: String,
      enum: QC_DELIVERY_TYPE,
      default: 'EXPRESS',
      index: true,
    },
    scheduledSlotId: {
      type: Schema.Types.ObjectId,
      ref: 'QcDeliverySlot',
      index: true,
    },
    scheduledDate: { type: Date },
    scheduledTimeStart: { type: String },
    scheduledTimeEnd: { type: String },

    isDeletedByCustomer: { type: Boolean, default: false },
    deletedByCustomerAt: { type: Date },
    deletedByCustomerId: { type: String },
    isDeletedBySupport: { type: Boolean, default: false },
    deletedBySupportAt: { type: Date },
    deletedBySupportId: { type: String },
    deleteReason: { type: String },
  },
  { timestamps: true },
);

CustomerOrderSchema.index({ userId: 1, createdAt: -1 });
CustomerOrderSchema.index({ createdAt: -1 });
CustomerOrderSchema.index({ status: 1, createdAt: -1 });
CustomerOrderSchema.index({ fulfillmentStatus: 1, createdAt: -1 });
CustomerOrderSchema.index({ sellerId: 1, createdAt: -1 });
CustomerOrderSchema.index({ sellerId: 1, fulfillmentStatus: 1 });
// Performance: metrics and earnings queries filter by sellerId + paymentStatus + createdAt
CustomerOrderSchema.index({ sellerId: 1, paymentStatus: 1, createdAt: -1 });
// Performance: order list with fulfillmentStatus sort
CustomerOrderSchema.index({ sellerId: 1, fulfillmentStatus: 1, createdAt: -1 });
// Performance: rating aggregation on reviews
CustomerOrderSchema.index({ 'customerReview.itemRatings.productSlug': 1 });
CustomerOrderSchema.index({ sellerId: 1, orderStatus: 1, createdAt: -1 });
CustomerOrderSchema.index({ storeId: 1, orderStatus: 1, createdAt: -1 });
// Track B — the accept-timeout sweep.
CustomerOrderSchema.index({ fulfillmentStatus: 1, acceptDeadline: 1 });
CustomerOrderSchema.index({ partnerId: 1, status: 1 });
CustomerOrderSchema.index({ assigneeId: 1, status: 1 });
CustomerOrderSchema.index({ partnerUid: 1, status: 1 });
CustomerOrderSchema.index({ assigneeUid: 1, status: 1 });
CustomerOrderSchema.index({ deadline: 1, createdAt: -1 });
CustomerOrderSchema.index({ 'address.phone': 1 });

export default mongoose.model<ICustomerOrder>('CustomerOrder', CustomerOrderSchema);
