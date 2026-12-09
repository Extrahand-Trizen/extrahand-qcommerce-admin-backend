import assert from 'node:assert/strict';
import { Readable } from 'stream';
import { Types } from 'mongoose';
import CustomerOrder from '../models/CustomerOrder';
import DeliveryPartnerIssue from '../models/DeliveryPartnerIssue';
import DeliveryPartnerIssueCounter from '../models/DeliveryPartnerIssueCounter';
import DeliveryPartnerIssueCategory from '../models/DeliveryPartnerIssueCategory';
import DeliveryPartnerIssueSubcategory from '../models/DeliveryPartnerIssueSubcategory';
import { AppError } from '../utils/response';
import { isPrivateSubdir } from '../utils/documentAccess';
import { getBucketForSubdir, isPrivateBucket, DELIVERY_PARTNER_ISSUE_EVIDENCE_SUBDIR } from '../utils/minioConfig';
import * as storage from '../utils/storage';
import {
  getDeliveryPartnerIssueEvidenceType,
  validateDeliveryPartnerIssueEvidence,
  MAX_DELIVERY_PARTNER_ISSUE_IMAGE_AUDIO_BYTES,
  MAX_DELIVERY_PARTNER_ISSUE_TOTAL_BYTES,
  MAX_DELIVERY_PARTNER_ISSUE_VIDEO_BYTES,
} from '../utils/deliveryPartnerIssueEvidence';
import {
  createDeliveryPartnerIssue,
  getSellerDeliveryPartnerIssue,
  listSellerDeliveryPartnerIssues,
} from '../services/DeliveryPartnerIssueService';

function makeFile(
  originalname: string,
  mimetype: string,
  size: number,
): Express.Multer.File {
  const signatures: Record<string, string> = {
    '.jpg': 'ffd8ff',
    '.jpeg': 'ffd8ff',
    '.png': '89504e470d0a1a0a',
    '.webp': '524946460000000057454250',
    '.mp4': '000000186674797069736f6d00000000',
    '.mov': '00000014667479707174202000000000',
    '.mp3': '49443304000000000000',
    '.m4a': '00000018667479704d34412000000000',
    '.aac': 'fff1508000000000',
    '.wav': '524946462400000057415645666d7420',
  };
  const extension = originalname.slice(originalname.lastIndexOf('.')).toLowerCase();
  const buffer = Buffer.from(signatures[extension] || '65766964656e6365', 'hex');
  return {
    fieldname: 'evidence',
    originalname,
    encoding: '7bit',
    mimetype,
    destination: '',
    filename: originalname,
    path: '',
    size,
    buffer,
    stream: Readable.from([buffer]),
  };
}

interface MockQuery {
  select: () => MockQuery;
  lean: () => Promise<unknown>;
}

interface MockListQuery {
  sort: (value: Record<string, number>) => MockListQuery;
  skip: (value: number) => MockListQuery;
  limit: (value: number) => MockListQuery;
  lean: () => Promise<unknown[]>;
}

function mockQuery(result: unknown): MockQuery {
  const query: MockQuery = {
    select: () => query,
    lean: async () => result,
  };
  return query;
}

function mockListQuery(result: unknown[]): MockListQuery {
  const query: MockListQuery = {
    sort: () => query,
    skip: () => query,
    limit: () => query,
    lean: async () => result,
  };
  return query;
}

function replaceStatic(target: object, name: string, value: unknown): () => void {
  const original = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { configurable: true, value });
  return () => {
    if (original) Object.defineProperty(target, name, original);
    else Reflect.deleteProperty(target, name);
  };
}

function assertAppErrorStatus(err: unknown, statusCode: number): boolean {
  return err instanceof AppError && err.statusCode === statusCode;
}

