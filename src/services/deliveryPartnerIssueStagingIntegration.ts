import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { Blob } from 'node:buffer';
import mongoose, { Connection, Types } from 'mongoose';
import type { Collection, Document as MongoDocument } from 'mongodb';
import type { Client as MinioClient } from 'minio';
import {
  MAX_DELIVERY_PARTNER_ISSUE_FILES,
  MAX_DELIVERY_PARTNER_ISSUE_IMAGE_AUDIO_BYTES,
  MAX_DELIVERY_PARTNER_ISSUE_TOTAL_BYTES,
  MAX_DELIVERY_PARTNER_ISSUE_VIDEO_BYTES,
} from '../utils/deliveryPartnerIssueEvidence';
import { DeliveryPartnerIssueStagingTargets } from '../utils/deliveryPartnerIssueStagingGuard';
import { bucketPolicyAllowsAnonymousRead } from '../utils/minioPolicy';

type JsonRecord = Record<string, unknown>;

interface EvidenceFile {
  name: string;
  mimeType: string;
  bytes: Buffer;
}

interface TicketRequestBody {
  orderId: string;
  categoryId: string;
  subcategoryId: string;
  description: string;
}

interface ApiResult {
  status: number;
  body: JsonRecord;
}

const ORDER_LIFECYCLE_FIELDS = [
  'status',
  'paymentStatus',
  'fulfillmentStatus',
  'fulfillmentEvents',
  'dispatchNotifiedAt',
  'assignmentStatus',
  'assignmentAttempts',
  'partnerId',
  'partnerUid',
  'partnerName',
  'partnerPhone',
  'partnerAcceptedAt',
  'assignedTo',
  'assignedAt',
  'assigneeId',
  'assigneeUid',
  'assignedToName',
  'assigneeName',
  'assignedHelperName',
  'notifiedPartnerCount',
  'notifiedCandidates',
  'executionPhase',
  'executionPhaseUpdatedAt',
  'onTheWayAt',
  'arrivedAt',
  'handoverCode',
] as const;

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/DQkAAAAASUVORK5CYII=',
  'base64',
);
const EVIDENCE_PREFIX = 'delivery-partner-issue-evidence/';

interface ClassificationChoice {
  categoryId: string;
  categoryName: string;
  categoryGroup: string;
  subcategoryId: string;
  subcategoryName: string;
  priority: string;
  evidenceRequirement: 'Mandatory' | 'Optional';
  routingTeam: string;
}

export class StagingIntegrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StagingIntegrationError';
  }
}

function requireCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new StagingIntegrationError(message);
}

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonRecord
    : {};
}

function normalized(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Types.ObjectId) return value.toHexString();
  if (Array.isArray(value)) return value.map(normalized);
  if (value && typeof value === 'object') {
    const record = value as JsonRecord;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, normalized(record[key])]),
    );
  }
  return value;
}

function lifecycleSnapshot(order: JsonRecord): string {
  const snapshot = Object.fromEntries(
    ORDER_LIFECYCLE_FIELDS.map((field) => [field, order[field]]),
  );
  return JSON.stringify(normalized(snapshot));
}

function stringifyId(value: unknown): string {
  if (value instanceof Types.ObjectId) return value.toHexString();
  return value === undefined || value === null ? '' : String(value);
}

function expectedAssignedPartnerId(order: JsonRecord): string | undefined {
  const assignedTo = asRecord(order.assignedTo);
  const currentUid =
    stringifyId(order.partnerUid) ||
    stringifyId(order.assigneeUid) ||
    stringifyId(assignedTo.userId) ||
    stringifyId(assignedTo.profileId);
  const currentPartnerId = stringifyId(order.partnerId) || stringifyId(order.assigneeId);
  const attempts = Array.isArray(order.assignmentAttempts)
    ? [...order.assignmentAttempts].map(asRecord).sort(
        (left, right) => Number(right.attempt || 0) - Number(left.attempt || 0),
      )
    : [];
  const reportable = (attempt: JsonRecord): boolean =>
    Boolean(stringifyId(attempt.partnerUid) || stringifyId(attempt.partnerId)) &&
    ['assigned', 'accepted'].includes(String(attempt.status || '').toLowerCase());
  const relevant = attempts.find((attempt) => {
    if (!reportable(attempt)) return false;
    if (currentUid) return stringifyId(attempt.partnerUid) === currentUid;
    if (currentPartnerId) return stringifyId(attempt.partnerId) === currentPartnerId;
    return true;
  }) || (!currentUid && !currentPartnerId ? attempts.find(reportable) : undefined);
  return currentPartnerId ||
    (relevant ? stringifyId(relevant.partnerId) : '') ||
    currentUid ||
    (relevant ? stringifyId(relevant.partnerUid) : '') ||
    undefined;
}

function keyForRun(runId: string, suffix: string): string {
  return `dpi:${runId}:${suffix}`;
}

function validImage(name: string = 'proof.png'): EvidenceFile {
  return { name, mimeType: 'image/png', bytes: PNG_BYTES };
}

function mp4File(size: number, name: string): EvidenceFile {
  const bytes = Buffer.alloc(size);
  bytes.write('ftyp', 4, 'ascii');
  bytes.write('isom', 8, 'ascii');
  return { name, mimeType: 'video/mp4', bytes };
}

function wavFile(size: number, name: string): EvidenceFile {
  const bytes = Buffer.alloc(size);
  bytes.write('RIFF', 0, 'ascii');
  bytes.write('WAVE', 8, 'ascii');
  return { name, mimeType: 'audio/wav', bytes };
}

function appendMultipartFiles(form: FormData, files: EvidenceFile[]): void {
  for (const file of files) {
    form.append('evidence', new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }), file.name);
  }
}

