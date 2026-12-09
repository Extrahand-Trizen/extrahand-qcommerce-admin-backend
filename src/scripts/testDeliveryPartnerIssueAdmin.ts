import assert from 'node:assert/strict';
import fs from 'fs';
import DeliveryPartnerIssue from '../models/DeliveryPartnerIssue';
import { DELIVERY_PARTNER_ISSUE_PRIORITIES } from '../models/DeliveryPartnerIssueSubcategory';
import Seller from '../models/Seller';
import CustomerOrder from '../models/CustomerOrder';
import { AppError } from '../utils/response';
import {
  buildDeliveryPartnerIssueAdminListPipeline,
  getAdminDeliveryPartnerIssueDashboard,
  getAdminDeliveryPartnerIssueDetails,
  getAdminDeliveryPartnerIssueEvidence,
  listAdminDeliveryPartnerIssues,
  parseDeliveryPartnerIssueAdminQuery,
} from '../services/DeliveryPartnerIssueAdminService';
import { DELIVERY_PARTNER_ISSUE_STATUSES, IDeliveryPartnerIssue } from '../models/DeliveryPartnerIssue';
import { DELIVERY_PARTNER_ISSUE_EVIDENCE_SUBDIR } from '../utils/minioConfig';

function replaceStatic(target: object, name: string, value: unknown): () => void {
  const original = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { configurable: true, value });
  return () => {
    if (original) Object.defineProperty(target, name, original);
    else Reflect.deleteProperty(target, name);
  };
}

function assertAppErrorStatus(error: unknown, statusCode: number): boolean {
  return error instanceof AppError && error.statusCode === statusCode;
}

function expectInvalidQuery(query: Record<string, unknown>): void {
  assert.throws(
    () => parseDeliveryPartnerIssueAdminQuery(query),
    (error: unknown) => assertAppErrorStatus(error, 400),
  );
}

async function testQueryValidationAndCombinedFilters(): Promise<void> {
  const query = parseDeliveryPartnerIssueAdminQuery({
    page: '2',
    limit: '25',
    search: 'DPI-20260101-000001',
    status: 'IN_PROGRESS',
    categoryId: 'CAT01',
    subcategoryId: 'SUB01',
    priority: DELIVERY_PARTNER_ISSUE_PRIORITIES[0],
    dateFrom: '2026-01-01',
    dateTo: '2026-01-31',
    sortBy: 'updatedAt',
    sortOrder: 'asc',
  });
  assert.equal(query.page, 2);
  assert.equal(query.limit, 25);
  assert.equal(query.status, 'IN_PROGRESS');
  assert.equal(query.categoryId, 'CAT01');
  assert.equal(query.subcategoryId, 'SUB01');
  assert.equal(query.dateFrom, '2026-01-01');
  assert.equal(query.dateTo, '2026-01-31');

  const superAdminPipeline = buildDeliveryPartnerIssueAdminListPipeline(query, { role: 'SUPER_ADMIN' });
  const match = superAdminPipeline[0] as { $match: Record<string, unknown> };
  assert.deepEqual(match.$match, {
    status: 'IN_PROGRESS',
    categoryId: 'CAT01',
    subcategoryId: 'SUB01',
    priority: DELIVERY_PARTNER_ISSUE_PRIORITIES[0],
    createdAt: { $gte: new Date('2026-01-01T00:00:00.000Z'), $lt: new Date('2026-02-01T00:00:00.000Z') },
  });
  const searchStage = superAdminPipeline.find(
    (stage) => '$match' in stage && '$or' in (stage.$match as Record<string, unknown>),
  ) as { $match: { $or: Array<Record<string, RegExp>> } } | undefined;
  assert.ok(searchStage);
  assert.equal(searchStage.$match.$or.some((condition) => Object.values(condition).some((value) => value instanceof RegExp)), true);

  expectInvalidQuery({ status: 'FAKE_STATUS' });
  expectInvalidQuery({ priority: 'P99' });
  expectInvalidQuery({ page: '0' });
  expectInvalidQuery({ limit: '101' });
  expectInvalidQuery({ sortBy: 'untrustedField' });
  expectInvalidQuery({ page: '1', unexpected: 'value' });
  expectInvalidQuery({ dateFrom: '2026-02-30' });
  expectInvalidQuery({ dateFrom: '2026-02-02', dateTo: '2026-02-01' });
}

