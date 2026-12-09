import path from 'path';
import { AppError } from './response';

export const MAX_DELIVERY_PARTNER_ISSUE_FILES = 5;
export const MAX_DELIVERY_PARTNER_ISSUE_TOTAL_BYTES = 50 * 1024 * 1024;
export const MAX_DELIVERY_PARTNER_ISSUE_VIDEO_BYTES = 25 * 1024 * 1024;
export const MAX_DELIVERY_PARTNER_ISSUE_IMAGE_AUDIO_BYTES = 10 * 1024 * 1024;

export type DeliveryPartnerIssueEvidenceType = 'PHOTO' | 'VIDEO' | 'VOICE_NOTE';

const MIME_TYPES_BY_EXTENSION: Record<string, { type: DeliveryPartnerIssueEvidenceType; mimeTypes: string[] }> = {
  '.jpg': { type: 'PHOTO', mimeTypes: ['image/jpeg', 'image/jpg', 'image/pjpeg'] },
  '.jpeg': { type: 'PHOTO', mimeTypes: ['image/jpeg', 'image/jpg', 'image/pjpeg'] },
  '.png': { type: 'PHOTO', mimeTypes: ['image/png'] },
  '.webp': { type: 'PHOTO', mimeTypes: ['image/webp'] },
  '.mp4': { type: 'VIDEO', mimeTypes: ['video/mp4'] },
  '.mov': { type: 'VIDEO', mimeTypes: ['video/quicktime'] },
  '.mp3': { type: 'VOICE_NOTE', mimeTypes: ['audio/mpeg', 'audio/mp3'] },
  '.m4a': { type: 'VOICE_NOTE', mimeTypes: ['audio/mp4', 'audio/x-m4a'] },
  '.aac': { type: 'VOICE_NOTE', mimeTypes: ['audio/aac', 'audio/x-aac'] },
  '.wav': { type: 'VOICE_NOTE', mimeTypes: ['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave'] },
};

export interface ValidatedDeliveryPartnerIssueEvidence {
  file: Express.Multer.File;
  type: DeliveryPartnerIssueEvidenceType;
}

export function getDeliveryPartnerIssueEvidenceType(
  mimeType: string,
  originalFilename: string,
): DeliveryPartnerIssueEvidenceType | null {
  const extension = path.extname(originalFilename).toLowerCase();
  const allowed = MIME_TYPES_BY_EXTENSION[extension];
  if (!allowed || !allowed.mimeTypes.includes(mimeType.trim().toLowerCase())) return null;
  return allowed.type;
}

function hasIsoBaseMediaSignature(buffer: Buffer): boolean {
  return buffer.length >= 12 && buffer.toString('ascii', 4, 8) === 'ftyp';
}

function hasMp3Signature(buffer: Buffer): boolean {
  if (buffer.length >= 3 && buffer.toString('ascii', 0, 3) === 'ID3') return true;
  if (buffer.length < 4 || buffer[0] !== 0xff || (buffer[1] & 0xe0) !== 0xe0) return false;

  const version = (buffer[1] >> 3) & 0x03;
  const layer = (buffer[1] >> 1) & 0x03;
  const bitrate = (buffer[2] >> 4) & 0x0f;
  const sampleRate = (buffer[2] >> 2) & 0x03;
  return version !== 0x01 && layer !== 0 && bitrate !== 0 && bitrate !== 0x0f && sampleRate !== 0x03;
}

function hasAacSignature(buffer: Buffer): boolean {
  return (
    buffer.toString('ascii', 0, 4) === 'ADIF' ||
    (buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xf6) === 0xf0)
  );
}

function hasExpectedContentSignature(
  file: Express.Multer.File,
  type: DeliveryPartnerIssueEvidenceType,
): boolean {
  const buffer = file.buffer;
  const extension = path.extname(file.originalname).toLowerCase();

  if (type === 'PHOTO') {
    if (extension === '.jpg' || extension === '.jpeg') {
      return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    }
    if (extension === '.png') {
      return buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    }
    return (
      extension === '.webp' &&
      buffer.length >= 12 &&
      buffer.toString('ascii', 0, 4) === 'RIFF' &&
      buffer.toString('ascii', 8, 12) === 'WEBP'
    );
  }

  if (type === 'VIDEO') {
    return extension === '.mov'
      ? hasIsoBaseMediaSignature(buffer) && buffer.toString('ascii', 8, 12) === 'qt  '
      : hasIsoBaseMediaSignature(buffer);
  }

  if (extension === '.mp3') return hasMp3Signature(buffer);
  if (extension === '.aac') return hasAacSignature(buffer);
  if (extension === '.wav') {
    return (
      buffer.length >= 12 &&
      ['RIFF', 'RIFX', 'RF64'].includes(buffer.toString('ascii', 0, 4)) &&
      buffer.toString('ascii', 8, 12) === 'WAVE'
    );
  }
  return hasIsoBaseMediaSignature(buffer);
}

export function validateDeliveryPartnerIssueEvidence(
  files: Express.Multer.File[],
): ValidatedDeliveryPartnerIssueEvidence[] {
  if (files.length > MAX_DELIVERY_PARTNER_ISSUE_FILES) {
    throw new AppError(`A maximum of ${MAX_DELIVERY_PARTNER_ISSUE_FILES} evidence files is allowed`, 400);
  }

  let totalSize = 0;
  const validated = files.map((file) => {
    if (!file.originalname.trim() || file.originalname.length > 255) {
      throw new AppError('Evidence filename must be between 1 and 255 characters', 400);
    }

    const type = getDeliveryPartnerIssueEvidenceType(file.mimetype, file.originalname);
    if (!type) {
      throw new AppError('Unsupported evidence file type', 400);
    }
    if (!hasExpectedContentSignature(file, type)) {
      throw new AppError('Evidence content does not match the declared file type', 400);
    }
    if (file.size < 1) {
      throw new AppError('Evidence files cannot be empty', 400);
    }

    const perFileLimit =
      type === 'VIDEO'
        ? MAX_DELIVERY_PARTNER_ISSUE_VIDEO_BYTES
        : MAX_DELIVERY_PARTNER_ISSUE_IMAGE_AUDIO_BYTES;
    if (file.size > perFileLimit) {
      const maxMb = perFileLimit / (1024 * 1024);
      throw new AppError(`${type === 'VIDEO' ? 'Video' : 'Photo or voice note'} files cannot exceed ${maxMb} MB`, 400);
    }

    totalSize += file.size;
    if (totalSize > MAX_DELIVERY_PARTNER_ISSUE_TOTAL_BYTES) {
      throw new AppError('Combined evidence files cannot exceed 50 MB per submission', 400);
    }

    return { file, type };
  });

  return validated;
}