function makeForm(
  body: TicketRequestBody,
  files: EvidenceFile[],
  extraFields: Record<string, string> = {},
): FormData {
  const form = new FormData();
  form.append('orderId', body.orderId);
  form.append('categoryId', body.categoryId);
  form.append('subcategoryId', body.subcategoryId);
  form.append('description', body.description);
  for (const [name, value] of Object.entries(extraFields)) form.append(name, value);
  appendMultipartFiles(form, files);
  return form;
}

async function postIssue(
  apiUrl: string,
  token: string,
  key: string | undefined,
  body: TicketRequestBody,
  files: EvidenceFile[] = [],
  extraFields: Record<string, string> = {},
): Promise<ApiResult> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  if (key !== undefined) headers['Idempotency-Key'] = key;
  const response = await fetch(apiUrl, {
    method: 'POST',
    headers,
    body: makeForm(body, files, extraFields),
    signal: AbortSignal.timeout(120_000),
  });
  let parsed: JsonRecord = {};
  try {
    parsed = asRecord(await response.json());
  } catch {
    // Error bodies are intentionally not logged.
  }
  return { status: response.status, body: parsed };
}

function assertStatus(result: ApiResult, expected: number, scenario: string): void {
  assert.equal(result.status, expected, `${scenario}: unexpected HTTP status`);
}

function ticketIdFrom(result: ApiResult): string {
  const data = asRecord(result.body.data);
  const ticketId = data.ticketId;
  assert.equal(typeof ticketId, 'string', 'successful response must include ticketId');
  return String(ticketId);
}

function hasExpectedIndex(
  indexes: Array<{ key: Record<string, number>; unique?: boolean }>,
  fields: Record<string, number>,
): boolean {
  return indexes.some((index) =>
    index.unique === true &&
    JSON.stringify(Object.entries(index.key).sort()) === JSON.stringify(Object.entries(fields).sort()),
  );
}

async function readIndexes(db: mongoose.mongo.Db, name: string) {
  try {
    return await db.collection(name).listIndexes().toArray();
  } catch {
    throw new StagingIntegrationError(`Required staging collection or indexes are missing: ${name}`);
  }
}

function assertNoPublicReadPolicy(policy: string): void {
  try {
    requireCondition(
      !bucketPolicyAllowsAnonymousRead(policy),
      'The configured staging evidence bucket permits anonymous reads',
    );
  } catch (error) {
    if (error instanceof StagingIntegrationError) throw error;
    throw new StagingIntegrationError('The staging evidence bucket policy could not be validated');
  }
}

function noPolicyError(error: unknown): boolean {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    ['NoSuchBucketPolicy', 'NoSuchPolicy'].includes(String(error.code));
}

async function bucketObjectNames(client: MinioClient, bucket: string): Promise<Set<string>> {
  return new Promise((resolve, reject) => {
    const names = new Set<string>();
    const stream = client.listObjectsV2(bucket, EVIDENCE_PREFIX, true);
    stream.on('data', (item: { name?: string }) => {
      if (item.name) names.add(item.name);
    });
    stream.once('error', () => reject(new StagingIntegrationError('Could not list staging evidence objects')));
    stream.once('end', () => resolve(names));
  });
}

async function verifyMissingObject(
  client: MinioClient,
  bucket: string,
  objectName: string,
): Promise<boolean> {
  try {
    await client.statObject(bucket, objectName);
    return false;
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      ['NoSuchKey', 'NoSuchObject', 'NotFound'].includes(String(error.code))
    ) {
      return true;
    }
    throw new StagingIntegrationError('Could not verify evidence-object cleanup');
  }
}

async function assertTaxonomy(
  db: mongoose.mongo.Db,
  categoryCollection: string,
  subcategoryCollection: string,
): Promise<{
  optional: ClassificationChoice;
  mandatory: ClassificationChoice;
}> {
  const {
    APPROVED_DELIVERY_PARTNER_CATEGORY_COUNT,
    APPROVED_DELIVERY_PARTNER_SUBCATEGORY_COUNT,
    DELIVERY_PARTNER_ISSUE_TAXONOMY,
  } = await import('../data/deliveryPartnerIssueTaxonomy');
  const actualCategories = await db.collection(categoryCollection).find({}).toArray();
  const actualSubcategories = await db.collection(subcategoryCollection).find({}).toArray();
  requireCondition(
    actualCategories.length === APPROVED_DELIVERY_PARTNER_CATEGORY_COUNT &&
      actualSubcategories.length === APPROVED_DELIVERY_PARTNER_SUBCATEGORY_COUNT,
    'Staging taxonomy counts do not match the approved master data',
  );

  const categoryById = new Map(
    actualCategories.map((record) => [String(record.categoryId), record]),
  );
  const subcategoryById = new Map(
    actualSubcategories.map((record) => [String(record.subcategoryId), record]),
  );
  let selectedOptional: ClassificationChoice | undefined;
  let selectedMandatory: ClassificationChoice | undefined;

  for (const category of DELIVERY_PARTNER_ISSUE_TAXONOMY) {
    const actualCategory = categoryById.get(category.categoryId);
    requireCondition(
      Boolean(actualCategory) &&
        actualCategory?.categoryName === category.categoryName &&
        actualCategory?.categoryGroup === category.categoryGroup &&
        Number(actualCategory?.displayOrder) === category.displayOrder,
      `Staging category does not match approved data: ${category.categoryId}`,
    );
    for (const subcategory of category.subcategories) {
      const actual = subcategoryById.get(subcategory.subcategoryId);
      requireCondition(
        Boolean(actual) &&
          actual?.categoryId === category.categoryId &&
          actual?.subcategoryName === subcategory.subcategoryName &&
          actual?.priority === subcategory.priority &&
          actual?.evidenceRequirement === subcategory.evidenceRequirement &&
          actual?.routingTeam === subcategory.routingTeam &&
          Number(actual?.displayOrder) === subcategory.displayOrder,
        `Staging subcategory does not match approved data: ${subcategory.subcategoryId}`,
      );
      const choice: ClassificationChoice = {
        categoryId: category.categoryId,
        categoryName: category.categoryName,
        categoryGroup: category.categoryGroup,
        subcategoryId: subcategory.subcategoryId,
        subcategoryName: subcategory.subcategoryName,
        priority: subcategory.priority,
        evidenceRequirement: subcategory.evidenceRequirement,
        routingTeam: subcategory.routingTeam,
      };
      if (
        actualCategory?.isActive === true &&
        actual?.isActive === true &&
        !selectedOptional &&
        subcategory.evidenceRequirement === 'Optional'
      ) {
        selectedOptional = choice;
      }
      if (
        actualCategory?.isActive === true &&
        actual?.isActive === true &&
        !selectedMandatory &&
        subcategory.evidenceRequirement === 'Mandatory'
      ) {
        selectedMandatory = choice;
      }
    }
  }
  requireCondition(Boolean(selectedOptional && selectedMandatory), 'Active optional and mandatory taxonomy entries are required');
  return {
    optional: selectedOptional!,
    mandatory: selectedMandatory!,
  };
}