async function testEvidenceLimits(): Promise<void> {
  assert.equal(isPrivateSubdir(DELIVERY_PARTNER_ISSUE_EVIDENCE_SUBDIR), true);
  assert.equal(isPrivateBucket(getBucketForSubdir(DELIVERY_PARTNER_ISSUE_EVIDENCE_SUBDIR)), true);

  const validPhoto = makeFile('proof.jpg', 'image/jpeg', MAX_DELIVERY_PARTNER_ISSUE_IMAGE_AUDIO_BYTES);
  const validVideo = makeFile('proof.mp4', 'video/mp4', MAX_DELIVERY_PARTNER_ISSUE_VIDEO_BYTES);
  const validVoiceNote = makeFile('voice.m4a', 'audio/mp4', MAX_DELIVERY_PARTNER_ISSUE_IMAGE_AUDIO_BYTES);

  assert.equal(getDeliveryPartnerIssueEvidenceType(validPhoto.mimetype, validPhoto.originalname), 'PHOTO');
  assert.equal(getDeliveryPartnerIssueEvidenceType(validVideo.mimetype, validVideo.originalname), 'VIDEO');
  assert.equal(getDeliveryPartnerIssueEvidenceType(validVoiceNote.mimetype, validVoiceNote.originalname), 'VOICE_NOTE');
  assert.equal(validateDeliveryPartnerIssueEvidence([validPhoto, validVoiceNote]).length, 2);
  assert.equal(validateDeliveryPartnerIssueEvidence([validVideo, makeFile('proof-2.mp4', 'video/mp4', MAX_DELIVERY_PARTNER_ISSUE_VIDEO_BYTES)]).length, 2);
  assert.equal(
    validateDeliveryPartnerIssueEvidence(
      Array.from({ length: 5 }, (_value, index) => makeFile(`small-${index}.jpg`, 'image/jpeg', 1)),
    ).length,
    5,
  );
  assert.equal(
    validateDeliveryPartnerIssueEvidence([
      makeFile('proof.jpeg', 'image/jpeg', 8),
      makeFile('proof.png', 'image/png', 8),
      makeFile('proof.webp', 'image/webp', 8),
      makeFile('proof.mov', 'video/quicktime', 8),
    ]).length,
    4,
  );
  assert.equal(
    validateDeliveryPartnerIssueEvidence([
      makeFile('proof.mp3', 'audio/mpeg', 8),
      makeFile('proof.aac', 'audio/aac', 8),
      makeFile('proof.wav', 'audio/wav', 8),
    ]).length,
    3,
  );

  assert.throws(
    () =>
      validateDeliveryPartnerIssueEvidence([
        makeFile('large.png', 'image/png', MAX_DELIVERY_PARTNER_ISSUE_IMAGE_AUDIO_BYTES + 1),
      ]),
    (err: unknown) => assertAppErrorStatus(err, 400),
  );
  assert.throws(
    () =>
      validateDeliveryPartnerIssueEvidence([
        makeFile('large.wav', 'audio/wav', MAX_DELIVERY_PARTNER_ISSUE_IMAGE_AUDIO_BYTES + 1),
      ]),
    (err: unknown) => assertAppErrorStatus(err, 400),
  );
  assert.throws(
    () =>
      validateDeliveryPartnerIssueEvidence([
        makeFile('large.mov', 'video/quicktime', MAX_DELIVERY_PARTNER_ISSUE_VIDEO_BYTES + 1),
      ]),
    (err: unknown) => assertAppErrorStatus(err, 400),
  );
  assert.throws(
    () =>
      validateDeliveryPartnerIssueEvidence([
        makeFile('one.mp4', 'video/mp4', MAX_DELIVERY_PARTNER_ISSUE_VIDEO_BYTES),
        makeFile('two.mp4', 'video/mp4', MAX_DELIVERY_PARTNER_ISSUE_VIDEO_BYTES),
        makeFile('three.mp4', 'video/mp4', 1),
      ]),
    (err: unknown) => assertAppErrorStatus(err, 400),
  );
  assert.throws(
    () =>
      validateDeliveryPartnerIssueEvidence(
        Array.from({ length: 6 }, (_value, index) => makeFile(`proof${index}.jpg`, 'image/jpeg', 1)),
      ),
    (err: unknown) => assertAppErrorStatus(err, 400),
  );
  assert.equal(MAX_DELIVERY_PARTNER_ISSUE_TOTAL_BYTES, 50 * 1024 * 1024);
  assert.throws(
    () => validateDeliveryPartnerIssueEvidence([makeFile('proof.jpg', 'application/pdf', 8)]),
    (err: unknown) => assertAppErrorStatus(err, 400),
  );
  const mismatchedContents = makeFile('fake.jpg', 'image/jpeg', 8);
  mismatchedContents.buffer = Buffer.from('%PDF-1.7');
  assert.throws(
    () => validateDeliveryPartnerIssueEvidence([mismatchedContents]),
    (err: unknown) => assertAppErrorStatus(err, 400),
  );
}

