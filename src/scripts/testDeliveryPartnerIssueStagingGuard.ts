import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import {
  StagingTargetConfigurationError,
  validateDeliveryPartnerIssueStagingTargets,
} from '../utils/deliveryPartnerIssueStagingGuard';
import { executeDeliveryPartnerIssueStagingTests } from './testDeliveryPartnerIssueStaging';
import { bucketPolicyAllowsAnonymousRead } from '../utils/minioPolicy';

const stagingAccessTokenSecret = 'staging-only-platform-access-token-secret-123';
const validConfig: NodeJS.ProcessEnv = {
  DPI_STAGING_CONFIRMATION: 'I_CONFIRM_ISOLATED_STAGING',
  DPI_STAGING_RUN_ID: 'dpi-phase2-20261208-001',
  DPI_STAGING_MONGODB_URI: 'mongodb://qc-user:qc-secret@qc-staging.example.test:27017/qc-staging',
  DPI_STAGING_MONGODB_DB: 'qc-staging',
  DPI_STAGING_PLATFORM_MONGODB_URI:
    'mongodb://platform-user:platform-secret@platform-staging.example.test:27017/platform-staging',
  DPI_STAGING_PLATFORM_MONGODB_DB: 'platform-staging',
  DPI_STAGING_MINIO_ENDPOINT: 'https://minio-staging.example.test:9000',
  DPI_STAGING_MINIO_PORT: '9000',
  DPI_STAGING_MINIO_USE_SSL: 'true',
  DPI_STAGING_MINIO_REGION_NAME: 'us-east-1',
  DPI_STAGING_MINIO_EVIDENCE_BUCKET: 'delivery-partner-evidence-staging',
  DPI_STAGING_MINIO_BUCKET_EXCLUSIVE_CONFIRMATION: 'I_CONFIRM_BUCKET_EXCLUSIVE_TO_THIS_TEST',
  DPI_STAGING_MINIO_ACCESS_KEY: 'staging-access-key',
  DPI_STAGING_MINIO_SECRET_KEY: 'staging-secret-key-value',
  DPI_STAGING_MINIO_CREDENTIALS_CONFIRMATION: 'I_CONFIRM_SCOPED_NON_ROOT_CREDENTIALS',
  DPI_STAGING_SELLER_ID: '507f1f77bcf86cd799439011',
  DPI_STAGING_SELLER_TOKEN: jwt.sign(
    { sub: 'staging-seller-user' },
    stagingAccessTokenSecret,
    {
      expiresIn: '1h',
      issuer: 'extrahand-user-service',
      audience: 'extrahand-clients',
    },
  ),
  DPI_STAGING_JWT_SECRET: 'staging-only-jwt-secret',
  DPI_STAGING_ACCESS_TOKEN_SECRET: stagingAccessTokenSecret,
  DPI_STAGING_TOKEN_ISSUER: 'extrahand-user-service',
  DPI_STAGING_TOKEN_AUDIENCE: 'extrahand-clients',
  DPI_STAGING_ORDER_ID: '507f1f77bcf86cd799439012',
  DPI_STAGING_OTHER_SELLER_ORDER_ID: '507f1f77bcf86cd799439013',
  DPI_STAGING_UNASSIGNED_ORDER_ID: '507f1f77bcf86cd799439014',
};

assert.throws(
  () => validateDeliveryPartnerIssueStagingTargets({}),
  StagingTargetConfigurationError,
);

const targets = validateDeliveryPartnerIssueStagingTargets(validConfig);
assert.equal(targets.qcMongo.database, 'qc-staging');
assert.equal(targets.platformMongo.database, 'platform-staging');
assert.equal(targets.minio.evidenceBucket, 'delivery-partner-evidence-staging');
assert.equal(targets.runId, 'dpi-phase2-20261208-001');

assert.throws(
  () => validateDeliveryPartnerIssueStagingTargets({
    ...validConfig,
    DPI_STAGING_CONFIRMATION: '',
    DPI_STAGING_MONGODB_DB: 'extrahand',
    DPI_STAGING_MONGODB_URI: 'mongodb://user:password@db.example.test/extrahand',
  }),
  (error: unknown) =>
    error instanceof StagingTargetConfigurationError &&
    error.problems.some((problem) => problem.includes('DPI_STAGING_CONFIRMATION')) &&
    error.problems.some((problem) => problem.includes('clearly identify staging')),
);

assert.throws(
  () => validateDeliveryPartnerIssueStagingTargets({
    ...validConfig,
    DPI_STAGING_RUN_ID: 'not-a-valid-run',
  }),
  (error: unknown) =>
    error instanceof StagingTargetConfigurationError &&
    error.problems.some((problem) => problem.includes('dpi-phase2-YYYYMMDD')),
);

assert.throws(
  () => validateDeliveryPartnerIssueStagingTargets({
    ...validConfig,
    DPI_STAGING_RUN_ID: 'dpi-phase2-20260230-001',
  }),
  (error: unknown) =>
    error instanceof StagingTargetConfigurationError &&
    error.problems.some((problem) => problem.includes('valid calendar date')),
);

