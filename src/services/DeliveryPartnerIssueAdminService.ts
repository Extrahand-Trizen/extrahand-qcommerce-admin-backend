import fs from 'fs';
import path from 'path';
import { PipelineStage, Types } from 'mongoose';
import CustomerOrder from '../models/CustomerOrder';
import DeliveryPartnerIssue, {
  DELIVERY_PARTNER_ISSUE_STATUSES,
  IDeliveryPartnerIssue,
  IIssueActivity,
  IIssueEvidence,
} from '../models/DeliveryPartnerIssue';
import { DELIVERY_PARTNER_ISSUE_PRIORITIES } from '../models/DeliveryPartnerIssueSubcategory';
import Seller from '../models/Seller';
import { ScopedAdminActor, SellerAssignmentService } from './SellerAssignmentService';
import { AppError } from '../utils/response';
import {
  DELIVERY_PARTNER_ISSUE_EVIDENCE_SUBDIR,
  getBucketForSubdir,
  isPrivateBucket,
} from '../utils/minioConfig';
import { LOCAL_UPLOAD_DIR } from '../utils/storage';
import { getDeliveryPartnerIssueEvidenceType } from '../utils/deliveryPartnerIssueEvidence';

const TICKET_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const FILTER_VALUE_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const SORT_FIELDS = ['createdAt', 'updatedAt', 'status', 'priority', 'ticketId'] as const;
const MAX_LIMIT = 100;
const QUERY_FIELDS = new Set([
  'page',
  'limit',
  'search',
  'status',
  'categoryId',
  'subcategoryId',
  'priority',
  'dateFrom',
  'dateTo',
  'sortBy',
  'sortOrder',
]);

export interface DeliveryPartnerIssueAdminQuery {
  page: number;
  limit: number;
  search?: string;
  status?: (typeof DELIVERY_PARTNER_ISSUE_STATUSES)[number];
  categoryId?: string;
  subcategoryId?: string;
  priority?: (typeof DELIVERY_PARTNER_ISSUE_PRIORITIES)[number];
  dateFrom?: string;
  dateTo?: string;
  sortBy?: (typeof SORT_FIELDS)[number];
  sortOrder?: 'asc' | 'desc';
}

export interface DeliveryPartnerIssueAdminListItem {
  ticketId: string;
  orderId: string;
  orderReference: string;
  sellerId: string;
  sellerName?: string;
  storeName?: string;
  deliveryPartnerId: string;
  deliveryPartnerName?: string;
  category: { categoryId: string; categoryName: string };
  subcategory: { subcategoryId: string; subcategoryName: string };
  priority: string;
  status: string;
  evidenceCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface DeliveryPartnerIssueAdminPage {
  items: DeliveryPartnerIssueAdminListItem[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}

export interface DeliveryPartnerIssueAdminEvidence {
  type: IIssueEvidence['type'];
  originalFilename: string;
  mimeType: string;
  fileSize: number;
  uploadedAt: Date;
  evidenceIndex: number;
  activityIndex?: number;
}

export interface DeliveryPartnerIssueAdminActivity {
  type: IIssueActivity['type'];
  at: Date;
  actorRole?: string;
  actorName?: string;
  fromStatus?: string;
  toStatus?: string;
  remarks?: string;
  actionTaken?: string;
  evidence: DeliveryPartnerIssueAdminEvidence[];
}

function parseEnum<T extends string>(value: unknown, values: readonly T[], field: string): T | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !values.includes(value as T)) {
    throw new AppError(`Invalid ${field}`, 400);
  }
  return value as T;
}

function parseFilterValue(value: unknown, field: string): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !FILTER_VALUE_PATTERN.test(value)) {
    throw new AppError(`Invalid ${field}`, 400);
  }
  return value;
}

function parseDate(value: unknown, field: string, inclusiveEnd = false): Date | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new AppError(`${field} must use YYYY-MM-DD`, 400);
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new AppError(`Invalid ${field}`, 400);
  }
  if (inclusiveEnd) parsed.setUTCDate(parsed.getUTCDate() + 1);
  return parsed;
}