function assertFixtureOrders(
  sellerId: string,
  assignedOrder: JsonRecord | null,
  otherSellerOrder: JsonRecord | null,
  unassignedOrder: JsonRecord | null,
): { assignedOrder: JsonRecord; otherSellerOrder: JsonRecord; unassignedOrder: JsonRecord } {
  if (!assignedOrder) throw new StagingIntegrationError('Configured assigned staging order was not found');
  if (!otherSellerOrder) throw new StagingIntegrationError('Configured other-seller staging order was not found');
  if (!unassignedOrder) throw new StagingIntegrationError('Configured unassigned staging order was not found');
  requireCondition(
    stringifyId(assignedOrder.sellerId) === sellerId &&
      expectedAssignedPartnerId(assignedOrder) !== undefined,
    'Configured success order must belong to the test seller and have an active partner assignment',
  );
  requireCondition(
    stringifyId(otherSellerOrder.sellerId) !== sellerId,
    'Configured ownership-negative order must belong to a different seller',
  );
  requireCondition(
    stringifyId(unassignedOrder.sellerId) === sellerId &&
      expectedAssignedPartnerId(unassignedOrder) === undefined,
    'Configured unassigned order must belong to the test seller and have no reportable partner assignment',
  );
  return { assignedOrder, otherSellerOrder, unassignedOrder };
}

