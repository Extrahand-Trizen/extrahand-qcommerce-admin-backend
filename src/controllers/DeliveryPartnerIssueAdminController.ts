import fs from 'fs';
import path from 'path';
import { Request, Response, NextFunction } from 'express';
import { Readable } from 'stream';
import { AuthRequest } from '../middleware/auth';
import { success, AppError } from '../utils/response';
import { getMinioClient } from '../utils/storage';
import {
  getAdminDeliveryPartnerIssueDashboard,
  getAdminDeliveryPartnerIssueDetails,
  getAdminDeliveryPartnerIssueEvidence,
  isValidAdminTicketId,
  listAdminDeliveryPartnerIssues,
  parseDeliveryPartnerIssueAdminQuery,
} from '../services/DeliveryPartnerIssueAdminService';

function actorFromRequest(req: AuthRequest) {
  return req.user ? { sub: req.user.sub, role: req.user.role } : undefined;
}

function parseIndex(value: unknown, field: string): number {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new AppError(`Invalid ${field}`, 400);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new AppError(`Invalid ${field}`, 400);
  return parsed;
}

function parseRange(value: string | undefined, size: number): { start: number; end: number } | null {
  if (!value) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || (!match[1] && !match[2]) || size <= 0) return { start: -1, end: -1 };

  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return { start: -1, end: -1 };
    return { start: Math.max(0, size - suffixLength), end: size - 1 };
  }

  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : size - 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(requestedEnd) ||
    start < 0 ||
    start >= size ||
    requestedEnd < start
  ) {
    return { start: -1, end: -1 };
  }
  return { start, end: Math.min(requestedEnd, size - 1) };
}

function setEvidenceHeaders(
  res: Response,
  evidence: { originalFilename: string; mimeType: string; fileSize: number },
  size: number,
  range: { start: number; end: number } | null,
): void {
  const safeFilename = path.basename(evidence.originalFilename).replace(/[\r\n"\\]/g, '_');
  res.setHeader('Content-Type', evidence.mimeType.toLowerCase());
  res.setHeader('Content-Disposition', `inline; filename="${safeFilename}"; filename*=UTF-8''${encodeURIComponent(evidence.originalFilename)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Length', range ? range.end - range.start + 1 : size || evidence.fileSize);
  if (range) {
    res.status(206);
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
  }
}

function pipeEvidence(stream: Readable, res: Response, next: NextFunction): void {
  stream.once('error', (err) => {
    if (res.headersSent) {
      res.destroy(err);
      return;
    }
    next(err);
  });
  stream.pipe(res);
}

export class DeliveryPartnerIssueAdminController {
  static async list(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const query = parseDeliveryPartnerIssueAdminQuery(req.query as Record<string, unknown>);
      const result = await listAdminDeliveryPartnerIssues(query, actorFromRequest(req));
      success(res, result);
    } catch (err) {
      next(err);
    }
  }

  static async dashboard(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const unexpectedField = Object.keys(req.query).find(
        (field) => field !== 'dateFrom' && field !== 'dateTo',
      );
      if (unexpectedField) throw new AppError(`Unexpected query parameter: ${unexpectedField}`, 400);
      const query = parseDeliveryPartnerIssueAdminQuery({
        dateFrom: req.query.dateFrom,
        dateTo: req.query.dateTo,
      });
      const result = await getAdminDeliveryPartnerIssueDashboard(
        query.dateFrom,
        query.dateTo,
        actorFromRequest(req),
      );
      success(res, result);
    } catch (err) {
      next(err);
    }
  }

  static async details(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!isValidAdminTicketId(req.params.ticketId)) throw new AppError('Invalid ticket ID', 400);
      const result = await getAdminDeliveryPartnerIssueDetails(req.params.ticketId, actorFromRequest(req));
      success(res, result);
    } catch (err) {
      next(err);
    }
  }

  static async evidence(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const unexpectedField = Object.keys(req.query).find((field) => field !== 'activityIndex');
      if (unexpectedField) throw new AppError(`Unexpected query parameter: ${unexpectedField}`, 400);
      const ticketId = req.params.ticketId;
      if (!isValidAdminTicketId(ticketId)) throw new AppError('Invalid ticket ID', 400);
      const evidenceIndex = parseIndex(req.params.evidenceIndex, 'evidence index');
      const activityIndex = req.query.activityIndex === undefined
        ? undefined
        : parseIndex(req.query.activityIndex, 'activity index');
      const source = await getAdminDeliveryPartnerIssueEvidence(
        ticketId,
        evidenceIndex,
        actorFromRequest(req),
        activityIndex,
      );

      let size = source.evidence.fileSize;
      const minioClient = source.provider === 'minio' ? await getMinioClient() : undefined;
      if (source.provider === 'minio') {
        if (!minioClient) throw new Error('Private evidence storage is unavailable');
        let stat;
        try {
          stat = await minioClient.statObject(source.bucket, source.storageKey);
        } catch (err) {
          const code = typeof err === 'object' && err !== null && 'code' in err
            ? String((err as { code?: string }).code)
            : '';
          if (['NoSuchKey', 'NoSuchBucket', 'NotFound'].includes(code)) {
            throw new AppError('Evidence is unavailable', 404);
          }
          throw err;
        }
        size = stat.size;
      } else {
        const stat = await fs.promises.stat(source.filePath);
        size = stat.size;
      }

      const requestRange = typeof req.headers.range === 'string' ? req.headers.range : undefined;
      const range = parseRange(requestRange, size);
      if (range && (range.start < 0 || range.end < range.start)) {
        res.status(416).setHeader('Content-Range', `bytes */${size}`).end();
        return;
      }
      setEvidenceHeaders(res, source.evidence, size, range);

      let stream: Readable;
      if (source.provider === 'minio') {
        if (!minioClient) throw new Error('Private evidence storage is unavailable');
        stream = range
          ? await minioClient.getPartialObject(
              source.bucket,
              source.storageKey,
              range.start,
              range.end - range.start + 1,
            )
          : await minioClient.getObject(source.bucket, source.storageKey);
      } else {
        stream = fs.createReadStream(
          source.filePath,
          range ? { start: range.start, end: range.end } : undefined,
        );
      }
      pipeEvidence(stream, res, next);
    } catch (err) {
      next(err);
    }
  }
}