async function testSellerOperationsScope(): Promise<void> {
  const query = parseDeliveryPartnerIssueAdminQuery({ page: '1', limit: '10' });
  const scopedPipeline = buildDeliveryPartnerIssueAdminListPipeline(query, {
    role: 'SELLER_OPERATIONS_ADMIN',
    sub: '65a000000000000000000001',
  });
  assert.ok(
    scopedPipeline.some((stage) => '$match' in stage && Boolean((stage.$match as Record<string, unknown>)['_seller.assignedAdminId'])),
    'Seller operations list must include assigned-seller scope',
  );
  const unrestrictedPipeline = buildDeliveryPartnerIssueAdminListPipeline(query, { role: 'SUPER_ADMIN' });
  assert.equal(
    unrestrictedPipeline.some((stage) => '$match' in stage && '_seller.assignedAdminId' in (stage.$match as Record<string, unknown>)),
    false,
  );
}

async function testListAndDashboardUseDatabaseResults(): Promise<void> {
  let listPipeline: unknown;
  const restoreAggregate = replaceStatic(DeliveryPartnerIssue, 'aggregate', async (pipeline: unknown) => {
    listPipeline = pipeline;
    return [{
      items: [{
        ticketId: 'DPI-20260101-000001',
        orderId: '65a000000000000000000002',
        orderReference: 'ORDER-123',
        sellerId: '65a000000000000000000003',
        deliveryPartnerId: 'partner-1',
        category: { categoryId: 'CAT01', categoryName: 'Category' },
        subcategory: { subcategoryId: 'SUB01', subcategoryName: 'Subcategory' },
        priority: DELIVERY_PARTNER_ISSUE_PRIORITIES[0],
        status: 'NEW',
        evidenceCount: 1,
        createdAt: new Date('2026-01-01T10:00:00.000Z'),
        updatedAt: new Date('2026-01-01T10:00:00.000Z'),
      }],
      total: [{ value: 7 }],
    }];
  });
  try {
    const page = await listAdminDeliveryPartnerIssues(
      parseDeliveryPartnerIssueAdminQuery({ page: '2', limit: '1', status: 'NEW' }),
      { role: 'SUPER_ADMIN' },
    );
    assert.equal(page.items.length, 1);
    assert.equal(page.pagination.total, 7);
    assert.equal(page.pagination.totalPages, 7);
    assert.ok(Array.isArray(listPipeline));
  } finally {
    restoreAggregate();
  }

  let dashboardPipeline: unknown;
  const restoreDashboardAggregate = replaceStatic(DeliveryPartnerIssue, 'aggregate', async (pipeline: unknown) => {
    dashboardPipeline = pipeline;
    return [{
      total: [{ value: 3 }],
      createdToday: [{ value: 1 }],
      createdInRange: [{ value: 2 }],
      byStatus: [{ _id: 'NEW', count: 2 }, { _id: 'RESOLVED', count: 1 }],
      byPriority: [{ _id: DELIVERY_PARTNER_ISSUE_PRIORITIES[0], count: 1 }],
    }];
  });
  try {
    const dashboard = await getAdminDeliveryPartnerIssueDashboard(
      '2026-01-01',
      '2026-01-31',
      { role: 'SUPER_ADMIN' },
    );
    assert.equal(dashboard.total, 3);
    assert.equal(dashboard.createdToday, 1);
    assert.equal(dashboard.createdInRange, 2);
    assert.equal(dashboard.byStatus.length, DELIVERY_PARTNER_ISSUE_STATUSES.length);
    assert.equal(dashboard.byStatus.find((entry) => entry.status === 'NEW')?.count, 2);
    assert.equal(dashboard.byStatus.find((entry) => entry.status === 'CLOSED')?.count, 0);
    assert.equal(dashboard.byPriority.length, DELIVERY_PARTNER_ISSUE_PRIORITIES.length);
    assert.ok(Array.isArray(dashboardPipeline));
  } finally {
    restoreDashboardAggregate();
  }
}

