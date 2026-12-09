import { createHash } from 'crypto';
import { Types } from 'mongoose';
import CustomerOrder from '../models/CustomerOrder';
import DeliveryPartnerIssue, {
  DeliveryPartnerIssueActivityType,
  DeliveryPartnerIssueStatus,
  IIssueActivity,
  IDeliveryPartnerIssue,
  IIssueEvidence,
} from '../models/DeliveryPartnerIssue';
import DeliveryPartnerIssueCounter from '../models/DeliveryPartnerIssueCounter';
import DeliveryPartnerIssueCategory from '../models/DeliveryPartnerIssueCategory';
import DeliveryPartnerIssueSubcategory from '../models/DeliveryPartnerIssueSubcategory';
import { AppError } from '../utils/response';
import { deleteFile, parseStoredAssetPath, uploadFile, UploadResult } from '../utils/storage';
import {
  DELIVERY_PARTNER_ISSUE_EVIDENCE_SUBDIR,
} from '../utils/minioConfig';
import {
  validateDeliveryPartnerIssueEvidence,
  ValidatedDeliveryPartnerIssueEvidence,
} from '../utils/deliveryPartnerIssueEvidence';
import { resolveReportableDeliveryPartnerAssignment } from '../utils/deliveryPartnerAssignment';
import { validateDeliveryPartnerCategoryId } from './DeliveryPartnerIssueTaxonomyService';

const TICKET_COUNTER_ID = 'delivery_partner_issue_ticket';
const ALLOWED_REQUEST_FIELDS = new Set(['orderId', 'categoryId', 'subcategoryId', 'description']);
const SUBCATEGORY_ID_PATTERN = /^[A-Z]{3}\d{2}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export interface DeliveryPartnerIssueReporter {
  reporterId: string;
  reporterRole: string;
  sellerId: string;
}

export interface DeliveryPartnerIssueTicketResponse {
  ticketId: string;
  status: string;
  orderId: string;
  orderReference: string;
  category: { categoryId: string; categoryName: string; categoryGroup: string };
  subcategory: { subcategoryId: string; subcategoryName: string };
  priority: string;
  evidenceRequirement: string;
  routingTeam: string;
  evidenceCount: number;
  submittedAt: Date;
}

export interface CreateDeliveryPartnerIssueResult {
  ticket: DeliveryPartnerIssueTicketResponse;
  replayed: boolean;
}

export interface DeliveryPartnerIssueActivityResponse {
  type: DeliveryPartnerIssueActivityType;
  at: Date;
  actorRole?: string;
  actorName?: string;
  fromStatus?: DeliveryPartnerIssueStatus;
  toStatus?: DeliveryPartnerIssueStatus;
  remarks?: string;
  actionTaken?: string;
  evidence: Array<Pick<IIssueEvidence, 'type' | 'originalFilename' | 'mimeType' | 'fileSize' | 'uploadedAt'>>;
}

export interface DeliveryPartnerIssueListItem {
  ticketId: string;
  status: DeliveryPartnerIssueStatus;
  orderId: string;
  orderReference: string;
  deliveryPartnerName?: string;
  category: { categoryId: string; categoryName: string; categoryGroup: string };
  subcategory: { subcategoryId: string; subcategoryName: string };
  priority: string;
  evidenceCount: number;
  submittedAt: Date;
  createdAt: Date;
  updatedAt: Date;
  latestActivity?: DeliveryPartnerIssueActivityResponse;
}

export interface DeliveryPartnerIssueDetails extends DeliveryPartnerIssueListItem {
  description: string;
  evidence: Array<Pick<IIssueEvidence, 'type' | 'originalFilename' | 'mimeType' | 'fileSize' | 'uploadedAt'>>;
  activities: DeliveryPartnerIssueActivityResponse[];
}

export interface DeliveryPartnerIssuePage {
  items: DeliveryPartnerIssueListItem[];
  pagination: { page: number; limit: number; total: number; hasMore: boolean };
}

type TicketResponseSource = Pick<
  IDeliveryPartnerIssue,
  | 'ticketId'
  | 'status'
  | 'orderId'
  | 'orderReference'
  | 'categoryId'
  | 'categoryName'
  | 'categoryGroup'
  | 'subcategoryId'
  | 'subcategoryName'
  | 'priority'
  | 'evidenceRequirement'
  | 'routingTeam'
  | 'evidence'
  | 'submittedAt'
>;

interface CreateIssueRequest {
  orderId: string;
  categoryId: string;
  subcategoryId: string;
  description: string;
}

function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 11000;
}

