import multer from 'multer';
import { NextFunction, Request, Response } from 'express';
import { AppError } from '../utils/response';
import {
  getDeliveryPartnerIssueEvidenceType,
  MAX_DELIVERY_PARTNER_ISSUE_FILES,
  MAX_DELIVERY_PARTNER_ISSUE_TOTAL_BYTES,
  MAX_DELIVERY_PARTNER_ISSUE_VIDEO_BYTES,
} from '../utils/deliveryPartnerIssueEvidence';

const requestEvidenceBytes = new WeakMap<Request, number>();

const evidenceStorage: multer.StorageEngine = {
  _handleFile(req, file, callback) {
    const chunks: Buffer[] = [];
    let fileSize = 0;
    let completed = false;

    const fail = (err: Error): void => {
      if (completed) return;
      completed = true;
      file.stream.destroy();
      callback(err);
    };

    file.stream.on('data', (chunk: Buffer | string) => {
      if (completed) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const totalSize = requestEvidenceBytes.get(req) || 0;
      if (totalSize + buffer.length > MAX_DELIVERY_PARTNER_ISSUE_TOTAL_BYTES) {
        fail(new AppError('Combined evidence files cannot exceed 50 MB per submission', 400));
        return;
      }

      requestEvidenceBytes.set(req, totalSize + buffer.length);
      fileSize += buffer.length;
      chunks.push(buffer);
    });

    file.stream.once('error', fail);
    file.stream.once('end', () => {
      if (completed) return;
      completed = true;
      callback(null, { buffer: Buffer.concat(chunks), size: fileSize });
    });
  },
  _removeFile(_req, file, callback) {
    file.buffer = Buffer.alloc(0);
    callback(null);
  },
};

const evidenceParser = multer({
  storage: evidenceStorage,
  limits: {
    fileSize: MAX_DELIVERY_PARTNER_ISSUE_VIDEO_BYTES,
    files: MAX_DELIVERY_PARTNER_ISSUE_FILES,
    fields: 4,
    parts: MAX_DELIVERY_PARTNER_ISSUE_FILES + 4,
  },
  fileFilter: (_req, file, callback) => {
    if (!getDeliveryPartnerIssueEvidenceType(file.mimetype, file.originalname)) {
      callback(new AppError('Unsupported evidence file type', 400));
      return;
    }
    callback(null, true);
  },
}).array('evidence', MAX_DELIVERY_PARTNER_ISSUE_FILES);

export function uploadDeliveryPartnerIssueEvidence(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  evidenceParser(req, res, (err) => {
    if (!err) {
      next();
      return;
    }
    if (err instanceof multer.MulterError) {
      const message =
        err.code === 'LIMIT_FILE_SIZE'
          ? 'An evidence file cannot exceed 25 MB'
          : err.code === 'LIMIT_FILE_COUNT'
            ? `A maximum of ${MAX_DELIVERY_PARTNER_ISSUE_FILES} evidence files is allowed`
            : 'Invalid evidence upload';
      next(new AppError(message, 400));
      return;
    }
    next(err);
  });
}