function parseBoundedInteger(value: unknown, field: string, fallback: number, maximum: number): number {
  if (value === undefined || value === '') return fallback;
  const parsed = typeof value === 'string' ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new AppError(`${field} must be an integer between 1 and ${maximum}`, 400);
  }
  return parsed;
}

export function parseDeliveryPartnerIssueAdminQuery(
  query: Record<string, unknown>,
): DeliveryPartnerIssueAdminQuery {
  const unexpectedField = Object.keys(query).find((field) => !QUERY_FIELDS.has(field));
  if (unexpectedField) throw new AppError(`Unexpected query parameter: ${unexpectedField}`, 400);

  const page = parseBoundedInteger(query.page, 'page', 1, 1_000_000);
  const limit = parseBoundedInteger(query.limit, 'limit', 20, MAX_LIMIT);
  const search = typeof query.search === 'string' ? query.search.trim() : '';
  if (query.search !== undefined && typeof query.search !== 'string') {
    throw new AppError('Invalid search', 400);
  }
  if (search.length > 100) throw new AppError('Search must be 100 characters or fewer', 400);
  const dateFrom = parseDate(query.dateFrom, 'dateFrom');
  const dateToExclusive = parseDate(query.dateTo, 'dateTo', true);
  if (dateFrom && dateToExclusive && dateFrom >= dateToExclusive) {
    throw new AppError('dateFrom must be on or before dateTo', 400);
  }

  const status = parseEnum(query.status, DELIVERY_PARTNER_ISSUE_STATUSES, 'status');
  const categoryId = parseFilterValue(query.categoryId, 'categoryId');
  const subcategoryId = parseFilterValue(query.subcategoryId, 'subcategoryId');
  const priority = parseEnum(query.priority, DELIVERY_PARTNER_ISSUE_PRIORITIES, 'priority');
  const sortBy = parseEnum(query.sortBy, SORT_FIELDS, 'sortBy');
  const sortOrder = parseEnum(query.sortOrder, ['asc', 'desc'] as const, 'sortOrder');
  return {
    page,
    limit,
    ...(search ? { search } : {}),
    ...(status ? { status } : {}),
    ...(categoryId ? { categoryId } : {}),
    ...(subcategoryId ? { subcategoryId } : {}),
    ...(priority ? { priority } : {}),
    ...(dateFrom ? { dateFrom: dateFrom.toISOString().slice(0, 10) } : {}),
    ...(dateToExclusive ? { dateTo: new Date(dateToExclusive.getTime() - 1).toISOString().slice(0, 10) } : {}),
    ...(sortBy ? { sortBy } : {}),
    ...(sortOrder ? { sortOrder } : {}),
  };
}

function parseDateRange(query: Pick<DeliveryPartnerIssueAdminQuery, 'dateFrom' | 'dateTo'>) {
  const from = parseDate(query.dateFrom, 'dateFrom');
  const toExclusive = parseDate(query.dateTo, 'dateTo', true);
  return { from, toExclusive };
}