function parseRequestBody(body: unknown): CreateIssueRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError('Request body must be an object', 400);
  }

  const raw = body as Record<string, unknown>;
  const unexpectedField = Object.keys(raw).find((field) => !ALLOWED_REQUEST_FIELDS.has(field));
  if (unexpectedField) {
    throw new AppError(`Unexpected request field: ${unexpectedField}`, 400);
  }

  const orderId = typeof raw.orderId === 'string' ? raw.orderId.trim() : '';
  const categoryId = typeof raw.categoryId === 'string' ? raw.categoryId.trim() : '';
  const subcategoryId = typeof raw.subcategoryId === 'string' ? raw.subcategoryId.trim() : '';
  const description = typeof raw.description === 'string' ? raw.description.trim() : '';

  if (!Types.ObjectId.isValid(orderId)) throw new AppError('Invalid order ID', 400);
  validateDeliveryPartnerCategoryId(categoryId);
  if (!SUBCATEGORY_ID_PATTERN.test(subcategoryId)) throw new AppError('Invalid subcategory ID', 400);
  if (!description || description.length > 2000) {
    throw new AppError('Description must be between 1 and 2000 characters', 400);
  }

  return { orderId, categoryId, subcategoryId, description };
}

function validateIdempotencyKey(value: string | undefined): string {
  const key = value?.trim() || '';
  if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw new AppError('A valid Idempotency-Key header is required', 400);
  }
  return key;
}

function fingerprintRequest(
  request: CreateIssueRequest,
  evidence: ValidatedDeliveryPartnerIssueEvidence[],
  sellerId: string,
): string {
  const fileFingerprints = evidence.map(({ file, type }) => ({
    type,
    filename: file.originalname,
    mimeType: file.mimetype.toLowerCase(),
    size: file.size,
    sha256: createHash('sha256').update(file.buffer).digest('hex'),
  }));
  return createHash('sha256')
    .update(JSON.stringify({ ...request, sellerId, evidence: fileFingerprints }))
    .digest('hex');
}

function toTicketResponse(ticket: TicketResponseSource): DeliveryPartnerIssueTicketResponse {
  return {
    ticketId: ticket.ticketId,
    status: ticket.status,
    orderId: String(ticket.orderId),
    orderReference: ticket.orderReference,
    category: {
      categoryId: ticket.categoryId,
      categoryName: ticket.categoryName,
      categoryGroup: ticket.categoryGroup,
    },
    subcategory: {
      subcategoryId: ticket.subcategoryId,
      subcategoryName: ticket.subcategoryName,
    },
    priority: ticket.priority,
    evidenceRequirement: ticket.evidenceRequirement,
    routingTeam: ticket.routingTeam,
    evidenceCount: ticket.evidence.length,
    submittedAt: ticket.submittedAt,
  };
}

function toEvidenceMetadata(
  evidence: IIssueEvidence[] | undefined,
): DeliveryPartnerIssueDetails['evidence'] {
  return (evidence || []).map(({ type, originalFilename, mimeType, fileSize, uploadedAt }) => ({
    type,
    originalFilename,
    mimeType,
    fileSize,
    uploadedAt,
  }));
}

function toActivityResponse(activity: IIssueActivity): DeliveryPartnerIssueActivityResponse {
  return {
    type: activity.type,
    at: activity.at,
    ...(activity.actorRole ? { actorRole: activity.actorRole } : {}),
    ...(activity.actorName ? { actorName: activity.actorName } : {}),
    ...(activity.fromStatus ? { fromStatus: activity.fromStatus } : {}),
    ...(activity.toStatus ? { toStatus: activity.toStatus } : {}),
    ...(activity.remarks ? { remarks: activity.remarks } : {}),
    ...(activity.actionTaken ? { actionTaken: activity.actionTaken } : {}),
    evidence: toEvidenceMetadata(activity.evidence),
  };
}

function toTicketListItem(
  ticket: Pick<
    IDeliveryPartnerIssue,
    | 'ticketId'
    | 'status'
    | 'orderId'
    | 'orderReference'
    | 'deliveryPartnerName'
    | 'categoryId'
    | 'categoryName'
    | 'categoryGroup'
    | 'subcategoryId'
    | 'subcategoryName'
    | 'priority'
    | 'evidence'
    | 'activities'
    | 'submittedAt'
    | 'createdAt'
    | 'updatedAt'
  >,
): DeliveryPartnerIssueListItem {
  const activities = ticket.activities || [];
  const latestActivity = activities[activities.length - 1];
  return {
    ticketId: ticket.ticketId,
    status: ticket.status,
    orderId: String(ticket.orderId),
    orderReference: ticket.orderReference,
    ...(ticket.deliveryPartnerName ? { deliveryPartnerName: ticket.deliveryPartnerName } : {}),
    category: {
      categoryId: ticket.categoryId,
      categoryName: ticket.categoryName,
      categoryGroup: ticket.categoryGroup,
    },
    subcategory: {
      subcategoryId: ticket.subcategoryId,
      subcategoryName: ticket.subcategoryName,
    },
    priority: ticket.priority,
    evidenceCount: (ticket.evidence || []).length,
    submittedAt: ticket.submittedAt,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    ...(latestActivity ? { latestActivity: toActivityResponse(latestActivity) } : {}),
  };
}