assert.throws(
  () => validateDeliveryPartnerIssueStagingTargets({
    ...validConfig,
    DPI_STAGING_MONGODB_URI:
      'mongodb://qc-user:qc-secret@production.example.test:27017/qc-staging',
  }),
  (error: unknown) =>
    error instanceof StagingTargetConfigurationError &&
    error.problems.some((problem) => problem.includes('hostname must identify the staging')),
);

assert.throws(
  () => validateDeliveryPartnerIssueStagingTargets({
    ...validConfig,
    DPI_STAGING_MINIO_EVIDENCE_BUCKET: 'seller-doc',
  }),
  (error: unknown) =>
    error instanceof StagingTargetConfigurationError &&
    error.problems.some((problem) => problem.includes('identifying staging')),
);

assert.throws(
  () => validateDeliveryPartnerIssueStagingTargets({
    ...validConfig,
    DPI_STAGING_MINIO_SECRET_KEY: '',
  }),
  (error: unknown) =>
    error instanceof StagingTargetConfigurationError &&
    error.problems.some((problem) => problem.includes('DPI_STAGING_MINIO_SECRET_KEY')),
);

assert.throws(
  () => validateDeliveryPartnerIssueStagingTargets({
    ...validConfig,
    DPI_STAGING_SELLER_TOKEN: jwt.sign(
      { sub: 'staging-seller-user' },
      stagingAccessTokenSecret,
      {
        expiresIn: '1h',
        issuer: 'unexpected-issuer',
        audience: 'extrahand-clients',
      },
    ),
  }),
  (error: unknown) =>
    error instanceof StagingTargetConfigurationError &&
    error.problems.some((problem) => problem.includes('valid token for the configured staging seller')),
);

let connectionAttempts = 0;
const connector = async () => {
  connectionAttempts += 1;
};

async function verifyNoConnectionBeforeValidation(): Promise<void> {
  for (const invalidConfig of [
    {},
    { ...validConfig, DPI_STAGING_CONFIRMATION: '' },
    { ...validConfig, DPI_STAGING_MINIO_ACCESS_KEY: '' },
    {
      ...validConfig,
      DPI_STAGING_MONGODB_URI: '',
      MONGODB_URI: 'mongodb://app-config.example.test/extrahand',
      MINIO_ENDPOINT: 'https://app-config.example.test',
      MINIO_ACCESS_KEY: 'application-key',
      MINIO_SECRET_KEY: 'application-secret',
    },
    {
      ...validConfig,
      DPI_STAGING_RUN_ID: 'not-a-valid-run',
    },
    {
      ...validConfig,
      DPI_STAGING_MONGODB_URI:
        'mongodb://qc-user:qc-secret@production.example.test:27017/qc-staging',
    },
    {
      ...validConfig,
      DPI_STAGING_SELLER_TOKEN: jwt.sign(
        { sub: 'staging-seller-user' },
        stagingAccessTokenSecret,
        {
          expiresIn: '1h',
          issuer: 'unexpected-issuer',
          audience: 'extrahand-clients',
        },
      ),
    },
    {
      ...validConfig,
      DPI_STAGING_MINIO_ACCESS_KEY: '',
      DPI_STAGING_MINIO_SECRET_KEY: '',
      MINIO_ACCESS_KEY: 'application-key',
      MINIO_SECRET_KEY: 'application-secret',
      MINIO_ROOT_USER: 'application-root',
      MINIO_ROOT_PASSWORD: 'application-root-secret',
    },
  ]) {
    await assert.rejects(
      executeDeliveryPartnerIssueStagingTests(invalidConfig, connector),
      StagingTargetConfigurationError,
    );
  }
  assert.equal(connectionAttempts, 0);

  assert.equal(connectionAttempts, 0);
  await executeDeliveryPartnerIssueStagingTests(validConfig, connector);
  assert.equal(connectionAttempts, 1);
}

assert.equal(bucketPolicyAllowsAnonymousRead(''), false);
assert.equal(
  bucketPolicyAllowsAnonymousRead(JSON.stringify({
    Statement: [{ Effect: 'Allow', Principal: '*', Action: ['s3:GetObject'] }],
  })),
  true,
);
assert.equal(
  bucketPolicyAllowsAnonymousRead(JSON.stringify({
    Statement: [{ Effect: 'Deny', Principal: '*', Action: ['s3:GetObject'] }],
  })),
  false,
);
assert.equal(
  bucketPolicyAllowsAnonymousRead(JSON.stringify({
    Statement: [{ Effect: 'Allow', Principal: { AWS: ['*'] }, Action: ['s3:*'] }],
  })),
  true,
);

void verifyNoConnectionBeforeValidation()
  .then(() => console.info('Delivery partner issue staging guard tests passed.'))
  .catch((error: unknown) => {
    console.error('Delivery partner issue staging guard tests failed.');
    process.exitCode = 1;
  });
