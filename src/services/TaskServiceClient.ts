import { env } from '../config/env';
import logger from '../config/logger';
import CustomerOrder from '../models/CustomerOrder';

/**
 * Thin client for the platform task-service.
 * Used to trigger auto-assign for Quick Commerce orders after payment.
 */

interface QcAutoAssignPayload {
  orderId: string;
  orderNumber: string;
  sellerId?: string;
  shopName?: string;
  shopCoordinates?: [number, number];
  shopAddress?: string;
}

interface QcAutoAssignResult {
  assigned: boolean;
  partner?: { uid: string; name: string; distKm?: number };
  reason?: string;
}

/**
 * Trigger auto-assign for a Quick Commerce order via the task-service.
 * Best-effort: task-service outage must not break payment flow.
 */
export async function triggerQcAutoAssign(payload: QcAutoAssignPayload): Promise<QcAutoAssignResult | null> {
  const baseUrl = env.TASK_SERVICE_URL?.trim();
  const serviceAuth = env.SERVICE_AUTH_TOKEN?.trim();

  if (!baseUrl || !serviceAuth) {
    logger.warn('triggerQcAutoAssign skipped — task-service URL / SERVICE_AUTH_TOKEN not configured', {
      orderId: payload.orderId,
    });
    return null;
  }

  const url = `${baseUrl.replace(/\/$/, '')}/api/v1/qc/internal/auto-assign`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Service-Auth': serviceAuth,
        'X-Service-Name': 'qcommerce-admin',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      logger.warn('triggerQcAutoAssign: task-service returned non-2xx', {
        orderId: payload.orderId,
        status: res.status,
        body: text.slice(0, 500),
      });
      return null;
    }

    const json: any = await res.json().catch(() => null);
    return json?.data ?? json ?? null;
  } catch (err: any) {
    clearTimeout(timeout);
    if (err?.name === 'AbortError') {
      logger.warn('triggerQcAutoAssign: task-service timed out', { orderId: payload.orderId });
    } else {
      logger.warn('triggerQcAutoAssign: task-service call failed', {
        orderId: payload.orderId,
        error: err?.message,
      });
    }
    return null;
  }
}

export interface QcNotifyAvailablePayload {
  orderId: string;
  orderNumber: string;
  sellerId?: string;
  shopName?: string;
  shopCoordinates?: [number, number];
  shopCity?: string;
  shopAddress?: string;
  deliveryFee?: number;
}

export interface QcNotifyAvailableResult {
  success: boolean;
  notifiedCount: number;
  candidateUids: string[];
  reason?: string;
}

export interface QcNotifyPartnerResult {
  success: boolean;
  notifiedCount: number;
  candidateUids: string[];
  pushStatus?: 'sent' | 'failed';
  partnerName?: string;
  partnerPhone?: string;
  distanceKm?: number | null;
  reason?: string;
  reasons?: string[];
}

export interface QcPartnerAssignmentResult {
  success?: boolean;
  order?: Record<string, unknown>;
  task?: Record<string, unknown>;
  partnerUid?: string;
  error?: string;
}

type QcPartnerMutationPayload = {
  orderId: string;
  partnerUid: string;
  partnerProfileId: string;
  partnerName?: string;
  partnerPhone?: string;
};