export async function listSellerDeliveryPartnerIssues(
  sellerId: string,
  page: number,
  limit: number,
): Promise<DeliveryPartnerIssuePage> {
  if (!Types.ObjectId.isValid(sellerId)) {
    throw new AppError('Authenticated seller context is invalid', 403);
  }
  const filter = { sellerId: new Types.ObjectId(sellerId) };
  const [tickets, total] = await Promise.all([
    DeliveryPartnerIssue.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    DeliveryPartnerIssue.countDocuments(filter),
  ]);
  return {
    items: tickets.map(toTicketListItem),
    pagination: { page, limit, total, hasMore: page * limit < total },
  };
}

export async function getSellerDeliveryPartnerIssue(
  sellerId: string,
  ticketId: string,
): Promise<DeliveryPartnerIssueDetails> {
  if (!Types.ObjectId.isValid(sellerId)) {
    throw new AppError('Authenticated seller context is invalid', 403);
  }
  const ticket = await DeliveryPartnerIssue.findOne({
    sellerId: new Types.ObjectId(sellerId),
    ticketId: ticketId.trim(),
  }).lean();
  if (!ticket) throw new AppError('Delivery partner issue not found', 404);

  return {
    ...toTicketListItem(ticket),
    description: ticket.description,
    evidence: toEvidenceMetadata(ticket.evidence),
    activities: (ticket.activities || []).map(toActivityResponse),
  };
}

async function nextTicketId(now: Date): Promise<string> {
  let sequence: number | undefined;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const counter = await DeliveryPartnerIssueCounter.findOneAndUpdate(
        { _id: TICKET_COUNTER_ID },
        { $inc: { sequence: 1 } },
        { upsert: true, new: true },
      );
      if (counter) sequence = counter.sequence;
      break;
    } catch (err) {
      if (!isDuplicateKeyError(err) || attempt === 2) throw err;
    }
  }
  if (sequence === undefined) throw new Error('Failed to allocate a delivery partner issue ticket number');
  const date = now.toISOString().slice(0, 10).replace(/-/g, '');
  return `DPI-${date}-${String(sequence).padStart(6, '0')}`;
}

function toEvidenceRecord(
  validated: ValidatedDeliveryPartnerIssueEvidence,
  upload: UploadResult,
): IIssueEvidence {
  const storage = parseStoredAssetPath(upload.url);
  if (!storage) throw new Error('Stored evidence location could not be resolved');

  const storageKey = (storage.objectName || storage.relPath)?.replace(/\\/g, '/');
  if (!storageKey) throw new Error('Stored evidence key is missing');

  return {
    type: validated.type,
    storageProvider: storage.provider,
    ...(storage.bucket ? { bucket: storage.bucket } : {}),
    storageKey,
    originalFilename: upload.fileName,
    mimeType: upload.mimeType,
    fileSize: upload.fileSize,
    uploadedAt: new Date(),
  };
}

async function deleteUploadedEvidence(uploads: UploadResult[]): Promise<void> {
  await Promise.all(uploads.map((upload) => deleteFile(upload.url)));
}

async function findIdempotentTicket(
  sellerId: string,
  idempotencyKey: string,
  requestFingerprint: string,
): Promise<CreateDeliveryPartnerIssueResult | null> {
  const existing = await DeliveryPartnerIssue.findOne({
    sellerId: new Types.ObjectId(sellerId),
    idempotencyKey,
  }).lean();
  if (!existing) return null;
  if (existing.requestFingerprint !== requestFingerprint) {
    throw new AppError('Idempotency-Key was already used with a different request', 409);
  }
  return { ticket: toTicketResponse(existing), replayed: true };
}

