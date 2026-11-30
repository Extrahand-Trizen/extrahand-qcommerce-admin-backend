import { z } from 'zod';
import dotenv from 'dotenv';

dotenv.config();

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(4010),
  MONGODB_URI: z.string().min(1),
  MONGODB_DB: z.string().default('extrahand'),
  JWT_SECRET: z.string().min(16),
  JWT_EXPIRES_IN: z.string().default('24h'),
  REFRESH_TOKEN_EXPIRES_IN: z.string().default('7d'),
  /** Platform user-service JWT — required for seller auth */
  ACCESS_TOKEN_SECRET: z.string().min(32).optional(),
  /** Backend-only secret for signing Order Pickup QR tokens (HS256). If unset,
   *  QR generation throws on `mark-ready` — the pickup feature can't work without it. */
  PICKUP_QR_SECRET: z.string().min(32).optional(),
  /** Dedicated secret for signing KYC/bank document access tokens (HS256).
   *  Must be at least 32 characters in production. If unset in dev/test, falls back to JWT_SECRET. */
  DOCUMENT_SIGNING_SECRET: z.string().min(32).optional(),
  /** Optional previous signing secret to enable seamless key rotation without invalidating active links. */
  DOCUMENT_SIGNING_SECRET_PREVIOUS: z.string().min(32).optional(),
  TOKEN_ISSUER: z.string().default('extrahand-user-service'),
  TOKEN_AUDIENCE: z.string().default('extrahand-clients'),
  SERVICE_AUTH_TOKEN: z.string().optional(),
  USER_SERVICE_AUTH_TOKEN: z.string().optional(),
  PAYMENT_SERVICE_AUTH_TOKEN: z.string().optional(),
  CORS_ORIGIN: z.string().default('http://localhost:3001'),
  FRONTEND_URL: z.string().default('http://localhost:3001'),
  BCRYPT_SALT_ROUNDS: z.coerce.number().default(12),
  STORAGE_PROVIDER: z.enum(['minio', 'local']).default('local'),
  MINIO_ENDPOINT: z.string().optional(),
  MINIO_PORT: z.coerce.number().default(9000),
  MINIO_USE_SSL: z.coerce.boolean().default(false),
  MINIO_ACCESS_KEY: z.string().optional(),
  MINIO_SECRET_KEY: z.string().optional(),
  MINIO_ROOT_USER: z.string().optional(),
  MINIO_ROOT_PASSWORD: z.string().optional(),
  MINIO_BUCKET_NAME: z.string().default('extrahand-images'),
  MINIO_SELLER_BUCKET_NAME: z.string().default('seller-doc'),
  MINIO_SERVER_URL: z.string().optional(),
  MINIO_REGION_NAME: z.string().optional(),
  USER_SERVICE_URL: z.string().optional(),
  /** Task Service URL for auto-assign and partner dispatch notifications */
  TASK_SERVICE_URL: z.string().optional(),
  /** Platform MongoDB URI where user/partner profiles are stored */
  PLATFORM_MONGODB_URI: z.string().optional(),
  /** API Gateway — used to validate mobile Firebase tokens on customer routes. */
  API_GATEWAY_URL: z.string().optional(),
  QCOMMERCE_SERVICE_URL: z.string().url().default('http://localhost:4010'),
  NOTIFICATION_SERVICE_URL: z.string().optional(),
  PAYMENT_SERVICE_URL: z.string().url().optional(),
  /** Email Service URL for admin invitations */
  EMAIL_SERVICE_URL: z.string().optional(),
  EMAIL_SERVICE_AUTH_TOKEN: z.string().optional(),
  /** Firebase service-account creds — enables direct FCM push to sellers
   *  (Track B new-order alert). Provide the three vars below, OR a JSON file
   *  path. All unset = seller push disabled (logs a warning). */
  FIREBASE_PROJECT_ID: z.string().optional(),
  FIREBASE_CLIENT_EMAIL: z.string().optional(),
  FIREBASE_PRIVATE_KEY: z.string().optional(),
  FIREBASE_SERVICE_ACCOUNT_PATH: z.string().optional(),
  /** Public base URL for uploaded assets (mobile app image loading). */
  PUBLIC_API_URL: z.string().optional(),
  /** Default seller for customer storefront when sellerId is not passed. */
  DEFAULT_STOREFRONT_SELLER_ID: z.string().optional(),
  /** Max distance (km) from customer to shop for storefront serviceability. */
  STOREFRONT_SERVICE_RADIUS_KM: z.coerce.number().positive().default(3.5),
  /** Cashfree Verification Suite credentials */
  CASHFREE_CLIENT_ID: z.string().optional(),
  CASHFREE_CLIENT_SECRET: z.string().optional(),
  CASHFREE_PRODUCTION_URL: z.string().default('https://api.cashfree.com/verification'),
}).superRefine((data, ctx) => {
  // SEC-V07: Startup-time enforcement in production
  if (data.NODE_ENV === 'production') {
    const secret = data.DOCUMENT_SIGNING_SECRET?.trim();
    if (!secret || secret.length < 32) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'DOCUMENT_SIGNING_SECRET must be configured and at least 32 characters in production.',
        path: ['DOCUMENT_SIGNING_SECRET'],
      });
    }
  }
});

export function validateEnv(rawEnv: Record<string, unknown> = process.env) {
  return envSchema.parse(rawEnv);
}

export const env = envSchema.parse(process.env);