async function testDetailsAndEvidenceAuthorization(): Promise<void> {
  await assert.rejects(
    getAdminDeliveryPartnerIssueDetails('invalid!', { role: 'SUPER_ADMIN' }),
    (error: unknown) => assertAppErrorStatus(error, 400),
  );
  const evidence = {
    type: 'PHOTO' as const,
    storageProvider: 'local' as const,
    storageKey: `${DELIVERY_PARTNER_ISSUE_EVIDENCE_SUBDIR}/private.jpg`,
    originalFilename: 'issue.jpg',
    mimeType: 'image/jpeg',
    fileSize: 10,
    uploadedAt: new Date('2026-01-01T10:00:00.000Z'),
  };
  const ticket = {
    ticketId: 'DPI-20260101-000001',
    sellerId: '65a000000000000000000003',
    orderId: '65a000000000000000000002',
    orderReference: 'ORDER-123',
    status: 'RESOLVED',
    priority: DELIVERY_PARTNER_ISSUE_PRIORITIES[0],
    categoryId: 'CAT01',
    categoryName: 'Category',
    categoryGroup: 'Group',
    subcategoryId: 'SUB01',
    subcategoryName: 'Subcategory',
    description: 'Reported issue',
    orderStatus: 'IN_PROGRESS',
    fulfillmentStatus: 'HANDED_OVER',
    deliveryPartnerId: 'partner-1',
    deliveryPartnerName: 'Partner One',
    evidence: [evidence],
    activities: [{
      type: 'RESOLUTION_RECORDED',
      at: new Date('2026-01-02T10:00:00.000Z'),
      actorRole: 'SUPER_ADMIN',
      actorName: 'Support Agent',
      toStatus: 'RESOLVED',
      remarks: 'Resolution recorded',
      actionTaken: 'Partner contacted',
      evidence: [],
    }],
    submittedAt: new Date('2026-01-01T10:00:00.000Z'),
    createdAt: new Date('2026-01-01T10:00:00.000Z'),
    updatedAt: new Date('2026-01-02T10:00:00.000Z'),
  } as unknown as IDeliveryPartnerIssue;
  const restoreFindOne = replaceStatic(DeliveryPartnerIssue, 'findOne', () => ({
    select: () => ({ lean: async () => ticket }),
    lean: async () => ticket,
  }));
  const restoreSellerFind = replaceStatic(Seller, 'findById', () => ({
    select: (fields: string) => ({
      lean: async () => fields.includes('assignedAdminId')
        ? { _id: ticket.sellerId, assignedAdminId: '65a000000000000000000004' }
        : {
            _id: ticket.sellerId,
            fullName: 'Seller Name',
            mobileNumber: '9876543210',
            email: 'seller@example.test',
          },
    }),
  }));
  const restoreOrderFind = replaceStatic(CustomerOrder, 'findById', () => ({
    select: () => ({
      lean: async () => ({
        _id: ticket.orderId,
        orderNumber: 'ORDER-123',
        status: 'DELIVERED',
        fulfillmentStatus: 'DELIVERED',
        items: [{ name: 'Item', quantity: 2 }],
        address: { city: 'Pune', state: 'MH', line1: 'must not be returned' },
        shopName: 'Store',
        shopAddress: 'Store Address',
        assignmentAttempts: [{
          partnerId: 'partner-1',
          partnerPhone: '9999999999',
          status: 'accepted',
        }],
      }),
    }),
  }));
  const originalFsAccess = Object.getOwnPropertyDescriptor(fs.promises, 'access');
  Object.defineProperty(fs.promises, 'access', { configurable: true, value: async () => undefined });
  try {
    const details = await getAdminDeliveryPartnerIssueDetails(ticket.ticketId, {
      sub: '65a000000000000000000004',
      role: 'SELLER_OPERATIONS_ADMIN',
    });
    assert.equal(details.ticket.status, 'RESOLVED');
    assert.equal(details.ticket.activities[0].toStatus, 'RESOLVED');
    assert.equal(details.ticket.activities[0].remarks, 'Resolution recorded');
    assert.equal(details.seller?.maskedPhone, '•••• 3210');
    assert.equal(details.order?.deliveryLocation.city, 'Pune');
    assert.equal('line1' in (details.order?.deliveryLocation || {}), false);
    assert.equal(details.deliveryPartner.maskedPhone, '•••• 9999');

    const source = await getAdminDeliveryPartnerIssueEvidence(
      ticket.ticketId,
      0,
      { sub: '65a000000000000000000004', role: 'SELLER_OPERATIONS_ADMIN' },
    );
    assert.equal(source.provider, 'local');
    assert.ok(source.filePath.endsWith('private.jpg'));
    await assert.rejects(
      getAdminDeliveryPartnerIssueEvidence(ticket.ticketId, 0, {
        sub: '65a000000000000000000005',
        role: 'SELLER_OPERATIONS_ADMIN',
      }),
      (error: unknown) => assertAppErrorStatus(error, 403),
    );

    await assert.rejects(
      getAdminDeliveryPartnerIssueEvidence(ticket.ticketId, 1, { role: 'SUPER_ADMIN' }),
      (error: unknown) => assertAppErrorStatus(error, 404),
    );
    const storedKey = evidence.storageKey;
    evidence.storageKey = `${DELIVERY_PARTNER_ISSUE_EVIDENCE_SUBDIR}/../outside.jpg`;
    await assert.rejects(
      getAdminDeliveryPartnerIssueEvidence(ticket.ticketId, 0, { role: 'SUPER_ADMIN' }),
      (error: unknown) => assertAppErrorStatus(error, 404),
    );
    evidence.storageKey = storedKey;
    const mimeType = evidence.mimeType;
    evidence.mimeType = 'text/html';
    await assert.rejects(
      getAdminDeliveryPartnerIssueEvidence(ticket.ticketId, 0, { role: 'SUPER_ADMIN' }),
      (error: unknown) => assertAppErrorStatus(error, 404),
    );
    evidence.mimeType = mimeType;
    await assert.rejects(
      getAdminDeliveryPartnerIssueDetails(ticket.ticketId, {
        sub: '65a000000000000000000005',
        role: 'SELLER_OPERATIONS_ADMIN',
      }),
      (error: unknown) => assertAppErrorStatus(error, 403),
    );

    const restoreMissingTicket = replaceStatic(DeliveryPartnerIssue, 'findOne', () => ({
      select: () => ({ lean: async () => null }),
      lean: async () => null,
    }));
    try {
      await assert.rejects(
        getAdminDeliveryPartnerIssueDetails(ticket.ticketId, { role: 'SUPER_ADMIN' }),
        (error: unknown) => assertAppErrorStatus(error, 404),
      );
    } finally {
      restoreMissingTicket();
    }
  } finally {
    restoreFindOne();
    restoreSellerFind();
    restoreOrderFind();
    if (originalFsAccess) Object.defineProperty(fs.promises, 'access', originalFsAccess);
    else Reflect.deleteProperty(fs.promises, 'access');
  }
}

async function run(): Promise<void> {
  await testQueryValidationAndCombinedFilters();
  await testSellerOperationsScope();
  await testListAndDashboardUseDatabaseResults();
  await testDetailsAndEvidenceAuthorization();
  console.log('Delivery partner issue admin service tests passed (offline; MongoDB and storage not connected).');
}

run().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
