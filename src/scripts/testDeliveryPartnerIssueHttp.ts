import assert from 'node:assert/strict';
import http, { IncomingHttpHeaders, Server } from 'node:http';
import express, { Request, Response, NextFunction } from 'express';
import app from '../app';
import { getAllowedCorsOrigins } from '../config/cors';
import { uploadDeliveryPartnerIssueEvidence } from '../middleware/deliveryPartnerIssueEvidenceUpload';
import deliveryPartnerIssueRoutes from '../routes/deliveryPartnerIssues';
import { AppError } from '../utils/response';
import { validateDeliveryPartnerIssueEvidence } from '../utils/deliveryPartnerIssueEvidence';
import deliveryPartnerIssueAdminRoutes from '../routes/deliveryPartnerIssueAdmin';
import AdminUser from '../models/AdminUser';
import DeliveryPartnerIssue from '../models/DeliveryPartnerIssue';
import { signAccessToken } from '../utils/jwt';

interface HttpResult {
  statusCode: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

interface MultipartFile {
  filename: string;
  mimeType: string;
  content: Buffer;
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Could not resolve ephemeral test server port'));
        return;
      }
      resolve(address.port);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

function replaceStatic(target: object, name: string, value: unknown): () => void {
  const original = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { configurable: true, value });
  return () => {
    if (original) Object.defineProperty(target, name, original);
    else Reflect.deleteProperty(target, name);
  };
}

function sendRequest(
  port: number,
  method: string,
  requestPath: string,
  headers: http.OutgoingHttpHeaders,
  body?: Buffer,
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    let responseStarted = false;
    const request = http.request(
      { host: '127.0.0.1', port, method, path: requestPath, headers },
      (response) => {
        responseStarted = true;
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer | string) =>
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
        );
        response.once('error', reject);
        response.once('end', () =>
          resolve({
            statusCode: response.statusCode || 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    request.once('error', (err) => {
      if (!responseStarted) reject(err);
    });
    if (body) request.write(body);
    request.end();
  });
}

function createMultipart(files: MultipartFile[]): { boundary: string; body: Buffer } {
  const boundary = `qc-issue-test-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];
  for (const file of files) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="evidence"; filename="${file.filename}"\r\n` +
          `Content-Type: ${file.mimeType}\r\n\r\n`,
      ),
      file.content,
      Buffer.from('\r\n'),
    );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { boundary, body: Buffer.concat(chunks) };
}

function createUploadTestApp(): express.Express {
  const uploadApp = express();
  uploadApp.post(
    '/evidence',
    uploadDeliveryPartnerIssueEvidence,
    (req: Request, res: Response, next: NextFunction) => {
      try {
        const files = Array.isArray(req.files) ? req.files : [];
        const validated = validateDeliveryPartnerIssueEvidence(files);
        res.status(201).json({ count: validated.length, totalBytes: files.reduce((total, file) => total + file.size, 0) });
      } catch (err) {
        next(err);
      }
    },
  );
  uploadApp.use(
    (err: Error, _req: Request, res: Response, _next: NextFunction): void => {
      if (err instanceof AppError) {
        res.status(err.statusCode).json({ success: false, error: err.message });
        return;
      }
      res.status(500).json({ success: false, error: 'Internal server error' });
    },
  );
  return uploadApp;
}

