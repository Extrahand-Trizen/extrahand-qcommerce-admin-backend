import jwt from 'jsonwebtoken';

export interface DeliveryPartnerIssueStagingTargets {
  /** Unique format: dpi-phase2-YYYYMMDD-<3-24 character suffix>. */
  runId: string;
  qcMongo: { uri: string; host: string; database: string };
  platformMongo: { uri: string; host: string; database: string };
  minio: {
    host: string;
    port: number;
    useSsl: boolean;
    endpoint: string;
    region: string;
    evidenceBucket: string;
    accessKey: string;
    secretKey: string;
  };
  seller: {
    id: string;
    token: string;
    jwtSecret: string;
    accessTokenSecret: string;
    tokenIssuer: string;
    tokenAudience: string;
    orderId: string;
    otherSellerOrderId: string;
    unassignedOrderId: string;
  };
}

export class StagingTargetConfigurationError extends Error {
  constructor(readonly problems: string[]) {
    super(`Staging target configuration rejected: ${problems.join('; ')}`);
    this.name = 'StagingTargetConfigurationError';
  }
}

function requiredValue(
  source: NodeJS.ProcessEnv,
  name: string,
  problems: string[],
): string {
  const value = source[name]?.trim();
  if (!value) {
    problems.push(`${name} is required`);
    return '';
  }
  return value;
}

function parseMongoTarget(
  uri: string,
  database: string,
  label: string,
  problems: string[],
): { uri: string; host: string; database: string } {
  try {
    const parsed = new URL(uri);
    if (!['mongodb:', 'mongodb+srv:'].includes(parsed.protocol)) {
      problems.push(`${label} URI must use mongodb:// or mongodb+srv://`);
    }
    if (!parsed.username || !parsed.password) {
      problems.push(`${label} URI must contain dedicated staging credentials`);
    }
    if (!parsed.hostname.toLowerCase().includes('staging')) {
      problems.push(`${label} hostname must identify the staging environment`);
    }
    const uriDatabase = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
    if (uriDatabase !== database) {
      problems.push(`${label} URI database must match its explicit staging database name`);
    }
    if (!database.toLowerCase().includes('staging') || database.toLowerCase() === 'extrahand') {
      problems.push(`${label} database name must clearly identify staging`);
    }
    return { uri, host: parsed.hostname, database };
  } catch {
    problems.push(`${label} URI is invalid`);
    return { uri, host: '', database };
  }
}