function issueMatch(query: DeliveryPartnerIssueAdminQuery): Record<string, unknown> {
  const match: Record<string, unknown> = {};
  if (query.status) match.status = query.status;
  if (query.categoryId) match.categoryId = query.categoryId;
  if (query.subcategoryId) match.subcategoryId = query.subcategoryId;
  if (query.priority) match.priority = query.priority;

  const { from, toExclusive } = parseDateRange(query);
  if (from || toExclusive) {
    match.createdAt = {
      ...(from ? { $gte: from } : {}),
      ...(toExclusive ? { $lt: toExclusive } : {}),
    };
  }
  return match;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scopeSellerAdmin(actor?: ScopedAdminActor): Types.ObjectId | null {
  return SellerAssignmentService.getScopedAdminObjectId(actor);
}

export function buildDeliveryPartnerIssueAdminListPipeline(
  query: DeliveryPartnerIssueAdminQuery,
  actor?: ScopedAdminActor,
): PipelineStage[] {
  const scopeId = scopeSellerAdmin(actor);
  const pipeline: PipelineStage[] = [
    { $match: issueMatch(query) },
    {
      $lookup: {
        from: Seller.collection.name,
        localField: 'sellerId',
        foreignField: '_id',
        as: '_seller',
      },
    },
    { $unwind: { path: '$_seller', preserveNullAndEmptyArrays: true } },
  ];
  if (scopeId) pipeline.push({ $match: { '_seller.assignedAdminId': scopeId } });
  pipeline.push(
    {
      $lookup: {
        from: CustomerOrder.collection.name,
        localField: 'orderId',
        foreignField: '_id',
        as: '_order',
      },
    },
    { $unwind: { path: '$_order', preserveNullAndEmptyArrays: true } },
    {
      $addFields: {
        _orderIdString: { $toString: '$orderId' },
        _sellerIdString: { $toString: '$sellerId' },
      },
    },
  );
  if (query.search) {
    const regex = new RegExp(escapeRegex(query.search), 'i');
    pipeline.push({
      $match: {
        $or: [
          { ticketId: regex },
          { orderReference: regex },
          { _orderIdString: regex },
          { _sellerIdString: regex },
          { storeId: regex },
          { '_seller.fullName': regex },
          { '_order.shopName': regex },
          { '_order.orderNumber': regex },
        ],
      },
    });
  }

  const direction = query.sortOrder === 'asc' ? 1 : -1;
  const sortField = query.sortBy || 'createdAt';
  const totalPipeline: PipelineStage.FacetPipelineStage[] = [{ $count: 'value' }];
  const rowsPipeline: PipelineStage.FacetPipelineStage[] = [
    { $sort: { [sortField]: direction, _id: direction } },
    { $skip: (query.page - 1) * query.limit },
    { $limit: query.limit },
    {
      $project: {
        _id: 0,
        ticketId: 1,
        orderId: { $toString: '$orderId' },
        orderReference: 1,
        sellerId: { $toString: '$sellerId' },
        sellerName: '$_seller.fullName',
        storeName: '$_order.shopName',
        deliveryPartnerId: 1,
        deliveryPartnerName: 1,
        category: { categoryId: '$categoryId', categoryName: '$categoryName' },
        subcategory: { subcategoryId: '$subcategoryId', subcategoryName: '$subcategoryName' },
        priority: 1,
        status: 1,
        evidenceCount: { $size: { $ifNull: ['$evidence', []] } },
        createdAt: 1,
        updatedAt: 1,
      },
    },
  ];
  pipeline.push({ $facet: { items: rowsPipeline, total: totalPipeline } });
  return pipeline;
}

function toEvidenceMetadata(
  evidence: IIssueEvidence[] | undefined,
  activityIndex?: number,
): DeliveryPartnerIssueAdminEvidence[] {
  return (evidence || []).map((entry, evidenceIndex) => ({
    type: entry.type,
    originalFilename: entry.originalFilename,
    mimeType: entry.mimeType,
    fileSize: entry.fileSize,
    uploadedAt: entry.uploadedAt,
    evidenceIndex,
    ...(activityIndex === undefined ? {} : { activityIndex }),
  }));
}

function maskPhone(value?: string | null): string | undefined {
  const digits = (value || '').replace(/\D/g, '');
  if (digits.length < 7) return undefined;
  return `•••• ${digits.slice(-4)}`;
}

function idMatches(value: unknown, expected: string): boolean {
  return value != null && String(value) === expected;
}

function matchingPartnerAttempt(
  order: Record<string, unknown> | null,
  ticket: Pick<IDeliveryPartnerIssue, 'deliveryPartnerId' | 'deliveryPartnerUid'>,
): Record<string, unknown> | undefined {
  const attempts = order?.assignmentAttempts;
  if (!Array.isArray(attempts)) return undefined;
  return [...attempts].reverse().find((attempt) => {
    const row = attempt as Record<string, unknown>;
    return (
      idMatches(row.partnerId, ticket.deliveryPartnerId) ||
      idMatches(row.partnerUid, ticket.deliveryPartnerUid || '')
    );
  }) as Record<string, unknown> | undefined;
}

function safeEvidenceKey(storageKey: string): string {
  const normalized = storageKey.replace(/\\/g, '/');
  const expectedPrefix = `${DELIVERY_PARTNER_ISSUE_EVIDENCE_SUBDIR}/`;
  if (
    !normalized.startsWith(expectedPrefix) ||
    normalized.includes('\0') ||
    normalized.split('/').some((part) => part === '..' || part === '.')
  ) {
    throw new AppError('Evidence is unavailable', 404);
  }
  return normalized;
}

export async function listAdminDeliveryPartnerIssues(
  query: DeliveryPartnerIssueAdminQuery,
  actor?: ScopedAdminActor,
): Promise<DeliveryPartnerIssueAdminPage> {
  const result = await DeliveryPartnerIssue.aggregate(buildDeliveryPartnerIssueAdminListPipeline(query, actor));
  const facet = result[0] || { items: [], total: [] };
  const total = Number(facet.total?.[0]?.value || 0);
  return {
    items: facet.items as DeliveryPartnerIssueAdminListItem[],
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.ceil(total / query.limit),
    },
  };
}