async function run(): Promise<void> {
  const allowedOrigin = getAllowedCorsOrigins()[0];
  assert.ok(allowedOrigin, 'The test requires at least one configured CORS origin');
  assert.ok(
    deliveryPartnerIssueRoutes.stack.some(
      (layer) => layer.route?.path === '/delivery-partner-issues',
    ),
    'Expected the seller ticket route to be registered',
  );
  assert.ok(
    deliveryPartnerIssueRoutes.stack.filter(
      (layer) => layer.route?.path === '/delivery-partner-issues',
    ).length >= 2,
    'Expected the seller ticket list GET route to be registered',
  );
  assert.ok(
    deliveryPartnerIssueRoutes.stack.some(
      (layer) => layer.route?.path === '/delivery-partner-issues/:ticketId',
    ),
    'Expected the seller ticket details GET route to be registered',
  );
  assert.ok(
    deliveryPartnerIssueAdminRoutes.stack.some((layer) => layer.route?.path === '/dashboard'),
    'Expected the admin ticket dashboard route to be registered',
  );
  assert.ok(
    deliveryPartnerIssueAdminRoutes.stack.some((layer) => layer.route?.path === '/'),
    'Expected the admin ticket listing route to be registered',
  );
  assert.ok(
    deliveryPartnerIssueAdminRoutes.stack.some(
      (layer) => layer.route?.path === '/:ticketId/evidence/:evidenceIndex',
    ),
    'Expected the authenticated admin evidence stream route to be registered',
  );
  assert.ok(
    deliveryPartnerIssueAdminRoutes.stack.some((layer) => layer.route?.path === '/:ticketId'),
    'Expected the admin ticket details route to be registered',
  );
  const adminHttpRoutes = deliveryPartnerIssueAdminRoutes.stack
    .filter((layer) => layer.route)
    .map((layer) => layer.route);
  assert.ok(
    adminHttpRoutes.every((route) => {
      if (!route) return false;
      const methods = Object.getOwnPropertyDescriptor(route, 'methods')?.value;
      return (
        typeof methods === 'object' &&
        methods !== null &&
        Object.getOwnPropertyDescriptor(methods, 'get')?.value === true &&
        ['post', 'patch', 'put', 'delete'].every(
          (method) => Object.getOwnPropertyDescriptor(methods, method)?.value !== true,
        )
      );
    }),
    'Admin ticket routes must remain read-only',
  );

  const appServer = http.createServer(app);
  const appPort = await listen(appServer);
  try {
    const preflight = await sendRequest(
      appPort,
      'OPTIONS',
      '/api/v1/seller/delivery-partner-issues',
      {
        Origin: allowedOrigin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,content-type,idempotency-key',
      },
    );
    assert.equal(preflight.statusCode, 204);
    assert.match(
      String(preflight.headers['access-control-allow-headers']).toLowerCase(),
      /idempotency-key/,
    );

    const unauthenticatedPost = await sendRequest(
      appPort,
      'POST',
      '/api/v1/seller/delivery-partner-issues',
      {
        Origin: allowedOrigin,
        'Idempotency-Key': 'http-test-key',
        'Content-Type': 'multipart/form-data; boundary=unused',
      },
    );
    assert.equal(unauthenticatedPost.statusCode, 401);
    assert.equal(JSON.parse(unauthenticatedPost.body.toString()).error, 'Authentication required');

    const unauthenticatedList = await sendRequest(
      appPort,
      'GET',
      '/api/v1/seller/delivery-partner-issues?page=1&limit=20',
      { Origin: allowedOrigin },
    );
    assert.equal(unauthenticatedList.statusCode, 401);

    const unauthenticatedDetails = await sendRequest(
      appPort,
      'GET',
      '/api/v1/seller/delivery-partner-issues/DPI-20261208-000009',
      { Origin: allowedOrigin },
    );
    assert.equal(unauthenticatedDetails.statusCode, 401);

    const unauthenticatedAdminList = await sendRequest(
      appPort,
      'GET',
      '/api/v1/admin/delivery-partner-issues',
      { Origin: allowedOrigin },
    );
    assert.equal(unauthenticatedAdminList.statusCode, 401);

    const unauthenticatedAdminEvidence = await sendRequest(
      appPort,
      'GET',
      '/api/v1/admin/delivery-partner-issues/DPI-20261208-000009/evidence/0',
      { Origin: allowedOrigin },
    );
    assert.equal(unauthenticatedAdminEvidence.statusCode, 401);

    const rolesById: Record<string, 'SUPER_ADMIN' | 'SELLER_OPERATIONS_ADMIN' | 'CATALOGUE_ADMIN'> = {
      '65a000000000000000000011': 'SUPER_ADMIN',
      '65a000000000000000000012': 'SELLER_OPERATIONS_ADMIN',
      '65a000000000000000000013': 'CATALOGUE_ADMIN',
    };
    const restoreAdminLookup = replaceStatic(AdminUser, 'findById', async (id: string) => ({
      isActive: true,
      status: 'active',
      role: rolesById[String(id)],
    }));
    const restoreIssueAggregate = replaceStatic(DeliveryPartnerIssue, 'aggregate', async () => [
      { items: [], total: [] },
    ]);
    try {
      for (const [adminId, role] of Object.entries(rolesById)) {
        const token = signAccessToken({
          sub: adminId,
          email: 'admin@example.test',
          name: 'Test Admin',
          role,
        });
        const adminList = await sendRequest(
          appPort,
          'GET',
          '/api/v1/admin/delivery-partner-issues?page=1&limit=20',
          { Origin: allowedOrigin, Authorization: `Bearer ${token}` },
        );
        assert.equal(
          adminList.statusCode,
          role === 'CATALOGUE_ADMIN' ? 403 : 200,
          `${role} should receive the correct ticket-list permission result`,
        );
      }
      const superAdminToken = signAccessToken({
        sub: '65a000000000000000000011',
        email: 'admin@example.test',
        name: 'Test Admin',
        role: 'SUPER_ADMIN',
      });
      const invalidDashboardQuery = await sendRequest(
        appPort,
        'GET',
        '/api/v1/admin/delivery-partner-issues/dashboard?unexpected=value',
        { Origin: allowedOrigin, Authorization: `Bearer ${superAdminToken}` },
      );
      assert.equal(invalidDashboardQuery.statusCode, 400);
      const invalidEvidenceQuery = await sendRequest(
        appPort,
        'GET',
        '/api/v1/admin/delivery-partner-issues/DPI-20261208-000009/evidence/0?unexpected=value',
        { Origin: allowedOrigin, Authorization: `Bearer ${superAdminToken}` },
      );
      assert.equal(invalidEvidenceQuery.statusCode, 400);
    } finally {
      restoreAdminLookup();
      restoreIssueAggregate();
    }

    const privateStaticFile = await sendRequest(
      appPort,
      'GET',
      '/uploads/delivery-partner-issue-evidence/no-access.jpg',
      { Origin: allowedOrigin },
    );
    assert.equal(privateStaticFile.statusCode, 403);
  } finally {
    await close(appServer);
  }

  const uploadServer = http.createServer(createUploadTestApp());
  const uploadPort = await listen(uploadServer);
  try {
    const validMultipart = createMultipart([
      { filename: 'proof.jpg', mimeType: 'image/jpeg', content: Buffer.from('ffd8ff', 'hex') },
    ]);
    const validUpload = await sendRequest(
      uploadPort,
      'POST',
      '/evidence',
      {
        'Content-Type': `multipart/form-data; boundary=${validMultipart.boundary}`,
        'Content-Length': validMultipart.body.length,
      },
      validMultipart.body,
    );
    assert.equal(validUpload.statusCode, 201);
    assert.equal(JSON.parse(validUpload.body.toString()).count, 1);

    const invalidContentMultipart = createMultipart([
      { filename: 'spoofed.jpg', mimeType: 'image/jpeg', content: Buffer.from('%PDF-1.7') },
    ]);
    const invalidContent = await sendRequest(
      uploadPort,
      'POST',
      '/evidence',
      {
        'Content-Type': `multipart/form-data; boundary=${invalidContentMultipart.boundary}`,
        'Content-Length': invalidContentMultipart.body.length,
      },
      invalidContentMultipart.body,
    );
    assert.equal(invalidContent.statusCode, 400);

    const invalidTypeMultipart = createMultipart([
      { filename: 'document.pdf', mimeType: 'application/pdf', content: Buffer.from('%PDF-1.7') },
    ]);
    const invalidType = await sendRequest(
      uploadPort,
      'POST',
      '/evidence',
      {
        'Content-Type': `multipart/form-data; boundary=${invalidTypeMultipart.boundary}`,
        'Content-Length': invalidTypeMultipart.body.length,
      },
      invalidTypeMultipart.body,
    );
    assert.equal(invalidType.statusCode, 400);

    const oversizedPhotoContent = Buffer.alloc(10 * 1024 * 1024 + 1);
    oversizedPhotoContent.set(Buffer.from('ffd8ff', 'hex'));
    const oversizedPhotoMultipart = createMultipart([
      { filename: 'large.jpg', mimeType: 'image/jpeg', content: oversizedPhotoContent },
    ]);
    const oversizedPhoto = await sendRequest(
      uploadPort,
      'POST',
      '/evidence',
      {
        'Content-Type': `multipart/form-data; boundary=${oversizedPhotoMultipart.boundary}`,
        'Content-Length': oversizedPhotoMultipart.body.length,
      },
      oversizedPhotoMultipart.body,
    );
    assert.equal(oversizedPhoto.statusCode, 400);

    const tooManyMultipart = createMultipart(
      Array.from({ length: 6 }, (_value, index) => ({
        filename: `proof-${index}.jpg`,
        mimeType: 'image/jpeg',
        content: Buffer.from('ffd8ff', 'hex'),
      })),
    );
    const tooManyFiles = await sendRequest(
      uploadPort,
      'POST',
      '/evidence',
      {
        'Content-Type': `multipart/form-data; boundary=${tooManyMultipart.boundary}`,
        'Content-Length': tooManyMultipart.body.length,
      },
      tooManyMultipart.body,
    );
    assert.equal(tooManyFiles.statusCode, 400);

    const oversizedVideoContent = Buffer.alloc(17 * 1024 * 1024, 0x20);
    oversizedVideoContent.set(Buffer.from('000000186674797069736f6d00000000', 'hex'));
    const oversizedTotalMultipart = createMultipart(
      Array.from({ length: 3 }, (_value, index) => ({
        filename: `clip-${index}.mp4`,
        mimeType: 'video/mp4',
        content: oversizedVideoContent,
      })),
    );
    const oversizedTotal = await sendRequest(
      uploadPort,
      'POST',
      '/evidence',
      {
        'Content-Type': `multipart/form-data; boundary=${oversizedTotalMultipart.boundary}`,
        'Content-Length': oversizedTotalMultipart.body.length,
      },
      oversizedTotalMultipart.body,
    );
    assert.equal(oversizedTotal.statusCode, 400);
  } finally {
    await close(uploadServer);
  }

  console.log('Validated seller/admin route registration and authentication, CORS preflight, private static blocking, and multipart evidence parsing.');
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