export async function createDeliveryPartnerIssue(
  body: unknown,
  files: Express.Multer.File[],
  idempotencyHeader: string | undefined,
  reporter: DeliveryPartnerIssueReporter,
): Promise<CreateDeliveryPartnerIssueResult> {
  if (!reporter.reporterId.trim() || !reporter.reporterRole.trim()) {
    throw new AppError('Authenticated reporter information is missing', 401);
  }
  if (!Types.ObjectId.isValid(reporter.sellerId)) {
    throw new AppError('Authenticated seller context is invalid', 403);
  }

  const request = parseRequestBody(body);
  const idempotencyKey = validateIdempotencyKey(idempotencyHeader);
  const evidence = validateDeliveryPartnerIssueEvidence(files);
  const requestFingerprint = fingerprintRequest(request, evidence, reporter.sellerId);
  const replay = await findIdempotentTicket(reporter.sellerId, idempotencyKey, requestFingerprint);
  if (replay) return replay;

  const order = await CustomerOrder.findById(request.orderId).lean();
  if (!order) throw new AppError('Order not found', 404);
  if (!order.sellerId || String(order.sellerId) !== String(new Types.ObjectId(reporter.sellerId))) {
    throw new AppError('You are not authorised to report an issue for this order', 403);
  }

  const partner = resolveReportableDeliveryPartnerAssignment(order);
  if (!partner) {
    throw new AppError('No delivery partner is associated with this order', 409);
  }

  const category = await DeliveryPartnerIssueCategory.findOne({
    categoryId: request.categoryId,
    isActive: true,
  })
    .select('categoryId categoryName categoryGroup')
    .lean();
  if (!category) throw new AppError('Issue category is invalid or inactive', 400);

  const subcategory = await DeliveryPartnerIssueSubcategory.findOne({
    subcategoryId: request.subcategoryId,
    categoryId: request.categoryId,
    isActive: true,
  })
    .select('subcategoryId categoryId subcategoryName priority evidenceRequirement routingTeam')
    .lean();
  if (!subcategory) throw new AppError('Issue subcategory is invalid, inactive, or outside this category', 400);

  if (subcategory.evidenceRequirement === 'Mandatory' && evidence.length === 0) {
    throw new AppError('Evidence is required for the selected issue subcategory', 400);
  }

  const uploaded: UploadResult[] = [];
  let createdTicket: IDeliveryPartnerIssue | undefined;
  try {
    const evidenceRecords: IIssueEvidence[] = [];
    for (const item of evidence) {
      const upload = await uploadFile(item.file, DELIVERY_PARTNER_ISSUE_EVIDENCE_SUBDIR);
      uploaded.push(upload);
      evidenceRecords.push(toEvidenceRecord(item, upload));
    }

    const submittedAt = new Date();
    const ticketId = await nextTicketId(submittedAt);
    createdTicket = await DeliveryPartnerIssue.create({
      ticketId,
      status: 'NEW',
      orderId: order._id,
      orderReference: order.orderNumber || String(order._id),
      sellerId: order.sellerId,
      storeId: order.shopId || String(order.sellerId),
      orderStatus: String(order.status),
      ...(order.fulfillmentStatus ? { fulfillmentStatus: String(order.fulfillmentStatus) } : {}),
      orderTimeline: (order.fulfillmentEvents || []).slice(-50).map((event) => ({
        action: event.action,
        by: event.by,
        at: event.at,
      })),
      ...(order.dispatchNotifiedAt ? { dispatchNotifiedAt: order.dispatchNotifiedAt } : {}),
      ...(order.assignmentStatus ? { assignmentStatus: order.assignmentStatus } : {}),
      ...(partner.assignmentReference ? { assignmentReference: partner.assignmentReference } : {}),
      deliveryPartnerId: partner.deliveryPartnerId,
      ...(partner.deliveryPartnerUid ? { deliveryPartnerUid: partner.deliveryPartnerUid } : {}),
      ...(partner.deliveryPartnerName ? { deliveryPartnerName: partner.deliveryPartnerName } : {}),
      reporterId: reporter.reporterId,
      reporterRole: reporter.reporterRole,
      categoryId: category.categoryId,
      categoryName: category.categoryName,
      categoryGroup: category.categoryGroup,
      subcategoryId: subcategory.subcategoryId,
      subcategoryName: subcategory.subcategoryName,
      priority: subcategory.priority,
      evidenceRequirement: subcategory.evidenceRequirement,
      routingTeam: subcategory.routingTeam,
      description: request.description,
      evidence: evidenceRecords,
      activities: [{
        type: 'TICKET_CREATED',
        at: submittedAt,
        actorId: reporter.reporterId,
        actorRole: reporter.reporterRole,
        toStatus: 'NEW',
      }],
      idempotencyKey,
      requestFingerprint,
      submittedAt,
    });

  } catch (err) {
    if (isDuplicateKeyError(err)) {
      let replay: CreateDeliveryPartnerIssueResult | null = null;
      try {
        replay = await findIdempotentTicket(reporter.sellerId, idempotencyKey, requestFingerprint);
      } finally {
        await deleteUploadedEvidence(uploaded);
      }
      if (replay) return replay;
    } else {
      await deleteUploadedEvidence(uploaded);
    }
    throw err;
  }

  if (!createdTicket) throw new Error('Ticket was not persisted');
  return { ticket: toTicketResponse(createdTicket), replayed: false };
}