function testTicketModelValidation(): void {
  const validTicket = {
    ticketId: 'DPI-20261208-000001',
    orderId: new Types.ObjectId(),
    orderReference: 'QC-1001',
    sellerId: new Types.ObjectId(),
    storeId: 'store-123',
    orderStatus: 'DELIVERED',
    deliveryPartnerId: 'partner-uid-1',
    reporterId: 'seller-user-1',
    reporterRole: 'OWNER',
    categoryId: 'PARTNER_ARRIVAL_DELAY',
    categoryName: 'Partner Arrival & Delay',
    categoryGroup: 'Operational',
    subcategoryId: 'ARR01',
    subcategoryName: 'Delivery partner arrived late',
    priority: 'P2',
    evidenceRequirement: 'Optional',
    routingTeam: 'Pickup Operations',
    description: 'The delivery partner arrived late.',
    evidence: [],
    activities: [{
      type: 'TICKET_CREATED',
      at: new Date(),
      actorId: 'seller-user-1',
      actorRole: 'OWNER',
      toStatus: 'NEW',
    }],
    idempotencyKey: 'model-test-key',
    requestFingerprint: 'a'.repeat(64),
    submittedAt: new Date(),
  };

  assert.equal(new DeliveryPartnerIssue(validTicket).validateSync(), undefined);
  const invalidTicket = new DeliveryPartnerIssue({
    ...validTicket,
    status: 'UNKNOWN',
    priority: 'P4',
    evidence: [
      {
        type: 'PHOTO',
        storageProvider: 'local',
        storageKey: 'proof.jpg',
        originalFilename: 'proof.jpg',
        mimeType: 'image/jpeg',
        fileSize: MAX_DELIVERY_PARTNER_ISSUE_VIDEO_BYTES + 1,
        uploadedAt: new Date(),
      },
    ],
  });
  const errors = invalidTicket.validateSync()?.errors;
  assert.ok(errors?.status);
  assert.ok(errors?.priority);
  assert.ok(
    Object.keys(errors || {}).some((key) => key.includes('fileSize')),
    `Expected an evidence fileSize validation error, received: ${Object.keys(errors || {}).join(', ')}`,
  );

  const indexes = DeliveryPartnerIssue.schema.indexes();
  assert.ok(
    indexes.some(
      ([fields, options]) =>
        options.unique === true && fields.sellerId === 1 && fields.idempotencyKey === 1,
    ),
  );
  assert.ok(
    indexes.some(([fields, options]) => options.unique === true && fields.ticketId === 1),
  );
}