export async function getAdminDeliveryPartnerIssueDashboard(
  dateFrom?: string,
  dateTo?: string,
  actor?: ScopedAdminActor,
) {
  const query: DeliveryPartnerIssueAdminQuery = {
    page: 1,
    limit: 1,
    ...(dateFrom ? { dateFrom } : {}),
    ...(dateTo ? { dateTo } : {}),
  };
  const scopeId = scopeSellerAdmin(actor);
  const pipeline: PipelineStage[] = [
    { $lookup: { from: Seller.collection.name, localField: 'sellerId', foreignField: '_id', as: '_seller' } },
    { $unwind: { path: '$_seller', preserveNullAndEmptyArrays: true } },
  ];
  if (scopeId) pipeline.push({ $match: { '_seller.assignedAdminId': scopeId } });
  const now = new Date();
  const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const tomorrowStart = new Date(todayStart.getTime() + 24 * 60 * 60 * 1000);
  const { from, toExclusive } = parseDateRange(query);
  pipeline.push({
    $facet: {
      total: [{ $count: 'value' }],
      byStatus: [{ $group: { _id: '$status', count: { $sum: 1 } } }],
      byPriority: [{ $group: { _id: '$priority', count: { $sum: 1 } } }],
      createdToday: [
        { $match: { createdAt: { $gte: todayStart, $lt: tomorrowStart } } },
        { $count: 'value' },
      ],
      createdInRange: [
        ...(from || toExclusive
          ? [{
              $match: {
                createdAt: {
                  ...(from ? { $gte: from } : {}),
                  ...(toExclusive ? { $lt: toExclusive } : {}),
                },
              },
            } as PipelineStage.FacetPipelineStage]
          : []),
        { $count: 'value' },
      ],
    },
  });
  const result = await DeliveryPartnerIssue.aggregate(pipeline);
  const facet = result[0] || {};
  const statusCounts = new Map<string, number>(
    (facet.byStatus || []).map((entry: { _id: string; count: number }) => [entry._id, entry.count]),
  );
  const priorityCounts = new Map<string, number>(
    (facet.byPriority || []).map((entry: { _id: string; count: number }) => [entry._id, entry.count]),
  );
  return {
    total: Number(facet.total?.[0]?.value || 0),
    createdToday: Number(facet.createdToday?.[0]?.value || 0),
    createdInRange: Number(facet.createdInRange?.[0]?.value || 0),
    byStatus: DELIVERY_PARTNER_ISSUE_STATUSES.map((status) => ({ status, count: statusCounts.get(status) || 0 })),
    byPriority: DELIVERY_PARTNER_ISSUE_PRIORITIES.map((priority) => ({
      priority,
      count: priorityCounts.get(priority) || 0,
    })),
  };
}

