import { Types } from 'mongoose';

export interface DeliveryPartnerAssignmentAttempt {
  attempt: number;
  partnerId?: Types.ObjectId | string | null;
  partnerUid?: string | null;
  partnerName?: string | null;
  assignedAt?: Date;
  status: string;
}

export interface DeliveryPartnerAssignmentOrder {
  partnerUid?: string | null;
  partnerId?: Types.ObjectId | string | null;
  partnerName?: string | null;
  assigneeUid?: string | null;
  assigneeId?: Types.ObjectId | string | null;
  assignedTo?: {
    userId?: string;
    profileId?: string;
    name?: string;
    assignedAt?: Date;
  };
  assignedToName?: string | null;
  assigneeName?: string | null;
  assignedHelperName?: string | null;
  assignmentStatus?: string;
  assignedAt?: Date;
  assignmentAttempts?: DeliveryPartnerAssignmentAttempt[];
}

export interface ReportableDeliveryPartnerAssignment {
  deliveryPartnerId: string;
  deliveryPartnerUid?: string;
  deliveryPartnerName?: string;
  assignmentReference?: { attempt?: number; status: string; assignedAt?: Date };
}

function nonEmptyString(value?: string | null): string | undefined {
  const normalized = value?.trim();
  return normalized || undefined;
}

function partnerIdString(value?: Types.ObjectId | string | null): string | undefined {
  if (value instanceof Types.ObjectId) return value.toString();
  return nonEmptyString(value);
}

export function resolveReportableDeliveryPartnerAssignment(
  order: DeliveryPartnerAssignmentOrder,
): ReportableDeliveryPartnerAssignment | null {
  const currentUid =
    nonEmptyString(order.partnerUid) ||
    nonEmptyString(order.assigneeUid) ||
    nonEmptyString(order.assignedTo?.userId) ||
    nonEmptyString(order.assignedTo?.profileId) ||
    undefined;
  const currentPartnerIdString = partnerIdString(order.partnerId) || partnerIdString(order.assigneeId);
  const assignmentAttempts = [...(order.assignmentAttempts || [])].sort(
    (left, right) => (right.attempt || 0) - (left.attempt || 0),
  );
  const attemptUid = (attempt: DeliveryPartnerAssignmentAttempt): string | undefined =>
    nonEmptyString(attempt.partnerUid);
  const attemptPartnerId = (attempt: DeliveryPartnerAssignmentAttempt): string | undefined =>
    partnerIdString(attempt.partnerId);
  const isReportableAttempt = (attempt: DeliveryPartnerAssignmentAttempt): boolean =>
    Boolean(attemptUid(attempt) || attemptPartnerId(attempt)) &&
    ['assigned', 'accepted'].includes(String(attempt.status || '').toLowerCase());
  const relevantAttempt =
    assignmentAttempts.find((attempt) => {
      if (!isReportableAttempt(attempt)) return false;
      if (currentUid) return attemptUid(attempt) === currentUid;
      if (currentPartnerIdString) return attemptPartnerId(attempt) === currentPartnerIdString;
      return true;
    }) ||
    (!currentUid && !currentPartnerIdString
      ? assignmentAttempts.find(isReportableAttempt)
      : undefined);

  const deliveryPartnerUid = currentUid || (relevantAttempt ? attemptUid(relevantAttempt) : undefined);
  const deliveryPartnerId =
    currentPartnerIdString ||
    (relevantAttempt ? attemptPartnerId(relevantAttempt) : undefined) ||
    deliveryPartnerUid;
  if (!deliveryPartnerId) return null;

  return {
    deliveryPartnerId,
    deliveryPartnerUid,
    deliveryPartnerName:
      nonEmptyString(order.partnerName) ||
      nonEmptyString(order.assignedTo?.name) ||
      nonEmptyString(order.assignedToName) ||
      nonEmptyString(order.assigneeName) ||
      nonEmptyString(order.assignedHelperName) ||
      (relevantAttempt ? nonEmptyString(relevantAttempt.partnerName) : undefined) ||
      undefined,
    assignmentReference: relevantAttempt
      ? {
          attempt: relevantAttempt.attempt,
          status: relevantAttempt.status,
          assignedAt: relevantAttempt.assignedAt,
        }
      : order.assignmentStatus
        ? {
            status: order.assignmentStatus,
            assignedAt: order.assignedAt || order.assignedTo?.assignedAt,
          }
        : undefined,
  };
}