async function postQcPartnerMutation(
  route: string,
  payload: QcPartnerMutationPayload,
  failureMessage: string,
): Promise<QcPartnerAssignmentResult> {
  const baseUrl = env.TASK_SERVICE_URL?.trim();
  const serviceAuth = env.SERVICE_AUTH_TOKEN?.trim();
  if (!baseUrl || !serviceAuth) {
    throw new Error('Task Service URL or SERVICE_AUTH_TOKEN is not configured');
  }

  const url = `${baseUrl.replace(/\/$/, '')}/api/v1/admin/assignments/${route}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Service-Auth': serviceAuth,
        'X-Service-Name': 'qcommerce-admin',
        'X-User-Id': 'qcommerce-admin-service',
      },
      body: JSON.stringify({
        taskId: payload.orderId,
        partnerUid: payload.partnerUid,
        partnerProfileId: payload.partnerProfileId,
        partnerName: payload.partnerName,
        partnerPhone: payload.partnerPhone,
      }),
      signal: controller.signal,
    });
    clearTimeout(timeout);

    const json: any = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(json?.error || failureMessage);
    }
    return json?.data ?? json ?? { success: true };
  } catch (err: any) {
    clearTimeout(timeout);
    if (err?.name === 'AbortError') {
      throw new Error(`Task Service timed out: ${failureMessage.toLowerCase()}`);
    }
    throw err;
  }
}

export async function assignQcPartnerDirect(
  payload: QcPartnerMutationPayload,
): Promise<QcPartnerAssignmentResult> {
  return postQcPartnerMutation(
    'assign-qc-partner-direct',
    payload,
    'Task Service partner assignment failed',
  );
}

export async function reassignQcPartnerDirect(
  payload: QcPartnerMutationPayload,
): Promise<QcPartnerAssignmentResult> {
  return postQcPartnerMutation(
    'reassign-qc-partner-direct',
    payload,
    'Task Service partner reassignment failed',
  );
}

export async function unassignQcPartner(payload: {
  orderId: string;
  reason: string;
}): Promise<QcPartnerAssignmentResult> {
  const baseUrl = env.TASK_SERVICE_URL?.trim();
  const serviceAuth = env.SERVICE_AUTH_TOKEN?.trim();
  if (!baseUrl || !serviceAuth) {
    throw new Error('Task Service URL or SERVICE_AUTH_TOKEN is not configured');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(
      `${baseUrl.replace(/\/$/, '')}/api/v1/admin/assignments/unassign-qc-partner`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Service-Auth': serviceAuth,
          'X-Service-Name': 'qcommerce-admin',
          'X-User-Id': 'qcommerce-admin-service',
        },
        body: JSON.stringify({ taskId: payload.orderId, reason: payload.reason }),
        signal: controller.signal,
      },
    );
    const json: any = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(json?.error || 'Task Service partner unassignment failed');
    }
    return json?.data ?? json ?? { success: true };
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      throw new Error('Task Service timed out while unassigning the partner');
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export async function getQcPartnerEligibility(payload: {
  orderId: string;
  partnerUid: string;
  partnerProfileId: string;
  allowAssignedOrder?: boolean;
}) {
  const baseUrl = env.TASK_SERVICE_URL?.trim();
  const serviceAuth = env.SERVICE_AUTH_TOKEN?.trim();
  if (!baseUrl || !serviceAuth) {
    throw new Error('Task Service URL or SERVICE_AUTH_TOKEN is not configured');
  }

  const url =
    `${baseUrl.replace(/\/$/, '')}/api/v1/admin/assignments/` +
    `qc-orders/${encodeURIComponent(payload.orderId)}/partner-eligibility/${encodeURIComponent(payload.partnerProfileId)}` +
    `?partnerUid=${encodeURIComponent(payload.partnerUid)}` +
    (payload.allowAssignedOrder ? '&allowAssignedOrder=true' : '');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(url, {
      headers: {
        'X-Service-Auth': serviceAuth,
        'X-Service-Name': 'qcommerce-admin',
        'X-User-Id': 'qcommerce-admin-service',
      },
      signal: controller.signal,
    });
    const json: any = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(json?.error || 'Partner eligibility check failed');
    }
    return json?.data ?? json;
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      throw new Error('Task Service timed out while checking partner eligibility');
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export type QcPartnerEligibilityBatchItem = {
  partnerUid: string;
  partnerProfileId: string;
  eligible: boolean;
  reasons: string[];
  checks: Record<string, boolean | number | null>;
};

export async function getQcPartnerEligibilityBatch(payload: {
  orderId: string;
  partners: Array<{ partnerUid: string; partnerProfileId: string }>;
  allowAssignedOrder?: boolean;
}): Promise<QcPartnerEligibilityBatchItem[]> {
  const baseUrl = env.TASK_SERVICE_URL?.trim();
  const serviceAuth = env.SERVICE_AUTH_TOKEN?.trim();
  if (!baseUrl || !serviceAuth) {
    throw new Error('Task Service URL or SERVICE_AUTH_TOKEN is not configured');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(
      `${baseUrl.replace(/\/$/, '')}/api/v1/admin/assignments/` +
        `qc-orders/${encodeURIComponent(payload.orderId)}/partner-eligibility`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Service-Auth': serviceAuth,
          'X-Service-Name': 'qcommerce-admin',
          'X-User-Id': 'qcommerce-admin-service',
        },
        body: JSON.stringify({
          partners: payload.partners,
          allowAssignedOrder: payload.allowAssignedOrder === true,
        }),
        signal: controller.signal,
      },
    );
    const json: any = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(json?.error || 'Partner eligibility batch check failed');
    }
    return json?.data ?? json;
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      throw new Error('Task Service timed out while checking partner eligibility');
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export async function getQcOrderById(orderId: string): Promise<Record<string, unknown>> {
  const baseUrl = env.TASK_SERVICE_URL?.trim();
  const serviceAuth = env.SERVICE_AUTH_TOKEN?.trim();
  if (!baseUrl || !serviceAuth) {
    throw new Error('Task Service URL or SERVICE_AUTH_TOKEN is not configured');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(
      `${baseUrl.replace(/\/$/, '')}/api/v1/admin/assignments/qc-orders/${encodeURIComponent(orderId)}`,
      {
        headers: {
          'X-Service-Auth': serviceAuth,
          'X-Service-Name': 'qcommerce-admin',
          'X-User-Id': 'qcommerce-admin-service',
        },
        signal: controller.signal,
      },
    );
    const json: any = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(json?.error || 'Task Service Quick Commerce order lookup failed');
    }

    const order = json?.data ?? json;
    if (!order || typeof order !== 'object') {
      throw new Error('Task Service did not return the Quick Commerce order');
    }
    return order as Record<string, unknown>;
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      throw new Error('Task Service timed out while loading the Quick Commerce order');
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Notify eligible partners via task-service that a new Quick Commerce order is available to apply.
 * Best-effort: task-service outage must not break payment confirmation.
 */
export async function notifyAvailableQcOrder(payload: QcNotifyAvailablePayload): Promise<QcNotifyAvailableResult | null> {
  const configuredBaseUrl = env.TASK_SERVICE_URL?.trim();
  const baseUrl =
    configuredBaseUrl ||
    (env.NODE_ENV === 'production' ? '' : 'http://localhost:4002');
  const serviceAuth = env.SERVICE_AUTH_TOKEN?.trim();

  if (!baseUrl || !serviceAuth) {
    logger.warn('notifyAvailableQcOrder skipped — task-service URL / SERVICE_AUTH_TOKEN not configured', {
      orderId: payload.orderId,
    });
    return null;
  }

  if (!configuredBaseUrl) {
    logger.info('notifyAvailableQcOrder: using local Task Service default', {
      orderId: payload.orderId,
    });
  }

  const url = `${baseUrl.replace(/\/$/, '')}/api/v1/qc/internal/notify-available`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Service-Auth': serviceAuth,
        'X-Service-Name': 'qcommerce-admin',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      logger.warn('notifyAvailableQcOrder: task-service returned non-2xx', {
        orderId: payload.orderId,
        status: res.status,
        body: text.slice(0, 500),
      });
      return null;
    }

    const json: any = await res.json().catch(() => null);
    const result = json?.data ?? json ?? null;
    logger.info('notifyAvailableQcOrder: Task Service dispatch result', {
      orderId: payload.orderId,
      success: result?.success,
      notifiedCount: result?.notifiedCount,
      reason: result?.reason,
    });
    return result;
  } catch (err: any) {
    clearTimeout(timeout);
    if (err?.name === 'AbortError') {
      logger.warn('notifyAvailableQcOrder: task-service timed out', { orderId: payload.orderId });
    } else {
      logger.warn('notifyAvailableQcOrder: task-service call failed', {
        orderId: payload.orderId,
        error: err?.message,
      });
    }
    return null;
  }
}

export async function notifyAvailableQcOrderOnce(
  payload: QcNotifyAvailablePayload,
): Promise<QcNotifyAvailableResult | null> {
  const claimedAt = new Date();
  const claimStaleBefore = new Date(claimedAt.getTime() - 60_000);
  let claimedOrder: { _id: unknown } | null;
  try {
    claimedOrder = await CustomerOrder.findOneAndUpdate(
      {
        _id: payload.orderId,
        paymentStatus: 'PAID',
        fulfillmentStatus: 'PENDING_ACCEPT',
        dispatchNotifiedAt: { $exists: false },
        partnerDispatchAttemptedAt: { $exists: false },
        $or: [
          { partnerDispatchClaimedAt: { $exists: false } },
          { partnerDispatchClaimedAt: { $lt: claimStaleBefore } },
        ],
      },
      { $set: { partnerDispatchClaimedAt: claimedAt } },
      { new: true },
    )
      .select('_id')
      .lean();
  } catch (error) {
    logger.error('notifyAvailableQcOrderOnce: failed to claim dispatch', {
      orderId: payload.orderId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }

  if (!claimedOrder) return null;

  const claimFilter = { _id: claimedOrder._id, partnerDispatchClaimedAt: claimedAt };
  try {
    const result = await notifyAvailableQcOrder(payload);
    if (!result || !result.success) {
      await CustomerOrder.updateOne(claimFilter, {
        $unset: { partnerDispatchClaimedAt: 1 },
      });
      return result;
    }

    await CustomerOrder.updateOne(claimFilter, {
      $set: { partnerDispatchAttemptedAt: new Date() },
      $unset: { partnerDispatchClaimedAt: 1 },
    });
    return result;
  } catch (error) {
    await CustomerOrder.updateOne(claimFilter, {
      $unset: { partnerDispatchClaimedAt: 1 },
    }).catch((releaseError) => {
      logger.error('notifyAvailableQcOrderOnce: failed to release dispatch claim', {
        orderId: payload.orderId,
        error: releaseError instanceof Error ? releaseError.message : String(releaseError),
      });
    });
    logger.error('notifyAvailableQcOrderOnce: dispatch failed', {
      orderId: payload.orderId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function notifyQcPartner(payload: QcNotifyAvailablePayload & {
  partnerUid: string;
  partnerProfileId: string;
}): Promise<QcNotifyPartnerResult> {
  const baseUrl = env.TASK_SERVICE_URL?.trim();
  const serviceAuth = env.SERVICE_AUTH_TOKEN?.trim();
  if (!baseUrl || !serviceAuth) {
    throw new Error('Task Service URL or SERVICE_AUTH_TOKEN is not configured');
  }

  const url = `${baseUrl.replace(/\/$/, '')}/api/v1/qc/internal/notify-partner`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Service-Auth': serviceAuth,
        'X-Service-Name': 'qcommerce-admin',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const json: any = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(json?.error || 'Task Service targeted partner notification failed');
    }
    if (!json?.data) {
      throw new Error('Task Service returned no targeted notification result');
    }
    return json.data;
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      throw new Error('Task Service timed out while notifying the partner');
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