export function validateDeliveryPartnerIssueStagingTargets(
  source: NodeJS.ProcessEnv,
): DeliveryPartnerIssueStagingTargets {
  const problems: string[] = [];

  if (source.DPI_STAGING_CONFIRMATION !== 'I_CONFIRM_ISOLATED_STAGING') {
    problems.push(
      'DPI_STAGING_CONFIRMATION must equal I_CONFIRM_ISOLATED_STAGING after confirming all targets are staging-only',
    );
  }

  const runId = requiredValue(source, 'DPI_STAGING_RUN_ID', problems);
  const runIdMatch = /^dpi-phase2-(\d{4})(\d{2})(\d{2})-([a-z0-9]{3,24})$/i.exec(runId);
  if (runId && !runIdMatch) {
    problems.push('DPI_STAGING_RUN_ID must use dpi-phase2-YYYYMMDD-<unique-suffix> format');
  } else if (runIdMatch) {
    const [, year, month, day] = runIdMatch;
    const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    if (
      date.getUTCFullYear() !== Number(year) ||
      date.getUTCMonth() !== Number(month) - 1 ||
      date.getUTCDate() !== Number(day)
    ) {
      problems.push('DPI_STAGING_RUN_ID must contain a valid calendar date');
    }
  }

  const qcDatabase = requiredValue(source, 'DPI_STAGING_MONGODB_DB', problems);
  const qcUri = requiredValue(source, 'DPI_STAGING_MONGODB_URI', problems);
  const platformDatabase = requiredValue(source, 'DPI_STAGING_PLATFORM_MONGODB_DB', problems);
  const platformUri = requiredValue(source, 'DPI_STAGING_PLATFORM_MONGODB_URI', problems);
  const qcMongo = parseMongoTarget(qcUri, qcDatabase, 'QC MongoDB', problems);
  const platformMongo = parseMongoTarget(
    platformUri,
    platformDatabase,
    'Platform MongoDB',
    problems,
  );
  if (qcDatabase && platformDatabase && qcDatabase === platformDatabase) {
    problems.push('QC and platform staging databases must have distinct names');
  }

  const endpoint = requiredValue(source, 'DPI_STAGING_MINIO_ENDPOINT', problems);
  const portValue = requiredValue(source, 'DPI_STAGING_MINIO_PORT', problems);
  const sslValue = requiredValue(source, 'DPI_STAGING_MINIO_USE_SSL', problems);
  const region = requiredValue(source, 'DPI_STAGING_MINIO_REGION_NAME', problems);
  const evidenceBucket = requiredValue(source, 'DPI_STAGING_MINIO_EVIDENCE_BUCKET', problems);
  const bucketIsolation = requiredValue(
    source,
    'DPI_STAGING_MINIO_BUCKET_EXCLUSIVE_CONFIRMATION',
    problems,
  );
  const accessKey = requiredValue(source, 'DPI_STAGING_MINIO_ACCESS_KEY', problems);
  const secretKey = requiredValue(source, 'DPI_STAGING_MINIO_SECRET_KEY', problems);
  const credentialsConfirmation = requiredValue(
    source,
    'DPI_STAGING_MINIO_CREDENTIALS_CONFIRMATION',
    problems,
  );
  const sellerId = requiredValue(source, 'DPI_STAGING_SELLER_ID', problems);
  const sellerToken = requiredValue(source, 'DPI_STAGING_SELLER_TOKEN', problems);
  const jwtSecret = requiredValue(source, 'DPI_STAGING_JWT_SECRET', problems);
  const accessTokenSecret = requiredValue(source, 'DPI_STAGING_ACCESS_TOKEN_SECRET', problems);
  const tokenIssuer = requiredValue(source, 'DPI_STAGING_TOKEN_ISSUER', problems);
  const tokenAudience = requiredValue(source, 'DPI_STAGING_TOKEN_AUDIENCE', problems);
  const orderId = requiredValue(source, 'DPI_STAGING_ORDER_ID', problems);
  const otherSellerOrderId = requiredValue(source, 'DPI_STAGING_OTHER_SELLER_ORDER_ID', problems);
  const unassignedOrderId = requiredValue(source, 'DPI_STAGING_UNASSIGNED_ORDER_ID', problems);
  for (const [label, value] of [
    ['DPI_STAGING_SELLER_ID', sellerId],
    ['DPI_STAGING_ORDER_ID', orderId],
    ['DPI_STAGING_OTHER_SELLER_ORDER_ID', otherSellerOrderId],
    ['DPI_STAGING_UNASSIGNED_ORDER_ID', unassignedOrderId],
  ] as const) {
    if (value && !/^[a-f0-9]{24}$/i.test(value)) {
      problems.push(`${label} must be a MongoDB ObjectId`);
    }
  }
  if (
    orderId &&
    otherSellerOrderId &&
    unassignedOrderId &&
    new Set([orderId.toLowerCase(), otherSellerOrderId.toLowerCase(), unassignedOrderId.toLowerCase()]).size !== 3
  ) {
    problems.push('The assigned, other-seller, and unassigned order fixtures must be distinct');
  }
  if (jwtSecret.length < 16) {
    problems.push('DPI_STAGING_JWT_SECRET must be at least 16 characters');
  }
  if (accessTokenSecret.length < 32) {
    problems.push('DPI_STAGING_ACCESS_TOKEN_SECRET must be at least 32 characters');
  }
  if (/^(root|minioadmin|admin)$/i.test(accessKey)) {
    problems.push('DPI_STAGING_MINIO_ACCESS_KEY must be a dedicated non-root staging identity');
  }

  let minioHost = '';
  try {
    const parsed = new URL(endpoint);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      problems.push('DPI_STAGING_MINIO_ENDPOINT must be an http(s) URL without embedded credentials');
    }
    if (!parsed.hostname.toLowerCase().includes('staging')) {
      problems.push('DPI_STAGING_MINIO_ENDPOINT hostname must identify staging');
    }
    if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
      problems.push('DPI_STAGING_MINIO_ENDPOINT must contain only the staging service origin');
    }
    minioHost = parsed.hostname;
    if (!parsed.port) {
      problems.push('DPI_STAGING_MINIO_ENDPOINT must include an explicit port');
    } else if (parsed.port !== portValue) {
      problems.push('DPI_STAGING_MINIO_PORT must match the endpoint port');
    }
    if (sslValue === 'true' && parsed.protocol !== 'https:') {
      problems.push('DPI_STAGING_MINIO_USE_SSL must match the endpoint protocol');
    }
    if (sslValue === 'false' && parsed.protocol !== 'http:') {
      problems.push('DPI_STAGING_MINIO_USE_SSL must match the endpoint protocol');
    }
  } catch {
    problems.push('DPI_STAGING_MINIO_ENDPOINT is invalid');
  }

  const port = Number(portValue);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    problems.push('DPI_STAGING_MINIO_PORT must be an integer from 1 to 65535');
  }
  if (!['true', 'false'].includes(sslValue)) {
    problems.push('DPI_STAGING_MINIO_USE_SSL must be true or false');
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(evidenceBucket) ||
      !evidenceBucket.includes('staging')) {
    problems.push('DPI_STAGING_MINIO_EVIDENCE_BUCKET must be a valid bucket name identifying staging');
  }
  if (bucketIsolation !== 'I_CONFIRM_BUCKET_EXCLUSIVE_TO_THIS_TEST') {
    problems.push(
      'DPI_STAGING_MINIO_BUCKET_EXCLUSIVE_CONFIRMATION must confirm the bucket is exclusive to this test',
    );
  }
  if (accessKey && accessKey.length < 8) {
    problems.push('DPI_STAGING_MINIO_ACCESS_KEY must be a dedicated staging credential');
  }
  if (secretKey && secretKey.length < 16) {
    problems.push('DPI_STAGING_MINIO_SECRET_KEY must be a dedicated staging credential');
  }
  if (credentialsConfirmation !== 'I_CONFIRM_SCOPED_NON_ROOT_CREDENTIALS') {
    problems.push(
      'DPI_STAGING_MINIO_CREDENTIALS_CONFIRMATION must confirm dedicated scoped non-root credentials',
    );
  }
  if (sellerToken && sellerId && jwtSecret.length >= 16 && accessTokenSecret.length >= 32) {
    let tokenSubject: string | undefined;
    for (const [secret, tokenType] of [
      [accessTokenSecret, 'platform'],
      [jwtSecret, 'qc'],
    ] as const) {
      try {
        const claims = jwt.verify(
          sellerToken,
          secret,
          tokenType === 'platform'
            ? { issuer: tokenIssuer, audience: tokenAudience }
            : undefined,
        ) as {
          sub?: string;
          role?: string;
          tokenType?: string;
          sellerId?: string;
        };
        const validSellerClaim = tokenType === 'platform'
          ? claims.sub
          : claims.tokenType === 'access' && claims.role === 'SELLER' && claims.sub;
        if (validSellerClaim && (!claims.sellerId || claims.sellerId === sellerId)) {
          tokenSubject = claims.sub;
          break;
        }
      } catch {
        // Check the next explicitly configured staging signing secret.
      }
    }
    if (!tokenSubject) {
      problems.push('DPI_STAGING_SELLER_TOKEN must be a valid token for the configured staging seller');
    }
  }

  if (problems.length) {
    throw new StagingTargetConfigurationError(problems);
  }

  return {
    runId,
    qcMongo,
    platformMongo,
    minio: {
      host: minioHost,
      port,
      useSsl: sslValue === 'true',
      endpoint,
      region,
      evidenceBucket,
      accessKey,
      secretKey,
    },
    seller: {
      id: sellerId,
      token: sellerToken,
      jwtSecret,
      accessTokenSecret,
      tokenIssuer,
      tokenAudience,
      orderId,
      otherSellerOrderId,
      unassignedOrderId,
    },
  };
}