export async function getAdminDeliveryPartnerIssueDetails(
  ticketId: string,
  actor?: ScopedAdminActor,
) {
  if (!TICKET_ID_PATTERN.test(ticketId)) throw new AppError('Invalid ticket ID', 400);
  const ticket = await DeliveryPartnerIssue.findOne({ ticketId }).lean();
  if (!ticket) throw new AppError('Delivery partner issue not found', 404);

  await SellerAssignmentService.assertSellerAccess(String(ticket.sellerId), actor);
  const [seller, order] = await Promise.all([
    Seller.findById(ticket.sellerId).select('_id fullName mobileNumber email').lean(),
    CustomerOrder.findById(ticket.orderId)
      .select(
        '_id orderNumber createdAt status fulfillmentStatus items.name items.quantity shopName shopAddress shopArea shopCity address.city address.state partnerId partnerUid partnerName partnerPhone assignmentAttempts assignedAt assignmentStatus dispatchNotifiedAt readyAt partnerAcceptedAt onTheWayAt arrivedAt completedAt',
      )
      .lean(),
  ]);
  const partnerAttempt = matchingPartnerAttempt(order as Record<string, unknown> | null, ticket);
  const activities = (ticket.activities || []).map((activity, activityIndex) => ({
    type: activity.type,
    at: activity.at,
    ...(activity.actorRole ? { actorRole: activity.actorRole } : {}),
    ...(activity.actorName ? { actorName: activity.actorName } : {}),
    ...(activity.fromStatus ? { fromStatus: activity.fromStatus } : {}),
    ...(activity.toStatus ? { toStatus: activity.toStatus } : {}),
    ...(activity.remarks ? { remarks: activity.remarks } : {}),
    ...(activity.actionTaken ? { actionTaken: activity.actionTaken } : {}),
    evidence: toEvidenceMetadata(activity.evidence, activityIndex),
  }));
  const ticketEvidence = toEvidenceMetadata(ticket.evidence);
  const orderData = order as Record<string, unknown> | null;
  const sellerData = seller as Record<string, unknown> | null;

  return {
    ticket: {
      ticketId: ticket.ticketId,
      status: ticket.status,
      priority: ticket.priority,
      createdAt: ticket.createdAt,
      updatedAt: ticket.updatedAt,
      submittedAt: ticket.submittedAt,
      orderId: String(ticket.orderId),
      orderReference: ticket.orderReference,
      category: { categoryId: ticket.categoryId, categoryName: ticket.categoryName, categoryGroup: ticket.categoryGroup },
      subcategory: { subcategoryId: ticket.subcategoryId, subcategoryName: ticket.subcategoryName },
      description: ticket.description,
      orderStatusAtReport: ticket.orderStatus,
      fulfillmentStatusAtReport: ticket.fulfillmentStatus,
      evidence: ticketEvidence,
      activities,
    },
    seller: sellerData
      ? {
          id: String(sellerData._id),
          name: sellerData.fullName,
          ...(maskPhone(String(sellerData.mobileNumber || ''))
            ? { maskedPhone: maskPhone(String(sellerData.mobileNumber)) }
            : {}),
          ...(sellerData.email ? { email: sellerData.email } : {}),
        }
      : null,
    order: orderData
      ? {
          id: String(orderData._id),
          orderNumber: orderData.orderNumber,
          createdAt: orderData.createdAt,
          status: orderData.status,
          fulfillmentStatus: orderData.fulfillmentStatus,
          timestamps: {
            readyAt: orderData.readyAt,
            partnerAcceptedAt: orderData.partnerAcceptedAt,
            onTheWayAt: orderData.onTheWayAt,
            arrivedAt: orderData.arrivedAt,
            completedAt: orderData.completedAt,
          },
          items: Array.isArray(orderData.items)
            ? (orderData.items as Array<Record<string, unknown>>).map((item) => ({
                name: item.name,
                quantity: item.quantity,
              }))
            : [],
          store: {
            name: orderData.shopName,
            address: orderData.shopAddress,
            area: orderData.shopArea,
            city: orderData.shopCity,
          },
          deliveryLocation: {
            city: (orderData.address as Record<string, unknown> | undefined)?.city,
            state: (orderData.address as Record<string, unknown> | undefined)?.state,
          },
        }
      : null,
    deliveryPartner: {
      id: ticket.deliveryPartnerId,
      ...(ticket.deliveryPartnerName ? { name: ticket.deliveryPartnerName } : {}),
      ...(maskPhone(String(partnerAttempt?.partnerPhone || ''))
        ? { maskedPhone: maskPhone(String(partnerAttempt?.partnerPhone)) }
        : {}),
      assignment: {
        ...(ticket.assignmentStatus ? { status: ticket.assignmentStatus } : {}),
        ...(ticket.assignmentReference?.attempt ? { attempt: ticket.assignmentReference.attempt } : {}),
        ...(ticket.assignmentReference?.status ? { result: ticket.assignmentReference.status } : {}),
        ...(ticket.assignmentReference?.assignedAt ? { assignedAt: ticket.assignmentReference.assignedAt } : {}),
        ...(ticket.dispatchNotifiedAt ? { dispatchNotifiedAt: ticket.dispatchNotifiedAt } : {}),
      },
    },
  };
}

