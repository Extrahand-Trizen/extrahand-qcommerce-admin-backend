import { NextFunction, Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import {
  createDeliveryPartnerIssue,
  getSellerDeliveryPartnerIssue,
  listSellerDeliveryPartnerIssues,
} from '../services/DeliveryPartnerIssueService';
import { AppError, success } from '../utils/response';

function parsePositiveInteger(value: unknown, field: string, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    throw new AppError(`${field} must be a positive integer`, 400);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) {
    throw new AppError(`${field} must not exceed ${maximum}`, 400);
  }
  return parsed;
}

export class DeliveryPartnerIssueController {
  static async list(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user?.sellerId) throw new AppError('Authenticated seller context is required', 403);
      const page = parsePositiveInteger(req.query.page, 'page', 1, 1_000_000);
      const limit = parsePositiveInteger(req.query.limit, 'limit', 20, 50);
      success(res, await listSellerDeliveryPartnerIssues(req.user.sellerId, page, limit));
    } catch (err) {
      next(err);
    }
  }

  static async get(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user?.sellerId) throw new AppError('Authenticated seller context is required', 403);
      success(
        res,
        await getSellerDeliveryPartnerIssue(req.user.sellerId, req.params.ticketId),
      );
    } catch (err) {
      next(err);
    }
  }

  static async create(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user?.sellerId) throw new AppError('Authenticated seller context is required', 403);
      const files = Array.isArray(req.files) ? req.files : [];
      const result = await createDeliveryPartnerIssue(
        req.body,
        files,
        req.get('Idempotency-Key'),
        {
          reporterId: req.user.sub,
          reporterRole: req.user.sellerRole || req.user.role,
          sellerId: req.user.sellerId,
        },
      );
      success(res, result.ticket, result.replayed ? 200 : 201);
    } catch (err) {
      next(err);
    }
  }
}
