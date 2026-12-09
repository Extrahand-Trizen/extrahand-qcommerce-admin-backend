# Delivery Partner Issue Staging Integration

The staging runner performs real MongoDB, MinIO, and authenticated seller API
checks. It is not an offline test. Do not run it until the targets below have
been confirmed as dedicated staging resources.

## Required configuration

Provide these variables through a protected process environment or secret
manager. Do not commit them, print them, or copy production credentials.

| Variable | Requirement |
| --- | --- |
| `DPI_STAGING_CONFIRMATION` | Must be `I_CONFIRM_ISOLATED_STAGING` after verifying every target is staging-only. |
| `DPI_STAGING_RUN_ID` | `dpi-phase2-YYYYMMDD-<suffix>`, with a real calendar date and a unique 3–24 character alphanumeric suffix. Example: `dpi-phase2-20261021-run001`. Do not reuse a run ID. |
| `DPI_STAGING_MONGODB_URI` | Dedicated QC staging URI, with staging credentials and a hostname containing `staging`. |
| `DPI_STAGING_MONGODB_DB` | QC database name, must match the URI database and contain `staging`. |
| `DPI_STAGING_PLATFORM_MONGODB_URI` | Dedicated platform staging URI, with staging credentials and a hostname containing `staging`. |
| `DPI_STAGING_PLATFORM_MONGODB_DB` | Platform database name, must match the URI database and contain `staging`; it must differ from the QC database name. |
| `DPI_STAGING_MINIO_ENDPOINT` | HTTP(S) origin with an explicit port, no credentials or path, and a hostname containing `staging`. Protocol must match the SSL setting. |
| `DPI_STAGING_MINIO_PORT` | Must match the explicit endpoint port. |
| `DPI_STAGING_MINIO_USE_SSL` | Exactly `true` or `false`, consistent with the endpoint protocol. |
| `DPI_STAGING_MINIO_REGION_NAME` | Explicit staging bucket region. |
| `DPI_STAGING_MINIO_EVIDENCE_BUCKET` | Existing private bucket whose name contains `staging`; the bucket must be exclusive to this test. |
| `DPI_STAGING_MINIO_BUCKET_EXCLUSIVE_CONFIRMATION` | Must be `I_CONFIRM_BUCKET_EXCLUSIVE_TO_THIS_TEST`. |
| `DPI_STAGING_MINIO_ACCESS_KEY` / `DPI_STAGING_MINIO_SECRET_KEY` | Dedicated, scoped, non-root staging credentials. |
| `DPI_STAGING_MINIO_CREDENTIALS_CONFIRMATION` | Must be `I_CONFIRM_SCOPED_NON_ROOT_CREDENTIALS`. |
| `DPI_STAGING_SELLER_ID` | MongoDB ObjectId of the staging seller. |
| `DPI_STAGING_SELLER_TOKEN` | Unexpired seller token signed by one of the configured staging signing secrets. |
| `DPI_STAGING_JWT_SECRET` | Staging QC JWT secret, at least 16 characters. |
| `DPI_STAGING_ACCESS_TOKEN_SECRET` | Staging platform access-token secret, at least 32 characters. |
| `DPI_STAGING_TOKEN_ISSUER` | Expected issuer for platform seller tokens. |
| `DPI_STAGING_TOKEN_AUDIENCE` | Expected audience for platform seller tokens. |
| `DPI_STAGING_ORDER_ID` | Staging order owned by the seller and assigned to a delivery partner. |
| `DPI_STAGING_OTHER_SELLER_ORDER_ID` | Staging order owned by a different seller. |
| `DPI_STAGING_UNASSIGNED_ORDER_ID` | Staging order owned by the test seller with no reportable partner assignment. |

The three order IDs must be different. The authenticated token subject must map
to the configured seller. Prepare these fixture records and the approved,
active category/subcategory data in staging before running the suite; the
runner does not seed or alter them.

The runner reads connection targets only from `DPI_STAGING_*`. It does not use
the normal application MongoDB or MinIO settings as fallbacks. Configuration
validation runs before the integration module is loaded or any connection is
opened. The existing MinIO bucket must already exist; the runner does not create
it or modify its policy.

## Offline validation

These commands do not connect to MongoDB or MinIO:

```powershell
npm run build
npm run test:delivery-partner-issues
npm run test:delivery-partner-issue-creation
npm run test:delivery-partner-issue-http
npm run test:delivery-partner-issue-staging-guard
git diff --check
```

The staging guard suite checks that missing or invalid staging configuration
stops execution before the injected connector can run, and that ordinary
application MongoDB/MinIO variables are not fallbacks.

## Staging execution

Only after a person has confirmed the isolated databases, bucket, credentials,
and fixtures, run:

```powershell
npm run test:delivery-partner-issue-staging
```

A successful run reports passes for MongoDB connectivity/indexes/taxonomy,
MinIO private access and metadata, API persistence/validation/idempotency and
concurrency, evidence handling, and unchanged order lifecycle fields. A zero
exit code is required. A passing offline guard or mocked test is not evidence
that staging integration passed.

## Cleanup behavior

The runner never drops collections, creates indexes, changes taxonomy/orders,
or resets the global ticket counter. It removes only tickets bearing the
current run's exact idempotency keys and evidence objects created in the
exclusive evidence bucket after the pre-run object snapshot. The counter stays
monotonic. If cleanup cannot be verified, the runner fails and reports that
run-scoped resources need manual inspection; do not delete unrelated staging
records or objects.