export async function getAdminDeliveryPartnerIssueEvidence(
  ticketId: string,
  evidenceIndex: number,
  actor: ScopedAdminActor | undefined,
  activityIndex?: number,
) {
  if (!TICKET_ID_PATTERN.test(ticketId)) throw new AppError('Invalid ticket ID', 400);
  if (!Number.isSafeInteger(evidenceIndex) || evidenceIndex < 0) throw new AppError('Invalid evidence index', 400);
  if (activityIndex !== undefined && (!Number.isSafeInteger(activityIndex) || activityIndex < 0)) {
    throw new AppError('Invalid activity index', 400);
  }
  const ticket = await DeliveryPartnerIssue.findOne({ ticketId })
    .select('sellerId evidence activities')
    .lean();
  if (!ticket) throw new AppError('Delivery partner issue not found', 404);
  await SellerAssignmentService.assertSellerAccess(String(ticket.sellerId), actor);

  const evidence = activityIndex === undefined
    ? ticket.evidence?.[evidenceIndex]
    : ticket.activities?.[activityIndex]?.evidence?.[evidenceIndex];
  const validatedType = evidence
    ? getDeliveryPartnerIssueEvidenceType(evidence.mimeType, evidence.originalFilename)
    : null;
  if (!evidence || validatedType !== evidence.type) {
    throw new AppError('Evidence is unavailable', 404);
  }
  const storageKey = safeEvidenceKey(evidence.storageKey);

  if (evidence.storageProvider === 'minio') {
    const bucket = evidence.bucket || getBucketForSubdir(DELIVERY_PARTNER_ISSUE_EVIDENCE_SUBDIR);
    if (!isPrivateBucket(bucket)) throw new AppError('Evidence storage is not private', 500);
    return { evidence, provider: 'minio' as const, bucket, storageKey };
  }
  if (evidence.storageProvider !== 'local') throw new AppError('Evidence is unavailable', 404);

  const baseDirectory = path.resolve(LOCAL_UPLOAD_DIR);
  const filePath = path.resolve(baseDirectory, ...storageKey.split('/'));
  const relativePath = path.relative(baseDirectory, filePath);
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    throw new AppError('Evidence is unavailable', 404);
  }
  try {
    await fs.promises.access(filePath, fs.constants.R_OK);
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err
      ? String((err as NodeJS.ErrnoException).code)
      : '';
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new AppError('Evidence is unavailable', 404);
    throw err;
  }
  return { evidence, provider: 'local' as const, filePath, storageKey };
}

export function isValidAdminTicketId(ticketId: string): boolean {
  return TICKET_ID_PATTERN.test(ticketId);
}