async function testTicketCreation(): Promise<void> {
  const sellerId = new Types.ObjectId();
  const orderId = new Types.ObjectId();
  const order = {
    _id: orderId,
    sellerId,
    shopId: 'store-123',
    orderNumber: 'QC-1001',
    status: 'DELIVERED',
    fulfillmentStatus: 'COMPLETED',
    fulfillmentEvents: [{ action: 'COMPLETED', by: 'system', at: new Date('2026-12-01T10:00:00Z') }],
    partnerUid: 'partner-uid-1',
    partnerName: 'Assigned Partner',
    assignmentStatus: 'assigned',
    assignmentAttempts: [{ attempt: 1, partnerUid: 'partner-uid-1', partnerName: 'Assigned Partner', status: 'accepted' }],
  };
  const category = {
    categoryId: 'PARTNER_ARRIVAL_DELAY',
    categoryName: 'Partner Arrival & Delay',
    categoryGroup: 'Operational',
  };
  let subcategory: Record<string, unknown> = {
    subcategoryId: 'ARR01',
    categoryId: 'PARTNER_ARRIVAL_DELAY',
    subcategoryName: 'Delivery partner arrived late',
    priority: 'P2',
    evidenceRequirement: 'Optional',
    routingTeam: 'Pickup Operations',
  };
  let existingTicket: Record<string, unknown> | null = null;
  const createdTicket: { value: Record<string, unknown> | null } = { value: null };
  const lastIdempotencyQuery: { value: Record<string, unknown> | null } = { value: null };
  const lastCategoryQuery: { value: Record<string, unknown> | null } = { value: null };
  const lastSubcategoryQuery: { value: Record<string, unknown> | null } = { value: null };
  const lastCounterCall: {
    filter: Record<string, unknown> | null;
    update: Record<string, unknown> | null;
    options: Record<string, unknown> | null;
  } = { filter: null, update: null, options: null };
  let counterCallCount = 0;
  let duplicateCounterUpsert = true;
  let createCount = 0;
  let orderLookupCount = 0;

  const restorers = [
    replaceStatic(CustomerOrder, 'findById', () => {
      orderLookupCount += 1;
      return mockQuery(order);
    }),
    replaceStatic(DeliveryPartnerIssue, 'findOne', (query: Record<string, unknown>) => {
      lastIdempotencyQuery.value = query;
      const matchesSellerAndKey =
        existingTicket &&
        String(existingTicket.sellerId) === String(query.sellerId) &&
        existingTicket.idempotencyKey === query.idempotencyKey;
      return mockQuery(matchesSellerAndKey ? existingTicket : null);
    }),
    replaceStatic(DeliveryPartnerIssue, 'create', async (document: Record<string, unknown>) => {
      createCount += 1;
      createdTicket.value = {
        ...document,
        _id: new Types.ObjectId(),
      };
      return createdTicket.value;
    }),
    replaceStatic(
      DeliveryPartnerIssueCounter,
      'findOneAndUpdate',
      async (
        filter: Record<string, unknown>,
        update: Record<string, unknown>,
        options: Record<string, unknown>,
      ) => {
        counterCallCount += 1;
        lastCounterCall.filter = filter;
        lastCounterCall.update = update;
        lastCounterCall.options = options;
        if (duplicateCounterUpsert) {
          duplicateCounterUpsert = false;
          throw Object.assign(new Error('simulated counter upsert race'), { code: 11000 });
        }
        return { sequence: 1 };
      },
    ),
    replaceStatic(DeliveryPartnerIssueCategory, 'findOne', (query: Record<string, unknown>) => {
      lastCategoryQuery.value = query;
      return mockQuery(category);
    }),
    replaceStatic(DeliveryPartnerIssueSubcategory, 'findOne', (query: Record<string, unknown>) => {
      lastSubcategoryQuery.value = query;
      return mockQuery(subcategory);
    }),
  ];

  const reporter = {
    reporterId: 'seller-user-1',
    reporterRole: 'OWNER',
    sellerId: String(sellerId),
  };
  const body = {
    orderId: String(orderId),
    categoryId: 'PARTNER_ARRIVAL_DELAY',
    subcategoryId: 'ARR01',
    description: 'The delivery partner arrived late.',
  };
  const idempotencyKey = 'test-submission-0001';

  try {
    await assert.rejects(
      createDeliveryPartnerIssue(body, [], undefined, reporter),
      (err: unknown) => assertAppErrorStatus(err, 400),
    );
    await assert.rejects(
      createDeliveryPartnerIssue(body, [], 'invalid/key', reporter),
      (err: unknown) => assertAppErrorStatus(err, 400),
    );
    await assert.rejects(
      createDeliveryPartnerIssue({ ...body, partnerId: 'untrusted-partner' }, [], idempotencyKey, reporter),
      (err: unknown) => assertAppErrorStatus(err, 400),
    );
    await assert.rejects(
      createDeliveryPartnerIssue({ ...body, orderId: 'not-an-object-id' }, [], idempotencyKey, reporter),
      (err: unknown) => assertAppErrorStatus(err, 400),
    );

    const restoreMissingOrder = replaceStatic(CustomerOrder, 'findById', () => mockQuery(null));
    try {
      await assert.rejects(
        createDeliveryPartnerIssue(body, [], 'test-submission-missing-order', reporter),
        (err: unknown) => assertAppErrorStatus(err, 404),
      );
    } finally {
      restoreMissingOrder();
    }

    const result = await createDeliveryPartnerIssue(body, [], idempotencyKey, reporter);
    assert.equal(result.replayed, false);
    assert.match(result.ticket.ticketId, /^DPI-\d{8}-000001$/);
    assert.equal(result.ticket.status, 'NEW');
    assert.equal(result.ticket.priority, 'P2');
    assert.equal(result.ticket.routingTeam, 'Pickup Operations');
    assert.equal(result.ticket.orderReference, 'QC-1001');
    assert.equal(createdTicket.value?.reporterId, reporter.reporterId);
    assert.equal(createdTicket.value?.sellerId, sellerId);
    assert.equal(createdTicket.value?.deliveryPartnerUid, 'partner-uid-1');
    assert.equal(createdTicket.value?.status, 'NEW');
    assert.equal(createdTicket.value?.categoryName, 'Partner Arrival & Delay');
    assert.equal(createdTicket.value?.categoryGroup, 'Operational');
    assert.equal(createdTicket.value?.subcategoryName, 'Delivery partner arrived late');
    assert.equal(createdTicket.value?.priority, 'P2');
    assert.equal(createdTicket.value?.evidenceRequirement, 'Optional');
    assert.equal(createdTicket.value?.routingTeam, 'Pickup Operations');
    const creationActivity = (createdTicket.value?.activities as Array<Record<string, unknown>>)[0];
    assert.equal(creationActivity.type, 'TICKET_CREATED');
    assert.equal(creationActivity.actorId, reporter.reporterId);
    assert.equal(creationActivity.actorRole, reporter.reporterRole);
    assert.equal(creationActivity.toStatus, 'NEW');
    assert.equal(String(lastIdempotencyQuery.value?.sellerId), String(sellerId));
    assert.equal(lastIdempotencyQuery.value?.idempotencyKey, idempotencyKey);
    assert.equal('reporterId' in (lastIdempotencyQuery.value || {}), false);
    assert.deepEqual(lastCategoryQuery.value, {
      categoryId: 'PARTNER_ARRIVAL_DELAY',
      isActive: true,
    });
    assert.deepEqual(lastSubcategoryQuery.value, {
      subcategoryId: 'ARR01',
      categoryId: 'PARTNER_ARRIVAL_DELAY',
      isActive: true,
    });
    assert.deepEqual(lastCounterCall.filter, { _id: 'delivery_partner_issue_ticket' });
    assert.deepEqual(lastCounterCall.update, { $inc: { sequence: 1 } });
    assert.deepEqual(lastCounterCall.options, { upsert: true, new: true });
    assert.equal(counterCallCount, 2);
    assert.equal(order.status, 'DELIVERED');
    assert.equal(order.fulfillmentStatus, 'COMPLETED');
    assert.equal(order.partnerUid, 'partner-uid-1');
    assert.equal(order.assignmentStatus, 'assigned');
    assert.equal(createCount, 1);

    existingTicket = createdTicket.value;
    const priorOrderLookupCount = orderLookupCount;
    const replay = await createDeliveryPartnerIssue(body, [], idempotencyKey, reporter);
    assert.equal(replay.replayed, true);
    assert.equal(replay.ticket.ticketId, result.ticket.ticketId);
    assert.equal(orderLookupCount, priorOrderLookupCount);
    assert.equal(createCount, 1);

    const secondReporterSameSeller = { ...reporter, reporterId: 'seller-staff-2' };
    const sellerScopedReplay = await createDeliveryPartnerIssue(
      body,
      [],
      idempotencyKey,
      secondReporterSameSeller,
    );
    assert.equal(sellerScopedReplay.replayed, true);
    assert.equal(sellerScopedReplay.ticket.ticketId, result.ticket.ticketId);
    await assert.rejects(
      createDeliveryPartnerIssue(body, [], idempotencyKey, {
        ...reporter,
        reporterId: 'another-seller-user',
        sellerId: String(new Types.ObjectId()),
      }),
      (err: unknown) => assertAppErrorStatus(err, 403),
    );

    await assert.rejects(
      createDeliveryPartnerIssue(
        { ...body, description: 'A different issue description.' },
        [],
        idempotencyKey,
        reporter,
      ),
      (err: unknown) => assertAppErrorStatus(err, 409),
    );

    existingTicket = null;
    const historyOnlyOrder = {
      ...order,
      partnerUid: null,
      partnerName: null,
      assignmentStatus: 'pending',
      assignmentAttempts: [
        { attempt: 3, partnerUid: 'history-partner-uid', partnerName: 'Historical Active Partner', status: 'accepted' },
      ],
    };
    const restoreHistoryOrder = replaceStatic(CustomerOrder, 'findById', () => mockQuery(historyOnlyOrder));
    try {
      const historyAssignment = await createDeliveryPartnerIssue(
        body,
        [],
        'test-assignment-history',
        reporter,
      );
      assert.equal(historyAssignment.replayed, false);
      assert.equal(createdTicket.value?.deliveryPartnerUid, 'history-partner-uid');
      assert.equal(createdTicket.value?.deliveryPartnerName, 'Historical Active Partner');
    } finally {
      restoreHistoryOrder();
    }

    let idempotencyLookupCount = 0;
    let deleteCount = 0;
    const restoreRaceFind = replaceStatic(DeliveryPartnerIssue, 'findOne', () => {
      idempotencyLookupCount += 1;
      return mockQuery(
        idempotencyLookupCount === 1
          ? null
          : { requestFingerprint: 'b'.repeat(64) },
      );
    });
    const duplicateKeyError = Object.assign(new Error('Duplicate idempotency key'), { code: 11000 });
    const restoreRaceCreate = replaceStatic(DeliveryPartnerIssue, 'create', async () => {
      throw duplicateKeyError;
    });
    const restoreUpload = replaceStatic(storage, 'uploadFile', async () => ({
      url: 'http://localhost/uploads/delivery-partner-issue-evidence/proof.jpg',
      fileName: 'proof.jpg',
      mimeType: 'image/jpeg',
      fileSize: 8,
    }));
    const restoreDelete = replaceStatic(storage, 'deleteFile', async () => {
      deleteCount += 1;
    });
    try {
      await assert.rejects(
        createDeliveryPartnerIssue(
          body,
          [makeFile('proof.jpg', 'image/jpeg', 8)],
          'test-submission-race',
          reporter,
        ),
        (err: unknown) => assertAppErrorStatus(err, 409),
      );
      assert.equal(deleteCount, 1);
    } finally {
      restoreDelete();
      restoreUpload();
      restoreRaceCreate();
      restoreRaceFind();
    }

    existingTicket = null;
    let failedWriteAttempts = 0;
    let failedWriteCleanupCount = 0;
    const restoreRetryCreate = replaceStatic(
      DeliveryPartnerIssue,
      'create',
      async (document: Record<string, unknown>) => {
        failedWriteAttempts += 1;
        if (failedWriteAttempts === 1) throw new Error('simulated ticket persistence failure');
        createdTicket.value = { ...document, _id: new Types.ObjectId() };
        return createdTicket.value;
      },
    );
    const restoreRetryUpload = replaceStatic(storage, 'uploadFile', async () => ({
      url: 'http://localhost/uploads/delivery-partner-issue-evidence/retry-proof.jpg',
      fileName: 'proof.jpg',
      mimeType: 'image/jpeg',
      fileSize: 8,
    }));
    const restoreRetryDelete = replaceStatic(storage, 'deleteFile', async () => {
      failedWriteCleanupCount += 1;
    });
    try {
      await assert.rejects(
        createDeliveryPartnerIssue(
          body,
          [makeFile('proof.jpg', 'image/jpeg', 8)],
          'test-retry-after-failure',
          reporter,
        ),
        (err: unknown) =>
          err instanceof Error && err.message === 'simulated ticket persistence failure',
      );
      assert.equal(failedWriteCleanupCount, 1);
      const retryAfterFailure = await createDeliveryPartnerIssue(
        body,
        [makeFile('proof.jpg', 'image/jpeg', 8)],
        'test-retry-after-failure',
        reporter,
      );
      assert.equal(retryAfterFailure.replayed, false);
      assert.equal(failedWriteAttempts, 2);
      assert.equal(failedWriteCleanupCount, 1);
    } finally {
      restoreRetryDelete();
      restoreRetryUpload();
      restoreRetryCreate();
    }

    subcategory = { ...subcategory, evidenceRequirement: 'Mandatory' };
    await assert.rejects(
      createDeliveryPartnerIssue(body, [], 'test-submission-0002', reporter),
      (err: unknown) => assertAppErrorStatus(err, 400),
    );

    let uploadedSubdirectory = '';
    let successfulEvidenceDeleteCount = 0;
    const restoreEvidenceUpload = replaceStatic(storage, 'uploadFile', async (_file: Express.Multer.File, subdir: string) => {
      uploadedSubdirectory = subdir;
      return {
        url: 'http://localhost/uploads/delivery-partner-issue-evidence/mandatory-proof.jpg',
        fileName: 'proof.jpg',
        mimeType: 'image/jpeg',
        fileSize: 8,
      };
    });
    const restoreEvidenceDelete = replaceStatic(storage, 'deleteFile', async () => {
      successfulEvidenceDeleteCount += 1;
    });
    try {
      const withEvidence = await createDeliveryPartnerIssue(
        body,
        [makeFile('proof.jpg', 'image/jpeg', 8)],
        'test-submission-with-evidence',
        reporter,
      );
      assert.equal(withEvidence.ticket.evidenceCount, 1);
      assert.equal(withEvidence.replayed, false);
      assert.equal(uploadedSubdirectory, 'delivery-partner-issue-evidence');
      const persistedEvidence = createdTicket.value?.evidence;
      assert.ok(Array.isArray(persistedEvidence));
      assert.equal(persistedEvidence[0].storageKey, 'delivery-partner-issue-evidence/mandatory-proof.jpg');
      assert.equal(createdTicket.value?.evidenceRequirement, 'Mandatory');
      assert.equal(successfulEvidenceDeleteCount, 0);
    } finally {
      restoreEvidenceDelete();
      restoreEvidenceUpload();
    }

    subcategory = { ...subcategory, evidenceRequirement: 'Optional' };
    const restoreMissingCategory = replaceStatic(DeliveryPartnerIssueCategory, 'findOne', () =>
      mockQuery(null),
    );
    try {
      await assert.rejects(
        createDeliveryPartnerIssue(body, [], 'test-submission-invalid-category', reporter),
        (err: unknown) => assertAppErrorStatus(err, 400),
      );
    } finally {
      restoreMissingCategory();
    }

    const restoreMissingSubcategory = replaceStatic(DeliveryPartnerIssueSubcategory, 'findOne', () =>
      mockQuery(null),
    );
    try {
      await assert.rejects(
        createDeliveryPartnerIssue(body, [], 'test-submission-invalid-subcategory', reporter),
        (err: unknown) => assertAppErrorStatus(err, 400),
      );
    } finally {
      restoreMissingSubcategory();
    }

    const otherSellerOrder = { ...order, sellerId: new Types.ObjectId() };
    const restoreOtherSellerOrder = replaceStatic(CustomerOrder, 'findById', () => mockQuery(otherSellerOrder));
    try {
      await assert.rejects(
        createDeliveryPartnerIssue(body, [], 'test-submission-0003', reporter),
        (err: unknown) => assertAppErrorStatus(err, 403),
      );
    } finally {
      restoreOtherSellerOrder();
    }

    const unassignedOrder = {
      ...order,
      partnerUid: '   ',
      partnerId: null,
      assignmentAttempts: [
        { attempt: 1, partnerUid: 'rejected-partner', status: 'rejected' },
        { attempt: 2, partnerUid: 'cancelled-partner', status: 'cancelled' },
      ],
    };
    const restoreUnassignedOrder = replaceStatic(CustomerOrder, 'findById', () => mockQuery(unassignedOrder));
    try {
      await assert.rejects(
        createDeliveryPartnerIssue(body, [], 'test-submission-0004', reporter),
        (err: unknown) => assertAppErrorStatus(err, 409),
      );
    } finally {
      restoreUnassignedOrder();
    }

    const simultaneousTicket: { value: Record<string, unknown> | null } = { value: null };
    let initialLookups = 0;
    let simultaneousCreateCount = 0;
    let simultaneousSequence = 0;
    const restoreConcurrentFind = replaceStatic(
      DeliveryPartnerIssue,
      'findOne',
      (query: Record<string, unknown>) => {
        if (initialLookups < 2) {
          initialLookups += 1;
          return mockQuery(null);
        }
        const storedTicket = simultaneousTicket.value;
        const matchesRequest =
          storedTicket &&
          String(storedTicket.sellerId) === String(query.sellerId) &&
          storedTicket.idempotencyKey === query.idempotencyKey;
        return mockQuery(matchesRequest ? storedTicket : null);
      },
    );
    const restoreConcurrentCreate = replaceStatic(
      DeliveryPartnerIssue,
      'create',
      async (document: Record<string, unknown>) => {
        simultaneousCreateCount += 1;
        if (simultaneousTicket.value) {
          throw Object.assign(new Error('Duplicate seller idempotency key'), { code: 11000 });
        }
        simultaneousTicket.value = { ...document, _id: new Types.ObjectId() };
        return simultaneousTicket.value;
      },
    );
    const restoreConcurrentCounter = replaceStatic(
      DeliveryPartnerIssueCounter,
      'findOneAndUpdate',
      async () => ({ sequence: ++simultaneousSequence }),
    );
    try {
      const simultaneousResults = await Promise.all([
        createDeliveryPartnerIssue(body, [], 'test-concurrent-key', reporter),
        createDeliveryPartnerIssue(body, [], 'test-concurrent-key', reporter),
      ]);
      assert.equal(initialLookups, 2);
      assert.equal(simultaneousCreateCount, 2);
      assert.equal(simultaneousResults[0].ticket.ticketId, simultaneousResults[1].ticket.ticketId);
      assert.equal(simultaneousResults.filter((item) => item.replayed).length, 1);
      assert.equal(simultaneousResults.filter((item) => !item.replayed).length, 1);
    } finally {
      restoreConcurrentCounter();
      restoreConcurrentCreate();
      restoreConcurrentFind();
    }
  } finally {
    for (const restore of restorers.reverse()) restore();
  }
}

