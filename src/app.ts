import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import morgan from 'morgan';
import path from 'path';
import { env } from './config/env';
import { getAllowedCorsOrigins } from './config/cors';
import logger from './config/logger';
import { errorHandler } from './middleware/errorHandler';
import authRoutes from './routes/auth';
import dashboardRoutes from './routes/dashboard';
import catalogueRoutes from './routes/catalogue';
import productRoutes from './routes/products';
import submissionRoutes from './routes/productSubmissions';
import sellerRoutes from './routes/sellers';
import sellerListingRoutes from './routes/sellerListings';
import sellerCatalogueRoutes from './routes/sellerCatalogue';
import sellerStoreRoutes from './routes/sellerStore';
import sellerPromotionRoutes from './routes/sellerPromotions';
import sellerPaymentRoutes from './routes/sellerPayments';
import sellerExportRoutes from './routes/sellerExport';
import sellerStaffRoutes from './routes/sellerStaff';
import storeRoutes from './routes/store';
import assistantRoutes from './routes/assistant';
import adminRoutes from './routes/admin';
import inviteRoutes from './routes/invites';
import recommendationRoutes from './routes/recommendations';
import partnerPickupRoutes from './routes/partnerPickup';
import partnerOrderRoutes from './routes/partnerOrders';
import deliveryPartnerIssueCategoryRoutes from './routes/deliveryPartnerIssueCategories';
import deliveryPartnerIssueRoutes from './routes/deliveryPartnerIssues';
import deliveryPartnerIssueAdminRoutes from './routes/deliveryPartnerIssueAdmin';
import { serviceAuthMiddleware } from './middleware/serviceAuth';
import { InternalAdminOrderController } from './controllers/InternalAdminOrderController';
import { InternalRefundController } from './controllers/InternalRefundController';
import { isPrivateSubdir, sanitizeUrlForLogging } from './utils/documentAccess';

const app = express();

const allowedOrigins = getAllowedCorsOrigins();

app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  contentSecurityPolicy: env.NODE_ENV === 'production' ? {
    directives: {
      ...helmet.contentSecurityPolicy.getDefaultDirectives(),
      'img-src': ["'self'", 'data:', 'blob:', 'https:'],
    },
  } : false,
}));
app.use(cors({
  origin(origin, callback) {
    // Allow non-browser clients (no Origin header) and whitelisted admin/app origins.
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
      return;
    }
    logger.warn('CORS blocked origin', { origin, allowedOrigins });
    callback(null, false);
  },
  credentials: true,
  methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Idempotency-Key'],
}));
app.use(compression());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// SEC-V04: Redact HMAC document tokens, signatures, and auth params from access logs
morgan.token('url', (req: express.Request) => sanitizeUrlForLogging(req.originalUrl || req.url));
morgan.token('referrer', (req: express.Request) => {
  const ref = req.headers['referer'] || req.headers['referrer'];
  return ref ? sanitizeUrlForLogging(String(ref)) : '-';
});
const morganFormat = env.NODE_ENV === 'production' ? 'short' : 'dev';
app.use(morgan(morganFormat, {
  stream: { write: (msg) => logger.info(msg.trim()) },
  skip: (req) => req.url === '/api/v1/health',
}));

app.use('/uploads', (req, res, next) => {
  const subpath = req.path.replace(/^\/+/, '');
  const firstDir = subpath.split(/[\/\\]+/)[0]?.toLowerCase() || '';

  if (isPrivateSubdir(firstDir)) {
    logger.warn('Blocked unauthenticated static access to private document directory', {
      path: sanitizeUrlForLogging(req.originalUrl),
      ip: req.ip,
    });
    return res.status(403).json({
      success: false,
      error: 'Direct access to private documents is forbidden. Use authenticated document endpoints.',
    });
  }

  if (subpath.includes('..')) {
    return res.status(400).json({ success: false, error: 'Invalid file path' });
  }

  next();
});

app.use('/uploads', express.static(path.join(process.cwd(), 'uploads'), {
  dotfiles: 'deny',
  index: false,
  maxAge: '30d',
  immutable: true,
  etag: true,
  lastModified: true,
}));

app.get('/api/v1/health', (_req, res) => {
  res.json({ status: 'ok', service: 'quick-commerce-service' });
});

app.use('/api/v1/internal/admin/qcommerce/orders', serviceAuthMiddleware);
app.get('/api/v1/internal/admin/qcommerce/orders', InternalAdminOrderController.listOrders);
app.get('/api/v1/internal/admin/qcommerce/orders/:id', InternalAdminOrderController.getOrder);
app.get(
  '/api/v1/internal/admin/qcommerce/orders/:id/eligibility',
  InternalAdminOrderController.getPartnerEligibility,
);
app.post('/api/v1/internal/admin/qcommerce/orders/:id/assign', InternalAdminOrderController.assignHelper);
app.patch('/api/v1/internal/admin/qcommerce/orders/:id/status', InternalAdminOrderController.updateOrderStatus);

app.post(
  '/api/v1/internal/refunds/razorpay-status',
  serviceAuthMiddleware,
  InternalRefundController.updateRazorpayStatus,
);

app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/admin/dashboard', dashboardRoutes);
app.use('/api/v1/admin/delivery-partner-issues', deliveryPartnerIssueAdminRoutes);
app.use('/api/v1/admin', adminRoutes);
app.use('/api/v1/invites', inviteRoutes);
app.use('/api/v1', recommendationRoutes);
app.use('/api/v1', catalogueRoutes);
app.use('/api/v1', productRoutes);
app.use('/api/v1/product-submissions', submissionRoutes);
app.use('/api/v1/sellers', sellerRoutes);
app.use('/api/v1/seller-listings', sellerListingRoutes);
app.use('/api/v1/partner', partnerPickupRoutes);
app.use('/api/v1/partner', partnerOrderRoutes);
app.use('/api/v1/seller', sellerCatalogueRoutes);
app.use('/api/v1/seller', sellerStoreRoutes);
app.use('/api/v1/seller', sellerPromotionRoutes);
app.use('/api/v1/seller', sellerPaymentRoutes);
app.use('/api/v1/seller', sellerExportRoutes);
app.use('/api/v1/seller', sellerStaffRoutes);
app.use('/api/v1/sellers', sellerStaffRoutes);
app.use('/api/v1/seller', sellerRoutes);
app.use('/api/v1/seller', deliveryPartnerIssueRoutes);
app.use('/api/v1', sellerPaymentRoutes);
app.use('/api/v1', storeRoutes);
app.use('/api/v1', assistantRoutes);
app.use('/api/v1', deliveryPartnerIssueCategoryRoutes);

// 404 handler for undefined API routes
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: `Route ${req.method} ${req.path} not found`,
  });
});

app.use(errorHandler);

export default app;