async function startLocalApi(): Promise<{ server: Server; url: string }> {
  const app = (await import('../app')).default;
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${address.port}/api/v1/seller/delivery-partner-issues` };
}

function configureProcessForStaging(targets: DeliveryPartnerIssueStagingTargets): void {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    PORT: '0',
    MONGODB_URI: targets.qcMongo.uri,
    MONGODB_DB: targets.qcMongo.database,
    PLATFORM_MONGODB_URI: targets.platformMongo.uri,
    JWT_SECRET: targets.seller.jwtSecret,
    ACCESS_TOKEN_SECRET: targets.seller.accessTokenSecret,
    TOKEN_ISSUER: targets.seller.tokenIssuer,
    TOKEN_AUDIENCE: targets.seller.tokenAudience,
    STORAGE_PROVIDER: 'minio',
    MINIO_ENDPOINT: targets.minio.endpoint,
    MINIO_SERVER_URL: targets.minio.endpoint,
    MINIO_PORT: String(targets.minio.port),
    MINIO_USE_SSL: String(targets.minio.useSsl),
    MINIO_REGION_NAME: targets.minio.region,
    MINIO_ACCESS_KEY: targets.minio.accessKey,
    MINIO_SECRET_KEY: targets.minio.secretKey,
    MINIO_ROOT_USER: '',
    MINIO_ROOT_PASSWORD: '',
    MINIO_BUCKET_NAME: targets.minio.evidenceBucket,
    MINIO_SELLER_BUCKET_NAME: targets.minio.evidenceBucket,
    USER_SERVICE_URL: '',
    API_GATEWAY_URL: '',
    SERVICE_AUTH_TOKEN: '',
    CORS_ORIGIN: 'http://127.0.0.1',
    FRONTEND_URL: 'http://127.0.0.1',
  });
}

function verifiedSellerSubject(targets: DeliveryPartnerIssueStagingTargets): string {
  const jwt = require('jsonwebtoken') as typeof import('jsonwebtoken');
  const tokenChecks: Array<{
    secret: string;
    options: import('jsonwebtoken').VerifyOptions;
  }> = [
    {
      secret: targets.seller.accessTokenSecret,
      options: {
        issuer: targets.seller.tokenIssuer,
        audience: targets.seller.tokenAudience,
      },
    },
    { secret: targets.seller.jwtSecret, options: {} },
  ];
  for (const check of tokenChecks) {
    try {
      const payload = jwt.verify(targets.seller.token, check.secret, check.options) as {
        sub?: string;
        sellerId?: string;
      };
      if (
        payload.sub &&
        (!payload.sellerId || String(payload.sellerId) === targets.seller.id)
      ) {
        return payload.sub;
      }
    } catch {
      // Try the other staging signing secret; never log token verification details.
    }
  }
  throw new StagingIntegrationError('The staging seller token is invalid for the configured staging signing keys');
}

function policyIsPrivate(policy: string): void {
  assertNoPublicReadPolicy(policy);
}

async function verifyAnonymousReadDenied(
  getAuthorizedReadUrl: () => Promise<string>,
  endpoint: string,
  bucket: string,
  objectName: string,
): Promise<void> {
  const encodedName = objectName.split('/').map(encodeURIComponent).join('/');
  const url = `${endpoint.replace(/\/$/, '')}/${bucket}/${encodedName}`;
  let response: Response;
  try {
    response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new StagingIntegrationError('Anonymous evidence-access check could not reach MinIO');
  }
  requireCondition(
    response.status === 401 || response.status === 403,
    'Anonymous access to a private staging evidence object was not denied',
  );

  const signedUrl = await getAuthorizedReadUrl();
  const authorized = await fetch(signedUrl, { signal: AbortSignal.timeout(30_000) });
  requireCondition(authorized.ok, 'Presigned authorized evidence read failed');
  await authorized.arrayBuffer();
}

async function runApiScenarios(
  targets: DeliveryPartnerIssueStagingTargets,
  apiUrl: string,
  qcDb: mongoose.mongo.Db,
  orders: Collection<MongoDocument>,
  issues: Collection<MongoDocument>,
  minioClient: MinioClient,
  getAuthorizedReadUrl: (bucket: string, objectName: string) => Promise<string>,
  cleanupKeys: Set<string>,
  cleanupObjectKeys: Set<string>,
): Promise<void> {
  const {
    DELIVERY_PARTNER_ISSUE_TAXONOMY,
  } = await import('../data/deliveryPartnerIssueTaxonomy');
  const issueCategoryCollection = 'delivery_partner_issue_categories';
  const issueSubcategoryCollection = 'delivery_partner_issue_subcategories';
  const taxonomy = await assertTaxonomy(qcDb, issueCategoryCollection, issueSubcategoryCollection);
  const assignedId = new Types.ObjectId(targets.seller.orderId);
  const otherSellerId = new Types.ObjectId(targets.seller.otherSellerOrderId);
  const unassignedId = new Types.ObjectId(targets.seller.unassignedOrderId);
  const assignedOrder = await orders.findOne({ _id: assignedId }) as JsonRecord | null;
  const otherSellerOrder = await orders.findOne({ _id: otherSellerId }) as JsonRecord | null;
  const unassignedOrder = await orders.findOne({ _id: unassignedId }) as JsonRecord | null;
  const fixtures = assertFixtureOrders(
    targets.seller.id,
    assignedOrder,
    otherSellerOrder,
    unassignedOrder,
  );
  const { assignedOrder: validAssignedOrder, otherSellerOrder: otherOrder, unassignedOrder: noPartnerOrder } = fixtures;

  const sellerCollection = qcDb.collection('sellers');
  const subject = verifiedSellerSubject(targets);
  const realSeller = await sellerCollection.findOne({
    _id: new Types.ObjectId(targets.seller.id),
    userId: subject,
    status: { $ne: 'DELETED' },
  });
  requireCondition(Boolean(realSeller), 'Staging token subject must map directly to the configured seller account');

  const lifecycleBefore = new Map<string, string>([
    [targets.seller.orderId, lifecycleSnapshot(validAssignedOrder)],
    [targets.seller.otherSellerOrderId, lifecycleSnapshot(otherOrder)],
    [targets.seller.unassignedOrderId, lifecycleSnapshot(noPartnerOrder)],
  ]);
  const runKeys = [
    'valid-optional',
    'valid-mandatory-evidence',
    'replay',
    'conflict',
    'same-key-concurrency',
    'distinct-concurrency-a',
    'distinct-concurrency-b',
    'wrong-seller',
    'client-partner-override',
    'missing-order',
    'unassigned-partner',
    'invalid-category',
    'invalid-subcategory',
    'category-subcategory-mismatch',
    'mandatory-evidence-missing',
    'unsupported-evidence',
    'mismatched-evidence',
    'invalid-signature',
    'oversized-image',
    'oversized-video',
    'oversized-voice-note',
    'too-many-files',
    'aggregate-too-large',
  ].map((suffix) => keyForRun(targets.runId, suffix));
  const priorRunTicket = await issues.findOne({
    idempotencyKey: { $in: runKeys },
  });
  requireCondition(!priorRunTicket, 'This staging run ID has already been used; choose a fresh unique ID');
  for (const idempotencyKey of runKeys) cleanupKeys.add(idempotencyKey);

  const request = (
    orderId: string,
    categoryId: string,
    subcategoryId: string,
    description: string,
  ) => ({ orderId, categoryId, subcategoryId, description });
  const validOptional = request(
    targets.seller.orderId,
    taxonomy.optional.categoryId,
    taxonomy.optional.subcategoryId,
    `Staging verification ${targets.runId} optional evidence`,
  );
  const validMandatory = request(
    targets.seller.orderId,
    taxonomy.mandatory.categoryId,
    taxonomy.mandatory.subcategoryId,
    `Staging verification ${targets.runId} mandatory evidence`,
  );
  const key = (suffix: string) => keyForRun(targets.runId, suffix);
  const assertNoIssue = async (idempotencyKey: string): Promise<void> => {
    assert.equal(
      await issues.countDocuments({
        sellerId: new Types.ObjectId(targets.seller.id),
        idempotencyKey,
      }),
      0,
      'rejected API request must not persist a ticket',
    );
  };
  const expectRejected = async (
    suffix: string,
    body: TicketRequestBody,
    expectedStatus: number,
    files: EvidenceFile[] = [],
  ): Promise<void> => {
    const idempotencyKey = key(suffix);
    const objectsBefore = files.length
      ? await bucketObjectNames(minioClient, targets.minio.evidenceBucket)
      : undefined;
    const result = await postIssue(apiUrl, targets.seller.token, idempotencyKey, body, files);
    assertStatus(result, expectedStatus, suffix);
    await assertNoIssue(idempotencyKey);
    if (objectsBefore) {
      const objectsAfter = await bucketObjectNames(minioClient, targets.minio.evidenceBucket);
      assert.deepEqual(objectsAfter, objectsBefore, `${suffix}: rejected upload must not leave evidence objects`);
    }
  };
  const createTicket = async (
    suffix: string,
    body: TicketRequestBody,
    files: EvidenceFile[] = [],
  ): Promise<{ result: ApiResult; ticket: JsonRecord }> => {
    const idempotencyKey = key(suffix);
    const result = await postIssue(apiUrl, targets.seller.token, idempotencyKey, body, files);
    assertStatus(result, 201, suffix);
    const ticketId = ticketIdFrom(result);
    const ticket = await issues.findOne({
      sellerId: new Types.ObjectId(targets.seller.id),
      idempotencyKey,
    }) as JsonRecord | null;
    requireCondition(Boolean(ticket), `${suffix}: ticket was not persisted in the staging QC database`);
    assert.equal(ticket?.ticketId, ticketId);
    return { result, ticket: ticket! };
  };
  const verifyTicketSnapshot = (ticket: JsonRecord, body: {
    orderId: string; categoryId: string; subcategoryId: string; description: string;
  }, classification: ClassificationChoice): void => {
    assert.match(String(ticket.ticketId), /^DPI-\d{8}-\d{6,}$/);
    assert.equal(stringifyId(ticket.sellerId), targets.seller.id);
    assert.equal(stringifyId(ticket.orderId), body.orderId);
    assert.equal(ticket.orderStatus, validAssignedOrder.status);
    assert.equal(ticket.fulfillmentStatus, validAssignedOrder.fulfillmentStatus);
    assert.equal(ticket.deliveryPartnerId, expectedAssignedPartnerId(validAssignedOrder));
    assert.equal(ticket.reporterId, subject);
    assert.equal(ticket.description, body.description);
    assert.equal(ticket.categoryId, body.categoryId);
    assert.equal(ticket.categoryName, classification.categoryName);
    assert.equal(ticket.categoryGroup, classification.categoryGroup);
    assert.equal(ticket.subcategoryId, body.subcategoryId);
    assert.equal(ticket.subcategoryName, classification.subcategoryName);
    assert.equal(ticket.priority, classification.priority);
    assert.equal(ticket.evidenceRequirement, classification.evidenceRequirement);
    assert.equal(ticket.routingTeam, classification.routingTeam);
  };

  const optionalCreated = await createTicket('valid-optional', validOptional);
  verifyTicketSnapshot(optionalCreated.ticket, validOptional, taxonomy.optional);
  assert.equal(asRecord(optionalCreated.result.body.data).evidenceCount, 0);

  const minio = minioClient;
  const mandatoryFile = validImage(`${targets.runId}-proof.png`);
  const evidenceCreated = await createTicket('valid-mandatory-evidence', validMandatory, [mandatoryFile]);
  verifyTicketSnapshot(evidenceCreated.ticket, validMandatory, taxonomy.mandatory);
  assert.equal(asRecord(evidenceCreated.result.body.data).evidenceCount, 1);
  const evidence = Array.isArray(evidenceCreated.ticket.evidence)
    ? evidenceCreated.ticket.evidence.map(asRecord)
    : [];
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].storageProvider, 'minio');
  assert.equal(evidence[0].bucket, targets.minio.evidenceBucket);
  const evidenceKey = String(evidence[0].storageKey || '');
  requireCondition(evidenceKey.startsWith(EVIDENCE_PREFIX), 'Ticket evidence key is outside its expected private prefix');
  cleanupObjectKeys.add(evidenceKey);
  const evidenceStat = await minio.statObject(targets.minio.evidenceBucket, evidenceKey);
  assert.equal(evidenceStat.size, mandatoryFile.bytes.length);
  assert.ok(
    Object.keys(evidenceStat.metaData || {}).some((name) => name.toLowerCase() === 'content-type'),
    'stored evidence must retain content-type metadata',
  );
  await verifyAnonymousReadDenied(
    () => getAuthorizedReadUrl(targets.minio.evidenceBucket, evidenceKey),
    targets.minio.endpoint,
    targets.minio.evidenceBucket,
    evidenceKey,
  );

  const replayKey = key('replay');
  const firstReplay = await postIssue(apiUrl, targets.seller.token, replayKey, validOptional);
  assertStatus(firstReplay, 201, 'idempotency first request');
  const replayTicketId = ticketIdFrom(firstReplay);
  const replayed = await postIssue(apiUrl, targets.seller.token, replayKey, validOptional);
  assertStatus(replayed, 200, 'idempotency replay');
  assert.equal(ticketIdFrom(replayed), replayTicketId);
  assert.equal(
    await issues.countDocuments({ sellerId: new Types.ObjectId(targets.seller.id), idempotencyKey: replayKey }),
    1,
  );

  const conflictKey = key('conflict');
  const conflictFirst = await postIssue(apiUrl, targets.seller.token, conflictKey, validOptional);
  assertStatus(conflictFirst, 201, 'idempotency conflict setup');
  const conflict = await postIssue(
    apiUrl,
    targets.seller.token,
    conflictKey,
    { ...validOptional, description: `${validOptional.description} changed` },
  );
  assertStatus(conflict, 409, 'same key with different payload');
  assert.equal(
    await issues.countDocuments({ sellerId: new Types.ObjectId(targets.seller.id), idempotencyKey: conflictKey }),
    1,
  );

  const raceKey = key('same-key-concurrency');
  const beforeRaceObjects = await bucketObjectNames(minio, targets.minio.evidenceBucket);
  const concurrentSameKey = await Promise.all(
    Array.from({ length: 3 }, () =>
      postIssue(apiUrl, targets.seller.token, raceKey, validMandatory, [validImage(`${targets.runId}-race.png`)]),
    ),
  );
  requireCondition(
    concurrentSameKey.every((result) => result.status === 200 || result.status === 201),
    'Concurrent same-key submissions should all resolve to a created or replayed ticket',
  );
  const raceTicketIds = concurrentSameKey.map(ticketIdFrom);
  assert.equal(new Set(raceTicketIds).size, 1);
  const raceTicket = await issues.findOne({
    sellerId: new Types.ObjectId(targets.seller.id),
    idempotencyKey: raceKey,
  }) as JsonRecord | null;
  requireCondition(Boolean(raceTicket), 'Concurrent idempotency test did not persist its ticket');
  const raceEvidence = Array.isArray(raceTicket?.evidence)
    ? raceTicket.evidence.map(asRecord)
    : [];
  assert.equal(raceEvidence.length, 1);
  const raceEvidenceKey = String(raceEvidence[0].storageKey || '');
  cleanupObjectKeys.add(raceEvidenceKey);
  const afterRaceObjects = await bucketObjectNames(minio, targets.minio.evidenceBucket);
  const newRaceObjects = [...afterRaceObjects].filter((name) => !beforeRaceObjects.has(name));
  assert.deepEqual(newRaceObjects.sort(), [raceEvidenceKey].sort());

  const distinctKeys = ['distinct-concurrency-a', 'distinct-concurrency-b'].map(key);
  const distinctResponses = await Promise.all(
    distinctKeys.map((idempotencyKey) =>
      postIssue(apiUrl, targets.seller.token, idempotencyKey, validOptional),
    ),
  );
  for (const result of distinctResponses) assertStatus(result, 201, 'different-key concurrent creation');
  const distinctTicketIds = distinctResponses.map(ticketIdFrom);
  assert.equal(new Set(distinctTicketIds).size, distinctTicketIds.length);
  const distinctTickets = await issues.find({ sellerId: new Types.ObjectId(targets.seller.id), idempotencyKey: { $in: distinctKeys } }).toArray();
  assert.equal(new Set(distinctTickets.map((ticket) => ticket.ticketId)).size, 2);

  const ticketCountBeforeBadKeys = await issues.countDocuments({
    sellerId: new Types.ObjectId(targets.seller.id),
  });
  const missingKey = await postIssue(apiUrl, targets.seller.token, undefined, validOptional);
  assertStatus(missingKey, 400, 'missing idempotency key');
  const invalidKey = await postIssue(apiUrl, targets.seller.token, 'invalid key with spaces', validOptional);
  assertStatus(invalidKey, 400, 'invalid idempotency key');
  assert.equal(
    await issues.countDocuments({ sellerId: new Types.ObjectId(targets.seller.id) }),
    ticketCountBeforeBadKeys,
    'missing or invalid idempotency keys must not create tickets',
  );

  await expectRejected(
    'wrong-seller',
    { ...validOptional, orderId: targets.seller.otherSellerOrderId },
    403,
  );
  const clientPartnerOverride = await postIssue(
    apiUrl,
    targets.seller.token,
    key('client-partner-override'),
    validOptional,
    [],
    { partnerId: 'unassigned-client-partner', sellerId: targets.seller.id },
  );
  assertStatus(clientPartnerOverride, 400, 'client-supplied seller/partner fields');
  await assertNoIssue(key('client-partner-override'));
  await expectRejected(
    'missing-order',
    { ...validOptional, orderId: new Types.ObjectId().toHexString() },
    404,
  );
  await expectRejected(
    'unassigned-partner',
    { ...validOptional, orderId: targets.seller.unassignedOrderId },
    409,
  );
  await expectRejected(
    'invalid-category',
    { ...validOptional, categoryId: 'INVALID_STAGING_CATEGORY' },
    400,
  );
  await expectRejected(
    'invalid-subcategory',
    { ...validOptional, subcategoryId: 'ZZZ99' },
    400,
  );
  const crossCategory = DELIVERY_PARTNER_ISSUE_TAXONOMY
    .find((category) => category.categoryId !== taxonomy.optional.categoryId)!
    .subcategories[0];
  await expectRejected(
    'category-subcategory-mismatch',
    { ...validOptional, subcategoryId: crossCategory.subcategoryId },
    400,
  );
  await expectRejected('mandatory-evidence-missing', validMandatory, 400);
  await expectRejected(
    'unsupported-evidence',
    validMandatory,
    400,
    [{ name: 'unsupported.pdf', mimeType: 'application/pdf', bytes: Buffer.from('%PDF-1.7') }],
  );
  await expectRejected(
    'mismatched-evidence',
    validMandatory,
    400,
    [{ name: 'mismatch.jpg', mimeType: 'image/png', bytes: PNG_BYTES }],
  );
  await expectRejected(
    'invalid-signature',
    validMandatory,
    400,
    [{ name: 'invalid.jpg', mimeType: 'image/jpeg', bytes: Buffer.from('%PDF-1.7') }],
  );
  await expectRejected(
    'oversized-image',
    validMandatory,
    400,
    [{ name: 'oversized.png', mimeType: 'image/png', bytes: Buffer.concat([PNG_BYTES, Buffer.alloc(MAX_DELIVERY_PARTNER_ISSUE_IMAGE_AUDIO_BYTES + 1 - PNG_BYTES.length)]) }],
  );
  await expectRejected(
    'oversized-video',
    validMandatory,
    400,
    [mp4File(MAX_DELIVERY_PARTNER_ISSUE_VIDEO_BYTES + 1, 'oversized.mp4')],
  );
  await expectRejected(
    'oversized-voice-note',
    validMandatory,
    400,
    [wavFile(MAX_DELIVERY_PARTNER_ISSUE_IMAGE_AUDIO_BYTES + 1, 'oversized.wav')],
  );
  await expectRejected(
    'too-many-files',
    validMandatory,
    400,
    Array.from({ length: MAX_DELIVERY_PARTNER_ISSUE_FILES + 1 }, (_value, index) => validImage(`file-${index}.png`)),
  );
  await expectRejected(
    'aggregate-too-large',
    validMandatory,
    400,
    Array.from(
      { length: Math.floor(MAX_DELIVERY_PARTNER_ISSUE_TOTAL_BYTES / (17 * 1024 * 1024)) + 1 },
      (_value, index) => mp4File(17 * 1024 * 1024, `large-${index}.mp4`),
    ),
  );

  for (const [orderId, before] of lifecycleBefore) {
    const after = await orders.findOne({ _id: new Types.ObjectId(orderId) }) as JsonRecord | null;
    requireCondition(Boolean(after), 'A staging order disappeared during ticket testing');
    assert.equal(lifecycleSnapshot(after!), before, 'ticket reporting must not change order or dispatch lifecycle fields');
  }
  console.info('PASS: authenticated ticket API, validation, idempotency, concurrency, evidence, and order lifecycle');
  console.info(`PASS: ${runKeys.length} run-scoped idempotency keys prepared for exact cleanup`);
}

export async function runDeliveryPartnerIssueStagingIntegration(
  targets: DeliveryPartnerIssueStagingTargets,
): Promise<void> {
  configureProcessForStaging(targets);
  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);

  let platformConnection: Connection | undefined;
  let server: Server | undefined;
  let minioClient: MinioClient | undefined;
  let qcDb: mongoose.mongo.Db | undefined;
  let issueCollectionName = '';
  let probeObjectKey: string | undefined;
  let baselineObjectKeys = new Set<string>();
  let baselineObjectKeysCaptured = false;
  const cleanupKeys = new Set<string>();
  const cleanupObjectKeys = new Set<string>();
  let runError: unknown;

  try {
    const CustomerOrder = (await import('../models/CustomerOrder')).default;
    const DeliveryPartnerIssue = (await import('../models/DeliveryPartnerIssue')).default;
    const DeliveryPartnerIssueCounter = (await import('../models/DeliveryPartnerIssueCounter')).default;
    const DeliveryPartnerIssueCategory = (await import('../models/DeliveryPartnerIssueCategory')).default;
    const DeliveryPartnerIssueSubcategory = (await import('../models/DeliveryPartnerIssueSubcategory')).default;
    const { getPresignedReadUrl } = await import('../utils/storage');

    await mongoose.connect(targets.qcMongo.uri, {
      dbName: targets.qcMongo.database,
      autoIndex: false,
      autoCreate: false,
      serverSelectionTimeoutMS: 10_000,
      connectTimeoutMS: 10_000,
      maxPoolSize: 5,
      minPoolSize: 0,
    });
    qcDb = mongoose.connection.db;
    requireCondition(Boolean(qcDb), 'Connected QC MongoDB database handle was unavailable');
    await qcDb!.command({ ping: 1 });

    platformConnection = await mongoose.createConnection(targets.platformMongo.uri, {
      dbName: targets.platformMongo.database,
      autoIndex: false,
      autoCreate: false,
      serverSelectionTimeoutMS: 10_000,
      connectTimeoutMS: 10_000,
      maxPoolSize: 2,
      minPoolSize: 0,
    }).asPromise();
    await platformConnection.db!.command({ ping: 1 });

    const minioModule = await import('minio');
    minioClient = new minioModule.Client({
      endPoint: targets.minio.host,
      port: targets.minio.port,
      useSSL: targets.minio.useSsl,
      accessKey: targets.minio.accessKey,
      secretKey: targets.minio.secretKey,
      region: targets.minio.region,
    });
    requireCondition(
      await minioClient.bucketExists(targets.minio.evidenceBucket),
      'Dedicated staging evidence bucket does not exist; it was not created',
    );
    let bucketPolicy = '';
    try {
      bucketPolicy = await minioClient.getBucketPolicy(targets.minio.evidenceBucket);
    } catch (error) {
      if (!noPolicyError(error)) {
        throw new StagingIntegrationError('Could not inspect the dedicated staging evidence bucket policy');
      }
    }
    policyIsPrivate(bucketPolicy);

    const db = qcDb!;
    const issueCollection = db.collection(DeliveryPartnerIssue.collection.name);
    const counterCollection = db.collection(DeliveryPartnerIssueCounter.collection.name);
    const categoryCollection = db.collection(DeliveryPartnerIssueCategory.collection.name);
    const subcategoryCollection = db.collection(DeliveryPartnerIssueSubcategory.collection.name);
    const orderCollection = db.collection(CustomerOrder.collection.name);
    issueCollectionName = DeliveryPartnerIssue.collection.name;

    const issueIndexes = await readIndexes(db, issueCollectionName);
    requireCondition(
      hasExpectedIndex(issueIndexes, { ticketId: 1 }),
      'Required unique ticket-reference index is missing',
    );
    requireCondition(
      hasExpectedIndex(issueIndexes, { sellerId: 1, idempotencyKey: 1 }),
      'Required unique seller/idempotency index is missing',
    );
    const counterIndexes = await readIndexes(db, DeliveryPartnerIssueCounter.collection.name);
    requireCondition(
      counterIndexes.some((index) => index.name === '_id_' && index.unique === true),
      'Required unique ticket-counter index is missing',
    );
    const categoryIndexes = await readIndexes(db, DeliveryPartnerIssueCategory.collection.name);
    requireCondition(
      hasExpectedIndex(categoryIndexes, { categoryId: 1 }),
      'Required unique category index is missing',
    );
    const subcategoryIndexes = await readIndexes(db, DeliveryPartnerIssueSubcategory.collection.name);
    requireCondition(
      hasExpectedIndex(subcategoryIndexes, { subcategoryId: 1 }),
      'Required unique subcategory index is missing',
    );

    const seller = await db.collection('sellers').findOne({
      _id: new Types.ObjectId(targets.seller.id),
    });
    requireCondition(Boolean(seller), 'Configured staging seller does not exist');
    const fixtureIds = [
      targets.seller.orderId,
      targets.seller.otherSellerOrderId,
      targets.seller.unassignedOrderId,
    ];
    const fixtureOrders = await orderCollection.find({
      _id: { $in: fixtureIds.map((id) => new Types.ObjectId(id)) },
    }).toArray();
    requireCondition(fixtureOrders.length === fixtureIds.length, 'One or more configured staging order fixtures are missing');

    const subject = verifiedSellerSubject(targets);
    requireCondition(
      seller?.userId === subject,
      'The authenticated staging seller token must map directly to the configured seller account',
    );
    await assertTaxonomy(db, categoryCollection.collectionName, subcategoryCollection.collectionName);

    const runPrefix = `dpi:${targets.runId}:`;
    const runKeys = [
      'valid-optional',
      'valid-mandatory-evidence',
      'replay',
      'conflict',
      'same-key-concurrency',
      'distinct-concurrency-a',
      'distinct-concurrency-b',
      'wrong-seller',
      'client-partner-override',
      'missing-order',
      'unassigned-partner',
      'invalid-category',
      'invalid-subcategory',
      'category-subcategory-mismatch',
      'mandatory-evidence-missing',
      'unsupported-evidence',
      'mismatched-evidence',
      'invalid-signature',
      'oversized-image',
      'oversized-video',
      'oversized-voice-note',
      'too-many-files',
      'aggregate-too-large',
    ].map((suffix) => `${runPrefix}${suffix}`);
    const existingRunTicket = await issueCollection.findOne({
      idempotencyKey: { $in: runKeys },
    });
    requireCondition(!existingRunTicket, 'This staging run ID has already been used; choose a fresh unique ID');

    baselineObjectKeys = await bucketObjectNames(minioClient, targets.minio.evidenceBucket);
    baselineObjectKeysCaptured = true;
    probeObjectKey = `${EVIDENCE_PREFIX}${targets.runId}/probe-${randomUUID()}.png`;
    cleanupObjectKeys.add(probeObjectKey);
    await minioClient.putObject(targets.minio.evidenceBucket, probeObjectKey, PNG_BYTES, PNG_BYTES.length, {
      'Content-Type': 'image/png',
      'x-amz-meta-staging-run-id': targets.runId,
    });
    const probeStat = await minioClient.statObject(targets.minio.evidenceBucket, probeObjectKey);
    assert.equal(probeStat.size, PNG_BYTES.length);
    assert.ok(
      Object.entries(probeStat.metaData || {}).some(
        ([name, value]) => name.toLowerCase() === 'x-amz-meta-staging-run-id' && value === targets.runId,
      ),
      'staging probe object must retain its run-id metadata',
    );
    await verifyAnonymousReadDenied(
      () => getPresignedReadUrl(targets.minio.evidenceBucket, probeObjectKey!),
      targets.minio.endpoint,
      targets.minio.evidenceBucket,
      probeObjectKey,
    );
    console.info('PASS: direct MinIO connection, pre-existing private bucket, metadata, anonymous denial, signed read');

    const started = await startLocalApi();
    server = started.server;
    await runApiScenarios(
      targets,
      started.url,
      db,
      orderCollection,
      issueCollection,
      minioClient,
      getPresignedReadUrl,
      cleanupKeys,
      cleanupObjectKeys,
    );
    const finalObjectKeys = await bucketObjectNames(minioClient, targets.minio.evidenceBucket);
    for (const objectKey of finalObjectKeys) {
      if (!baselineObjectKeys.has(objectKey) && objectKey.startsWith(EVIDENCE_PREFIX)) {
        cleanupObjectKeys.add(objectKey);
      }
    }
    console.info('PASS: MongoDB connectivity, taxonomy, indexes, and persisted ticket assertions');
  } catch (error) {
    runError = error;
  } finally {
    let cleanupFailed = false;
    if (qcDb && minioClient) {
      try {
        const issues = qcDb.collection(issueCollectionName || 'delivery_partner_issues');
        const trackedKeys = new Set(cleanupKeys);
        const tickets = await issues.find({
          idempotencyKey: { $in: [...trackedKeys] },
        }).toArray();
        for (const ticket of tickets) {
          const evidence = Array.isArray(ticket.evidence) ? ticket.evidence.map(asRecord) : [];
          for (const item of evidence) {
            if (
              item.storageProvider === 'minio' &&
              item.bucket === targets.minio.evidenceBucket &&
              typeof item.storageKey === 'string' &&
              item.storageKey.startsWith(EVIDENCE_PREFIX)
            ) {
              cleanupObjectKeys.add(item.storageKey);
            }
          }
        }

        if (baselineObjectKeysCaptured) {
          try {
            const currentObjects = await bucketObjectNames(minioClient, targets.minio.evidenceBucket);
            for (const objectKey of currentObjects) {
              if (!baselineObjectKeys.has(objectKey) && objectKey.startsWith(EVIDENCE_PREFIX)) {
                cleanupObjectKeys.add(objectKey);
              }
            }
          } catch {
            cleanupFailed = true;
          }
        }

        for (const objectKey of cleanupObjectKeys) {
          try {
            await minioClient.removeObject(targets.minio.evidenceBucket, objectKey);
            if (!(await verifyMissingObject(minioClient, targets.minio.evidenceBucket, objectKey))) {
              cleanupFailed = true;
            }
          } catch {
            cleanupFailed = true;
          }
        }

        if (!cleanupFailed) {
          for (const ticket of tickets) {
            if (
              typeof ticket.idempotencyKey === 'string' &&
              trackedKeys.has(ticket.idempotencyKey) &&
              ticket.idempotencyKey.startsWith(`dpi:${targets.runId}:`)
            ) {
              await issues.deleteOne({
                _id: ticket._id,
                  sellerId: ticket.sellerId,
                idempotencyKey: ticket.idempotencyKey,
              });
            }
          }
          const remainingTickets = await issues.countDocuments({
            idempotencyKey: { $in: [...trackedKeys] },
          });
          if (remainingTickets !== 0) cleanupFailed = true;
        }
      } catch {
        cleanupFailed = true;
      }
    }

    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    if (platformConnection) {
      try {
        await platformConnection.close();
      } catch {
        cleanupFailed = true;
      }
    }
    try {
      await mongoose.disconnect();
    } catch {
      cleanupFailed = true;
    }

    if (cleanupFailed && !runError) {
      runError = new StagingIntegrationError('Staging test cleanup did not complete; inspect the run-scoped resources manually');
    } else if (cleanupFailed) {
      runError = new StagingIntegrationError('Staging tests failed and cleanup did not complete; inspect run-scoped resources manually');
    }
  }

  if (runError) {
    if (runError instanceof StagingIntegrationError) throw runError;
    throw new StagingIntegrationError('Staging integration failed; diagnostic details are redacted');
  }
  console.info('PASS: run-scoped issue tickets and evidence objects cleaned; global ticket counter remains monotonic');
}