async function testSellerTicketTracking(): Promise<void> {
  const sellerId = new Types.ObjectId();
  const otherSellerId = new Types.ObjectId();
  const now = new Date('2026-12-08T10:00:00.000Z');
  const ticketId = 'DPI-20261208-000009';
  const evidenceRecord = {
    type: 'PHOTO',
    storageProvider: 'local',
    storageKey: 'delivery-partner-issue-evidence/private.jpg',
    originalFilename: 'proof.jpg',
    mimeType: 'image/jpeg',
    fileSize: 1024,
    uploadedAt: now,
  };
  const ticket = {
    ticketId,
    status: 'WAITING_FOR_SELLER',
    orderId: new Types.ObjectId(),
    orderReference: 'QC-1009',
    sellerId,
    deliveryPartnerName: 'Assigned Partner',
    categoryId: 'PARTNER_ARRIVAL_DELAY',
    categoryName: 'Partner Arrival & Delay',
    categoryGroup: 'Operational',
    subcategoryId: 'ARR01',
    subcategoryName: 'Delivery partner arrived late',
    priority: 'P2',
    evidenceRequirement: 'Optional',
    routingTeam: 'Pickup Operations',
    description: 'The delivery partner arrived late.',
    evidence: [evidenceRecord],
    activities: [
      {
        type: 'TICKET_CREATED',
        at: new Date('2026-12-08T09:00:00.000Z'),
        actorId: 'seller-user',
        actorRole: 'OWNER',
        toStatus: 'NEW',
        evidence: [],
      },
      {
        type: 'ADDITIONAL_INFO_REQUESTED',
        at: now,
        actorId: 'support-user',
        actorRole: 'SUPPORT',
        toStatus: 'WAITING_FOR_SELLER',
        remarks: 'Please provide a photo of the pickup location.',
        evidence: [evidenceRecord],
      },
    ],
    submittedAt: new Date('2026-12-08T09:00:00.000Z'),
    createdAt: new Date('2026-12-08T09:00:00.000Z'),
    updatedAt: now,
  };
  let listFilter: Record<string, unknown> | null = null;
  let detailFilter: Record<string, unknown> | null = null;
  let countFilter: Record<string, unknown> | null = null;

  const restorers = [
    replaceStatic(DeliveryPartnerIssue, 'find', (filter: Record<string, unknown>) => {
      listFilter = filter;
      return mockListQuery([ticket]);
    }),
    replaceStatic(DeliveryPartnerIssue, 'countDocuments', async (filter: Record<string, unknown>) => {
      countFilter = filter;
      return 21;
    }),
    replaceStatic(DeliveryPartnerIssue, 'findOne', (filter: Record<string, unknown>) => {
      detailFilter = filter;
      return mockQuery(
        String(filter.sellerId) === String(sellerId) && filter.ticketId === ticketId
          ? ticket
          : null,
      );
    }),
  ];

  try {
    const page = await listSellerDeliveryPartnerIssues(String(sellerId), 2, 10);
    assert.equal(page.items.length, 1);
    assert.equal(page.pagination.page, 2);
    assert.equal(page.pagination.limit, 10);
    assert.equal(page.pagination.total, 21);
    assert.equal(page.pagination.hasMore, true);
    assert.deepEqual(listFilter, { sellerId });
    assert.deepEqual(countFilter, { sellerId });
    assert.equal(page.items[0].latestActivity?.type, 'ADDITIONAL_INFO_REQUESTED');

    const details = await getSellerDeliveryPartnerIssue(String(sellerId), ticketId);
    assert.equal(details.description, ticket.description);
    assert.equal(details.status, 'WAITING_FOR_SELLER');
    assert.equal(details.activities.length, 2);
    assert.equal(details.activities[1].remarks, 'Please provide a photo of the pickup location.');
    assert.equal(details.activities[1].evidence[0].originalFilename, 'proof.jpg');
    assert.equal('storageKey' in details.activities[1].evidence[0], false);
    assert.equal(details.evidence[0].originalFilename, 'proof.jpg');
    assert.equal('storageKey' in details.evidence[0], false);
    assert.deepEqual(detailFilter, { sellerId, ticketId });

    await assert.rejects(
      getSellerDeliveryPartnerIssue(String(otherSellerId), ticketId),
      (err: unknown) => assertAppErrorStatus(err, 404),
    );
    await assert.rejects(
      listSellerDeliveryPartnerIssues('invalid-seller-id', 1, 20),
      (err: unknown) => assertAppErrorStatus(err, 403),
    );
  } finally {
    for (const restore of restorers.reverse()) restore();
  }
}

async function main(): Promise<void> {
  await testEvidenceLimits();
  testTicketModelValidation();
  await testTicketCreation();
  await testSellerTicketTracking();
  console.log('Validated ticket creation, seller-authorized tracking, activity history, evidence privacy, and pagination.');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
