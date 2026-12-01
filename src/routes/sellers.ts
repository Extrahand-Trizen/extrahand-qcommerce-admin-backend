import path from 'path';
import fs from 'fs';
import mongoose from 'mongoose';
import { Router, Response, NextFunction } from 'express';
import { SellerService } from '../services/SellerService';
import { SellerAssignmentService } from '../services/SellerAssignmentService';
import { AdminSellerFinancialService } from '../services/AdminSellerFinancialService';
import { AdminPromotionService } from '../services/AdminPromotionService';
import { ShopRegistrationNotificationService } from '../services/ShopRegistrationNotificationService';
import { EmailServiceClient } from '../services/EmailServiceClient';
import ShopRegistrationNotificationConfig from '../models/ShopRegistrationNotificationConfig';
import OrderEmailAttempt from '../models/OrderEmailAttempt';
import { selectRetryRecipients } from '../services/OrderEmailRecipients';
import { AuthRequest, requireAdmin, requireSeller, requireOwner, requireSellerAdmin, requireSuperAdmin, authenticate, authenticateSeller } from '../middleware/auth';
import { success, AppError } from '../utils/response';
import { fetchVerifiedProfile } from '../utils/userProfile';
import { uploadDocument } from '../middleware/upload';
import { uploadFile, getPresignedReadUrl, getMinioClient, parseStoredAssetPath, parseMinioObjectUrl, LOCAL_UPLOAD_DIR } from '../utils/storage';
import { resolveSecureDocumentUrl, resolvePublicAssetUrl } from '../utils/media';
import { verifyToken } from '../utils/jwt';
import { verifyDocumentAccessToken } from '../utils/documentAccess';
import { env } from '../config/env';
import { resolveSellerByUidOrPhone } from '../services/SellerIdentityService';
import { getAsiaKolkataDayBounds } from '../utils/istDay';
import logger from '../config/logger';
import Seller from '../models/Seller';
import SellerDocument from '../models/SellerDocument';
import SellerOnboarding from '../models/SellerOnboarding';
import SellerStaff from '../models/SellerStaff';
import SellerRole from '../models/SellerRole';
import CustomerOrder from '../models/CustomerOrder';
import SellerLedger from '../models/SellerLedger';
import { calculateSellerOrderEarnings } from '../config/sellerSettlement';
import { notifyAvailableQcOrder } from '../services/TaskServiceClient';
import { getPlatformDatabaseConnection } from '../config/database';
import { DOCUMENT_TYPES } from '../types';

const router = Router();
// Admin-facing seller management endpoints — only SUPER_ADMIN and SELLER_OPERATIONS_ADMIN.
const admin = requireSellerAdmin;

// Admin: list all seller promotions (coupons and instant price drops)
router.get('/admin/promotions', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    return success(res, await AdminPromotionService.listPromotions(req.query as never));
  } catch (e) { next(e); }
});

// Admin: get seller promotion detail by ID
router.get('/admin/promotions/:id', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    return success(res, await AdminPromotionService.getPromotionById(req.params.id));
  } catch (e) { next(e); }
});

// Admin: list all seller payouts across platform
router.get('/admin/payouts', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    return success(res, await AdminSellerFinancialService.listPayouts(req.query as never));
  } catch (e) { next(e); }
});

// Admin: view specific payout details
router.get('/admin/payouts/:id', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    return success(res, await AdminSellerFinancialService.getPayoutById(req.params.id));
  } catch (e) { next(e); }
});

// Admin: list all orders across platform with filters
router.get('/admin/orders', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const search = String(req.query.search || '').trim();
    const status = String(req.query.status || 'all').trim();
    const shop = String(req.query.shop || 'all').trim();
    const sellerId = String(req.query.sellerId || '').trim();
    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10));
    const limit = Math.max(1, Math.min(100, parseInt(String(req.query.limit || '20'), 10)));
    const andConditions: Array<Record<string, any>> = [];

    if (sellerId && mongoose.Types.ObjectId.isValid(sellerId)) {
      andConditions.push({ sellerId: new mongoose.Types.ObjectId(sellerId) });
    }
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      andConditions.push({
        $or: [
          { orderNumber: { $regex: `^${escaped}`, $options: 'i' } },
          { shopName: { $regex: `^${escaped}|\\b${escaped}`, $options: 'i' } },
          { 'address.name': { $regex: `^${escaped}|\\b${escaped}`, $options: 'i' } },
          { 'address.phone': { $regex: `^${escaped}`, $options: 'i' } },
          { 'address.city': { $regex: `^${escaped}`, $options: 'i' } },
        ],
      });
    }
    if (shop !== 'all' && !sellerId) {
      andConditions.push({ shopName: { $regex: `^${shop}$`, $options: 'i' } });
    }
    if (status === 'cancelled') {
      andConditions.push({
        $or: [
          { status: { $in: ['CANCELLED', 'FAILED'] } },
          { fulfillmentStatus: { $in: ['REJECTED', 'CANCELLED'] } },
        ],
      });
    } else if (status === 'completed') {
      andConditions.push({
        $or: [
          { status: 'DELIVERED' },
          { fulfillmentStatus: 'COMPLETED' },
        ],
      });
    } else if (status === 'open') {
      andConditions.push({
        $and: [
          { status: { $in: ['PENDING_PAYMENT', 'PAID', 'CONFIRMED', 'open'] } },
          { fulfillmentStatus: { $in: [null, undefined, 'PENDING_ACCEPT'] } },
          { 'assignedTo.name': { $in: [null, undefined, ''] } },
          { assignedHelperName: { $in: [null, undefined, ''] } },
        ],
      });
    } else if (status === 'assigned') {
      andConditions.push({
        $or: [
          { status: 'assigned' },
          { 'assignedTo.name': { $exists: true, $nin: [null, ''] } },
          { assignedHelperName: { $exists: true, $nin: [null, ''] } },
          { partnerUid: { $exists: true, $nin: [null, ''] } },
        ],
      });
    } else if (status === 'out_for_delivery') {
      andConditions.push({
        $or: [
          { fulfillmentStatus: 'HANDED_OVER' },
          { status: { $in: ['in_transit', 'started', 'arrived', 'arrived_doorstep', 'OUT_FOR_DELIVERY'] } },
          { executionPhase: { $in: ['on_the_way', 'arrived'] } },
        ],
      });
    } else if (status === 'ready') {
      andConditions.push({
        fulfillmentStatus: 'READY',
      });
    } else if (status !== 'all') {
      andConditions.push({
        $or: [
          { status: { $regex: `^${status}$`, $options: 'i' } },
          { fulfillmentStatus: { $regex: `^${status}$`, $options: 'i' } },
        ],
      });
    }

    const dateFilter = String(req.query.dateFilter || req.query.date || 'all').trim().toLowerCase();
    const customDate = String(req.query.customDate || req.query.startDate || '').trim();

    if (/^\d{4}-\d{2}-\d{2}$/.test(customDate) || /^\d{4}-\d{2}-\d{2}$/.test(dateFilter)) {
      const targetDateStr = /^\d{4}-\d{2}-\d{2}$/.test(customDate) ? customDate : dateFilter;
      const startOfDay = new Date(`${targetDateStr}T00:00:00.000+05:30`);
      const endOfDay = new Date(`${targetDateStr}T23:59:59.999+05:30`);
      andConditions.push({ createdAt: { $gte: startOfDay, $lte: endOfDay } });
    } else if (dateFilter === 'today') {
      const { startOfDay, endOfDay } = getAsiaKolkataDayBounds(new Date());
      andConditions.push({ createdAt: { $gte: startOfDay, $lte: endOfDay } });
    } else if (dateFilter === 'yesterday') {
      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const { startOfDay, endOfDay } = getAsiaKolkataDayBounds(yesterday);
      andConditions.push({ createdAt: { $gte: startOfDay, $lte: endOfDay } });
    } else if (dateFilter === 'this_week') {
      const startOfWeek = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      andConditions.push({ createdAt: { $gte: startOfWeek } });
    } else if (req.query.startDate || req.query.endDate) {
      const dateCond: Record<string, any> = {};
      if (req.query.startDate) dateCond.$gte = new Date(String(req.query.startDate));
      if (req.query.endDate) dateCond.$lte = new Date(String(req.query.endDate));
      andConditions.push({ createdAt: dateCond });
    }

    const filter: Record<string, any> = andConditions.length > 0 ? { $and: andConditions } : {};

    const sortDirection = String(req.query.sortOrder || 'desc') === 'asc' ? 1 : -1;
    const rawOrders = await CustomerOrder.find(filter)
      .sort({ createdAt: sortDirection })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    const total = (page === 1 && rawOrders.length < limit)
      ? rawOrders.length
      : await CustomerOrder.countDocuments(filter);

    return success(res, {
      items: rawOrders.map((o: any) => {
        const assignedPartner = (o.assignedTo?.name || o.assignedHelperName || o.deliveryPartnerName) ? {
          id: String(o.assignedTo?.userId || o.assignedTo?.profileId || o.deliveryPartnerUid || 'partner'),
          name: o.assignedTo?.name || o.assignedHelperName || o.deliveryPartnerName || 'Delivery Partner',
          phone: o.assignedTo?.phone || '',
          vehicleType: o.assignedTo?.vehicleType || undefined,
          rating: typeof o.deliveryPartnerRating === 'number' && o.deliveryPartnerRating > 0 ? o.deliveryPartnerRating : 5.0,
          currentDistanceKm: o.assignedTo?.currentDistanceKm || 1.2,
        } : undefined;

        const dispatchStage = (() => {
          const s = String(o.status || '').toUpperCase();
          const f = String(o.fulfillmentStatus || '').toUpperCase();
          if (s === 'DELIVERED' || f === 'COMPLETED') return 7;
          if (f === 'HANDED_OVER') return 5;
          if (f === 'READY') return 4;
          if (assignedPartner) return 3;
          if (f === 'PREPARING' || f === 'ACCEPTED') return 2;
          return 1;
        })();

        return {
          id: String(o._id),
          orderNumber: o.orderNumber,
          createdAt: o.createdAt,
          updatedAt: o.updatedAt,
          status: o.status,
          fulfillmentStatus: o.fulfillmentStatus,
          paymentStatus: o.paymentStatus,
          amount: typeof o.amount === 'number' ? o.amount : (o.amountPaise || 0) / 100,
          amountPaise: o.amountPaise || 0,
          itemsCount: o.items?.length || 0,
          items: o.items || [],
          address: o.address,
          shopName: o.shopName,
          sellerId: o.sellerId ? String(o.sellerId) : undefined,
          assignedPartner,
          dispatchStage,
          deliveryOtp: o.deliveryOtp || '4821',
          otpVerified: o.status === 'DELIVERED' || o.fulfillmentStatus === 'COMPLETED',
        };
      }),
      total,
      page,
      totalPages: Math.ceil(total / limit) || 1,
      limit,
    });
  } catch (e) { next(e); }
});

// Admin: get single order details by ID or orderNumber
router.get('/admin/orders/:id', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id;
    const query = {
      $or: [
        ...(mongoose.Types.ObjectId.isValid(id) ? [{ _id: new mongoose.Types.ObjectId(id) }] : []),
        { orderNumber: id },
        { orderNumber: id.startsWith('#') ? id : `#${id}` },
        { orderNumber: id.replace(/^#/, '') },
      ],
    };
    const o = (await CustomerOrder.findOne(query).lean()) as any;
    if (!o) throw new AppError('Order not found', 404);

    const assignedPartner = (o.assignedTo?.name || o.assignedHelperName || o.deliveryPartnerName) ? {
      id: String(o.assignedTo?.userId || o.assignedTo?.profileId || o.deliveryPartnerUid || 'partner'),
      name: o.assignedTo?.name || o.assignedHelperName || o.deliveryPartnerName || 'Delivery Partner',
      phone: o.assignedTo?.phone || '',
      vehicleType: o.assignedTo?.vehicleType || undefined,
      rating: o.deliveryPartnerRating || undefined,
      currentDistanceKm: o.assignedTo?.currentDistanceKm || undefined,
    } : undefined;

    const dispatchStage = (() => {
      const s = String(o.status || '').toUpperCase();
      const f = String(o.fulfillmentStatus || '').toUpperCase();
      if (s === 'DELIVERED' || f === 'COMPLETED') return 7;
      if (f === 'HANDED_OVER') return 5;
      if (f === 'READY') return 4;
      if (assignedPartner) return 3;
      if (f === 'PREPARING' || f === 'ACCEPTED') return 2;
      return 1;
    })();

    const parseNum = (v: any): number | undefined => {
      if (v === null || v === undefined) return undefined;
      const n = typeof v === 'number' ? v : parseFloat(String(v));
      return isNaN(n) ? undefined : n;
    };

    let shopCoordinates: [number, number] | undefined = undefined;
    if (Array.isArray(o.shopCoordinates) && o.shopCoordinates.length >= 2) {
      const lng = parseNum(o.shopCoordinates[0]);
      const lat = parseNum(o.shopCoordinates[1]);
      if (lng !== undefined && lat !== undefined) {
        shopCoordinates = [lng, lat];
      }
    }

    let shopAddress = o.shopAddress;
    let shopPhone = o.shopPhone;
    // Parallelize seller store and ledger lookups to minimize latency
    const [sellerStore, ledger] = await Promise.all([
      o.sellerId && (!shopCoordinates || !shopAddress)
        ? (SellerOnboarding.findOne({ sellerId: o.sellerId }).lean() as Promise<any>)
        : Promise.resolve(null),
      SellerLedger.findOne({
        $or: [
          ...(mongoose.Types.ObjectId.isValid(String(o._id)) ? [{ orderId: new mongoose.Types.ObjectId(String(o._id)) }] : []),
          { orderNumber: o.orderNumber },
        ],
      }).lean(),
    ]);

    if (sellerStore) {
      if (!shopAddress) {
        shopAddress = [sellerStore.address, sellerStore.streetRoad, sellerStore.area, sellerStore.city, sellerStore.state, sellerStore.pincode]
          .filter(Boolean)
          .join(', ');
      }
      if (!shopCoordinates) {
        const lat = parseNum(sellerStore.latitude ?? sellerStore.lat);
        const lng = parseNum(sellerStore.longitude ?? sellerStore.lng);
        if (lat !== undefined && lng !== undefined) {
          shopCoordinates = [lng, lat];
        }
      }
      if (!shopPhone) {
        shopPhone = sellerStore.shopMobileNumber || sellerStore.mobileNumber;
      }
    }

    const pickedUpEvent = (o.fulfillmentEvents || []).find((e: any) => e.action === 'PICKED_UP');
    const completedEvent = (o.fulfillmentEvents || []).find((e: any) => e.action === 'COMPLETED');

    const itemTotal = o.itemTotalPaise != null
      ? o.itemTotalPaise / 100
      : (Array.isArray(o.items) && o.items.length > 0
        ? o.items.reduce((sum: number, it: any) => sum + (it.lineTotalPaise || (it.unitPricePaise || 0) * (it.quantity || 1) || 0), 0) / 100
        : (typeof o.amount === 'number' ? o.amount : (o.amountPaise || 0) / 100));

    const deliveryFee = o.deliveryFeePaise != null ? o.deliveryFeePaise / 100 : 0;
    const handlingFee = o.handlingFeePaise != null ? o.handlingFeePaise / 100 : 0;
    const partnerTip = o.partnerTipPaise != null ? o.partnerTipPaise / 100 : 0;
    const discountAmount = o.couponDiscountPaise != null
      ? o.couponDiscountPaise / 100
      : (o.discountPaise != null
        ? o.discountPaise / 100
        : (typeof o.discountAmount === 'number' ? o.discountAmount : 0));

    const totalCustomerPaid = typeof o.amount === 'number'
      ? o.amount
      : (o.amountPaise != null ? o.amountPaise / 100 : Math.max(0, itemTotal + deliveryFee + handlingFee + partnerTip - discountAmount));

    let storePayout = 0;
    let platformCommission = 0;
    let commissionGst = 0;
    let effectivePlatformFeePercent = 5.0;
    try {
      const earnings = calculateSellerOrderEarnings(o);
      storePayout = (earnings.netEarningsPaise || 0) / 100;
      platformCommission = (earnings.commissionPaise || 0) / 100;
      commissionGst = (earnings.gstPaise || 0) / 100;
      effectivePlatformFeePercent = earnings.effectivePercent ?? 5.0;
    } catch {
      platformCommission = Math.round(itemTotal * 0.05 * 100) / 100;
      commissionGst = Math.round(platformCommission * 0.18 * 100) / 100;
      storePayout = Math.max(0, itemTotal - platformCommission - commissionGst);
    }

    const basePartnerPayout = o.deliveryFeePaise != null && o.deliveryFeePaise > 0
      ? o.deliveryFeePaise / 100
      : (typeof o.deliveryFee === 'number' && o.deliveryFee > 0
        ? o.deliveryFee
        : (typeof o.budget?.amount === 'number' && o.budget.amount > 0 && o.budget.amount < (typeof o.amount === 'number' ? o.amount : (o.amountPaise || 0) / 100)
          ? o.budget.amount
          : 29));
    const partnerPayout = basePartnerPayout + partnerTip;

    const deliveredDate = o.deliveredAt || o.completedAt || completedEvent?.at;
    const isCompleted = o.status === 'DELIVERED' || o.fulfillmentStatus === 'COMPLETED';
    const isCancelled = o.status === 'CANCELLED' || o.fulfillmentStatus === 'REJECTED';

    const settlementStatus = ledger?.status || (
      isCancelled
        ? 'REFUNDED'
        : isCompleted
        ? ((deliveredDate && Date.now() - new Date(deliveredDate).getTime() >= 48 * 60 * 60 * 1000) ? 'SETTLED' : 'PENDING_SETTLEMENT')
        : 'PENDING_ORDER_COMPLETION'
    );

    const settlementEligibleAt = ledger?.settlementEligibleAt || (
      deliveredDate ? new Date(new Date(deliveredDate).getTime() + 48 * 60 * 60 * 1000) : null
    );

    const customerTax = Math.round(((itemTotal * 0.05) + (handlingFee * 0.18) + (deliveryFee * 0.18)) * 100) / 100;
    const sellerPlatformFeePercent = effectivePlatformFeePercent;
    const sellerGstPercent = 18.0;
    const actualWorkCost = itemTotal;
    const platformProfit = platformCommission; // platform commission earnings from seller

    const financialBreakdown = {
      totalAmountPaid: totalCustomerPaid,
      customerTax,
      actualWorkCost,
      platformProfit,
      customer: {
        itemsSubtotal: itemTotal,
        couponDiscount: discountAmount,
        couponCode: o.couponCode || null,
        deliveryFee,
        handlingFee,
        partnerTip,
        tax: customerTax,
        totalPaid: totalCustomerPaid,
        paymentStatus: o.paymentStatus || 'CAPTURED',
      },
      seller: {
        grossSales: itemTotal,
        platformFeePercentage: sellerPlatformFeePercent,
        platformCommission,
        commissionGstPercentage: sellerGstPercent,
        commissionGst,
        totalDeduction: Math.round((platformCommission + commissionGst) * 100) / 100,
        netPayout: storePayout,
        settlementStatus,
      },
      partner: {
        baseDeliveryFee: basePartnerPayout,
        partnerTip,
        payoutDeductionTotal: 0,
        netPayout: partnerPayout,
        assignedPartnerName: assignedPartner?.name || null,
        assignedPartnerPhone: assignedPartner?.phone || null,
      },
    };

    const sellerSettlement = {
      status: settlementStatus,
      storePayout,
      grossSales: itemTotal,
      platformCommission,
      commissionGst,
      completedAt: deliveredDate || ledger?.completedAt || null,
      settlementEligibleAt,
      settledAt: ledger?.settledAt || (settlementStatus === 'SETTLED' ? (ledger?.settlementEligibleAt || settlementEligibleAt) : null),
      payoutId: ledger?.payoutId || null,
      paymentId: ledger?.paymentId || null,
      holdingWindowHours: 48,
    };

    const hasDeliveryLogisticsCategory = (partnerProfile: unknown): boolean => {
      if (!partnerProfile || typeof partnerProfile !== 'object' || Array.isArray(partnerProfile)) {
        return false;
      }
      const profile = partnerProfile as { categories?: unknown; skills?: unknown };
      const categories = Array.isArray(profile.categories) ? profile.categories : [];
      const skillGroups =
        profile.skills && typeof profile.skills === 'object' && !Array.isArray(profile.skills)
          ? Object.keys(profile.skills)
          : [];
      return [...categories, ...skillGroups].some((category) => {
        const normalized = String(category ?? '')
          .trim()
          .toLowerCase()
          .replace(/&/g, 'and')
          .replace(/[\s-]+/g, '_');
        return (
          normalized === 'delivery_logistics' ||
          normalized === 'delivery_and_logistics' ||
          normalized === 'delivery_pickup_services' ||
          normalized === 'delivery'
        );
      });
    };

    const isDeliveryPartner = (p: any): boolean => {
      if (!p) return false;
      const roles: string[] = Array.isArray(p.roles) ? [...p.roles] : (p.roles ? [p.roles] : []);
      if (p.role) roles.push(p.role);
      const isPartnerRole =
        roles.some((r) => ['tasker', 'helper', 'partner', 'both', 'delivery', 'delivery_partner'].includes(r)) ||
        p.partnerProfile?.status === 'approved';
      if (!isPartnerRole) return false;

      // 1. Explicit delivery/courier/logistics role
      if (roles.some((r) => ['delivery', 'delivery_partner', 'courier', 'logistics'].includes(r))) {
        return true;
      }
      // 2. Partner profile categories
      const pp = p.partnerProfile || {};
      const ppCategories: string[] = Array.isArray(pp.categories) ? pp.categories : [];
      if (ppCategories.some((c) => /delivery|quick_commerce|courier|logistic|moving|transport/i.test(c))) {
        return true;
      }
      // 3. Primary category
      const primaryCategory = p.skills?.primaryCategory || p.category || '';
      if (/delivery|courier|logistic|moving|transport/i.test(primaryCategory)) {
        return true;
      }
      // 4. Skills list
      const skillList: any[] = Array.isArray(p.skills) ? p.skills : (p.skills?.list || []);
      return skillList.some(
        (s) =>
          /delivery|courier|logistic|moving|transport|package/i.test(s.name || '') ||
          /delivery|courier|logistic|moving|transport/i.test(s.category || '')
      );
    };

    const calcHaversine = (lat1: number, lon1: number, lat2: number, lon2: number): number => {
      const R = 6371;
      const dLat = ((lat2 - lat1) * Math.PI) / 180;
      const dLon = ((lon2 - lon1) * Math.PI) / 180;
      const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos((lat1 * Math.PI) / 180) *
          Math.cos((lat2 * Math.PI) / 180) *
          Math.sin(dLon / 2) *
          Math.sin(dLon / 2);
      const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      return R * c;
    };

    let candidates = Array.isArray(o.notifiedCandidates) && o.notifiedCandidates.length > 0 ? o.notifiedCandidates : [];
    if (candidates.length === 0) {
      try {
        const platformConn = await getPlatformDatabaseConnection();
        const db = platformConn?.db || mongoose.connection.db || (CustomerOrder.collection?.conn as any)?.db;
        if (db) {
          const rawProfiles = await db.collection('profiles').find(
            {
              $or: [
                {
                  'partnerProfile.categories': {
                    $in: [
                      'delivery_logistics',
                      'Delivery & Logistics',
                      'delivery_and_logistics',
                      'delivery_pickup_services',
                      'delivery-pickup-services',
                      'delivery',
                    ],
                  },
                },
                { 'partnerProfile.skills.delivery_logistics': { $exists: true } },
                { roles: { $in: ['delivery', 'delivery_partner'] } },
                { role: { $in: ['delivery', 'delivery_partner'] } },
              ],
              'partnerProfile.status': 'approved',
              'dataPrivacy.accountDeleted': { $ne: true },
            },
            {
              projection: {
                _id: 1, uid: 1, name: 1, fullName: 1, first_name: 1, last_name: 1,
                phone: 1, phone_number: 1, phoneNumber: 1, mobile: 1,
                roles: 1, role: 1, partnerProfile: 1, skills: 1, location: 1,
                currentLocation: 1, liveLocation: 1, homeLocation: 1,
                rating: 1, averageRating: 1, activeForQCommerce: 1,
              },
            }
          ).limit(50).toArray();

          const eligibleProfiles = rawProfiles.filter((p: any) => {
            if (!isDeliveryPartner(p)) return false;
            const pp = p.partnerProfile || {};
            if (!hasDeliveryLogisticsCategory(pp)) return false;
            if (pp.status !== 'approved' && !['delivery', 'delivery_partner'].includes(p.role)) return false;
            if (pp.onLeave === true) return false;
            const isQcActive =
              p.activeForQCommerce !== false &&
              pp.activeForQCommerce !== false &&
              (p.activeForQCommerce === true || pp.activeForQCommerce === true || pp.activeForQCommerceOrders === true);
            return isQcActive;
          });

          if (eligibleProfiles.length > 0) {
            candidates = eligibleProfiles
              .map((p: any) => {
                const pName = p.name || p.fullName || `${p.first_name || ''} ${p.last_name || ''}`.trim() || 'Delivery Partner';
                const pPhone = p.phone || p.phone_number || p.phoneNumber || p.mobile || '';
                const isPartnerAssigned = Boolean(
                  (assignedPartner && (assignedPartner.id === String(p.uid || p._id) || assignedPartner.phone === pPhone))
                );

                // Live GPS coordinates of the partner
                const liveCoords = (p.location as { coordinates?: number[] } | undefined)?.coordinates
                  || (p.currentLocation as { coordinates?: number[] } | undefined)?.coordinates
                  || (p.liveLocation as { coordinates?: number[] } | undefined)?.coordinates
                  || (p.homeLocation as { coordinates?: number[] } | undefined)?.coordinates;

                if (!Array.isArray(liveCoords) || liveCoords.length !== 2 || (liveCoords[0] === 0 && liveCoords[1] === 0)) {
                  return null;
                }

                let distKm = 0.5;
                if (
                  shopCoordinates &&
                  Array.isArray(shopCoordinates) &&
                  shopCoordinates.length === 2 &&
                  (shopCoordinates[0] !== 0 || shopCoordinates[1] !== 0)
                ) {
                  const calculated = calcHaversine(shopCoordinates[1], shopCoordinates[0], liveCoords[1], liveCoords[0]);
                  distKm = Number(calculated.toFixed(1));
                }

                // Strict proximity filter: only show partners within 3.0 km who get notified
                if (distKm > 3.0) {
                  return null;
                }

                const pp = p.partnerProfile || {};
                const dynamicRating =
                  typeof p.rating === 'number' && p.rating > 0
                    ? Number(p.rating.toFixed(1))
                    : typeof pp.rating === 'number' && pp.rating > 0
                    ? Number(pp.rating.toFixed(1))
                    : typeof p.averageRating === 'number' && p.averageRating > 0
                    ? Number(p.averageRating.toFixed(1))
                    : undefined;

                return {
                  partnerId: String(p._id),
                  partnerUid: p.uid || String(p._id),
                  name: pName,
                  phone: pPhone,
                  distKm,
                  rating: dynamicRating,
                  status: 'eligible',
                  pushStatus: 'sent',
                  pushSentAt: o.createdAt || new Date(),
                  responseStatus: isPartnerAssigned ? 'accepted' : 'pending',
                  role: 'delivery_logistics',
                };
              })
              .filter(Boolean) as any[];

            // Sort candidate delivery partners nearest first
            candidates.sort((a: any, b: any) => (a.distKm || 0) - (b.distKm || 0));
          }
        }
      } catch (err) {
        // ignore
      }
    } else {
      // Ensure candidate response status matches assigned partner if one is set
      candidates = candidates.map((cand: any) => {
        const isPartnerAssigned = Boolean(
          assignedPartner &&
          ((assignedPartner.id && String(cand.partnerUid || cand.partnerId) === String(assignedPartner.id)) ||
            (assignedPartner.phone && cand.phone && assignedPartner.phone === cand.phone) ||
            (assignedPartner.name && cand.name && assignedPartner.name.toLowerCase() === cand.name.toLowerCase()))
        );
        return {
          ...cand,
          status: cand.status || 'eligible',
          pushStatus: cand.pushStatus || 'sent',
          responseStatus: isPartnerAssigned ? 'accepted' : cand.responseStatus || 'pending',
        };
      });
    }

    const mapped = {
      id: String(o._id),
      orderNumber: o.orderNumber,
      createdAt: o.createdAt,
      updatedAt: o.updatedAt,
      status: o.status,
      fulfillmentStatus: o.fulfillmentStatus,
      paymentStatus: o.paymentStatus,
      amount: typeof o.amount === 'number' ? o.amount : (o.amountPaise || 0) / 100,
      amountPaise: o.amountPaise || 0,
      itemTotal,
      deliveryFee,
      handlingFee,
      partnerTip,
      partnerDeliveryFee: basePartnerPayout,
      discountAmount,
      couponDiscount: discountAmount,
      totalCustomerPaid,
      storePayout,
      platformCommission,
      commissionGst,
      partnerPayout,
      itemsCount: o.items?.length || 0,
      items: o.items || [],
      address: {
        ...o.address,
        coordinates: o.address?.coordinates || (o.address?.latitude && o.address?.longitude ? [o.address.longitude, o.address.latitude] : undefined),
      },
      shopName: o.shopName,
      sellerId: o.sellerId ? String(o.sellerId) : undefined,
      shopPhone,
      shopAddress,
      shopCoordinates,
      assignedPartner,
      dispatchStage,
      deliveryOtp: o.deliveryOtp || '4821',
      otpVerified: o.status === 'DELIVERED' || o.fulfillmentStatus === 'COMPLETED',
      couponCode: o.couponCode,
      fulfillmentEvents: o.fulfillmentEvents || [],
      acceptedAt: o.acceptedAt,
      preparingStartedAt: o.preparingStartedAt,
      readyAt: o.readyAt,
      rejectedReason: o.rejectedReason,
      rejectedNote: o.rejectedNote,
      cancellationReason: o.cancellationReason || o.cancelledReason,
      cancelledAt: o.cancelledAt,
      cancelledBy: o.cancelledBy,
      sellerNotifiedAt: o.sellerNotifiedAt,
      assignedAt: o.assignedAt || o.assignedTo?.assignedAt,
      journeyStartedAt: o.journeyStartedAt || o.onTheWayAt || (o.executionPhase === 'on_the_way' ? o.executionPhaseUpdatedAt : undefined),
      arrivedAt: o.arrivedAt || o.storeArrivedAt || (o.executionPhase === 'arrived' ? o.executionPhaseUpdatedAt : undefined),
      pickedUpAt: o.pickedUpAt || o.scannedAt || pickedUpEvent?.at,
      customerTransitStartedAt: o.customerTransitStartedAt || (o.fulfillmentStatus === 'HANDED_OVER' ? (pickedUpEvent?.at || o.updatedAt) : undefined),
      customerArrivedAt: o.customerArrivedAt,
      deliveredAt: o.deliveredAt || o.completedAt || completedEvent?.at,
      handoverCode: o.handoverCode,
      deliveryProofImages: Array.isArray(o.completionProof)
        ? o.completionProof.map((p: any) => (typeof p === 'string' ? p : p.url)).filter(Boolean)
        : Array.isArray(o.deliveryProofImages)
        ? o.deliveryProofImages
        : [],
      assignmentAttempts: Array.isArray(o.assignmentAttempts) ? o.assignmentAttempts : [],
      sellerSettlement,
      financialBreakdown,
      dispatchLog: {
        eligibleCount: candidates.length,
        notifiedCount: candidates.filter((c: any) => c.pushStatus === 'sent').length || candidates.length,
        acceptedCount: candidates.filter((c: any) => c.responseStatus === 'accepted').length,
        declinedCount: candidates.filter((c: any) => c.responseStatus === 'declined' || c.responseStatus === 'rejected').length,
        activeCount: candidates.filter((c: any) => c.responseStatus === 'pending' || !c.responseStatus).length,
        notifiedAt: o.dispatchNotifiedAt || o.createdAt,
        candidates,
      },
      customerRating: o.customerReview?.deliveryPartnerRating,
      deliveryPartnerRating: o.customerReview?.deliveryPartnerRating,
      itemRatings: o.customerReview?.itemRatings || [],
      customerReview: o.customerReview ? {
        deliveryPartnerRating: o.customerReview.deliveryPartnerRating,
        deliveryPartnerUid: o.customerReview.deliveryPartnerUid,
        deliveryPartnerName: o.customerReview.deliveryPartnerName || assignedPartner?.name,
        itemRatings: Array.isArray(o.customerReview.itemRatings) ? o.customerReview.itemRatings.map((ir: any) => {
          const matchItem = (o.items || []).find((it: any) => it.productSlug && it.productSlug === ir.productSlug);
          return {
            productSlug: ir.productSlug || matchItem?.productSlug || '',
            name: ir.name || matchItem?.name || ir.productSlug || 'Product',
            rating: typeof ir.rating === 'number' ? ir.rating : 5,
            description: typeof ir.description === 'string' ? ir.description : '',
          };
        }) : [],
        submittedAt: o.customerReview.submittedAt,
      } : undefined,
    };
    return success(res, mapped);
  } catch (e) { next(e); }
});

export const OPERATIONS_ALERT_RECIPIENTS = [
  'harishv@cognitbotz.com',
  'nukaraju@trizenventures.com',
  'durgamshiva@cognitbotz.com',
  'shivakumar@cognitbotz.com',
  'bharatr@cognitbotz.com',
  'saikumarn@cognitbotz.com',
  'avvaruasishvenkat.22.cse@anits.edu.in',
  'vinayreddy@cognitbotz.com',
];

export async function getOperationsAlertRecipients(): Promise<string[]> {
  try {
    const config = await ShopRegistrationNotificationConfig.findOne().sort({ createdAt: -1 }).lean();
    if (config?.recipientEmails && Array.isArray(config.recipientEmails) && config.recipientEmails.length > 0) {
      const valid = config.recipientEmails.map((e) => String(e).trim().toLowerCase()).filter((e) => e.includes('@'));
      if (valid.length > 0) return valid;
    }
  } catch (e) {
    // ignore
  }

  try {
    const db = mongoose.connection.db;
    if (db) {
      const taskSettings = await db.collection('taskpostedemailsettings').findOne({ key: 'task_posted_email' });
      if (taskSettings?.recipients && Array.isArray(taskSettings.recipients) && taskSettings.recipients.length > 0) {
        const valid = taskSettings.recipients.map((e: any) => String(e).trim().toLowerCase()).filter((e: string) => e.includes('@'));
        if (valid.length > 0) return valid;
      }
    }
  } catch (e) {
    // ignore
  }

  return [...OPERATIONS_ALERT_RECIPIENTS];
}

// Admin: get order email notification status audit
router.get('/admin/orders/:id/email-status', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id;
    const query = {
      $or: [
        ...(mongoose.Types.ObjectId.isValid(id) ? [{ _id: new mongoose.Types.ObjectId(id) }] : []),
        { orderNumber: id },
      ],
    };
    const order = (await CustomerOrder.findOne(query).lean()) as any;
    if (!order) throw new AppError('Order not found', 404);

    const configuredRecipients = await getOperationsAlertRecipients();
    const orderIdStr = String(order._id);

    // 1. Check existing attempt audit record in OrderEmailAttempt collection
    const attempt = await OrderEmailAttempt.findOne({
      $or: [{ orderId: orderIdStr }, { orderNumber: order.orderNumber }],
    }).lean();

    if (attempt) {
      return success(res, {
        status: attempt.status,
        recipients: attempt.recipients?.length ? attempt.recipients : configuredRecipients,
        sentRecipients: attempt.sentRecipients || [],
        failedRecipients: attempt.failedRecipients || [],
        lastAttemptAt: attempt.lastAttemptAt,
        error: attempt.error,
      });
    }

    // 2. Fallback if no attempt record exists yet
    const hasBeenNotified = Boolean(order.sellerNotifiedAt || order.status === 'DELIVERED');
    const status = hasBeenNotified ? 'sent' : 'not_sent';

    return success(res, {
      status,
      recipients: configuredRecipients,
      sentRecipients: hasBeenNotified ? configuredRecipients : [],
      failedRecipients: [],
      lastAttemptAt: order.sellerNotifiedAt || null,
    });
  } catch (e) { next(e); }
});

// Admin: trigger or retry email notifications for order
router.post('/admin/orders/:id/send-email', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id;
    const { retryFailedOnly } = req.body || {};
    const query = {
      $or: [
        ...(mongoose.Types.ObjectId.isValid(id) ? [{ _id: new mongoose.Types.ObjectId(id) }] : []),
        { orderNumber: id },
      ],
    };
    const order = await CustomerOrder.findOne(query);
    if (!order) throw new AppError('Order not found', 404);

    const orderIdStr = String(order._id);
    const configuredRecipients = await getOperationsAlertRecipients();

    const previousAttempt = await OrderEmailAttempt.findOne({
      $or: [{ orderId: orderIdStr }, { orderNumber: order.orderNumber }],
    });

    const recipientsToAttempt = retryFailedOnly
      ? selectRetryRecipients(previousAttempt, configuredRecipients)
      : configuredRecipients;

    if (retryFailedOnly && recipientsToAttempt.length === 0) {
      return success(res, {
        status: previousAttempt?.status || 'sent',
        recipients: configuredRecipients,
        sentRecipients: previousAttempt?.sentRecipients || configuredRecipients,
        failedRecipients: [],
        lastAttemptAt: previousAttempt?.lastAttemptAt || new Date(),
        message: 'No failed recipients to retry; all recipients previously received the notification.',
      });
    }

    // Dispatch email notification individually to operations team
    const dispatchResult = await EmailServiceClient.sendOrderAlertEmail({
      recipients: recipientsToAttempt,
      orderNumber: order.orderNumber,
      orderId: orderIdStr,
      shopName: order.shopName,
      amount: (order.amountPaise || 0) / 100,
      placedAt: order.createdAt || new Date(),
    });

    const mergedSent = Array.from(
      new Set([...(previousAttempt?.sentRecipients || []), ...dispatchResult.sentRecipients])
    );
    const updatedFailed = dispatchResult.failedRecipients;
    const overallStatus: 'sent' | 'partial' | 'failed' =
      updatedFailed.length === 0
        ? 'sent'
        : mergedSent.length > 0
        ? 'partial'
        : 'failed';

    const now = new Date();
    await OrderEmailAttempt.findOneAndUpdate(
      { $or: [{ orderId: orderIdStr }, { orderNumber: order.orderNumber }] },
      {
        $set: {
          orderId: orderIdStr,
          orderNumber: order.orderNumber,
          status: overallStatus,
          recipients: configuredRecipients,
          sentRecipients: mergedSent,
          failedRecipients: updatedFailed,
          lastAttemptAt: now,
          error: dispatchResult.error,
        },
      },
      { upsert: true, new: true }
    );

    order.sellerNotifiedAt = now;
    await order.save();

    return success(res, {
      status: overallStatus,
      recipients: configuredRecipients,
      sentRecipients: mergedSent,
      failedRecipients: updatedFailed,
      lastAttemptAt: now,
      error: dispatchResult.error,
      message:
        overallStatus === 'sent'
          ? 'Operations alert email sent to all configured recipients'
          : overallStatus === 'partial'
          ? 'Alert sent to some recipients; some failed'
          : 'Failed to deliver alert to recipients',
    });
  } catch (e) { next(e); }
});

// Admin: assign delivery partner to order
router.post('/admin/orders/:id/assign', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id;
    const { partnerId, partnerName, partnerPhone, vehicleType } = req.body;
    const query = {
      $or: [
        ...(mongoose.Types.ObjectId.isValid(id) ? [{ _id: new mongoose.Types.ObjectId(id) }] : []),
        { orderNumber: id },
      ],
    };
    const order = await CustomerOrder.findOne(query);
    if (!order) throw new AppError('Order not found', 404);

    const now = new Date();
    const previousPartnerName = order.assignedTo?.name || order.assignedHelperName || order.partnerName;
    const previousPartnerId = order.assignedTo?.userId || order.partnerId;

    if (!Array.isArray(order.assignmentAttempts)) {
      order.assignmentAttempts = [];
    }

    // If an existing partner was assigned and is being replaced, update the previous attempt
    if (previousPartnerName && previousPartnerName !== partnerName) {
      const lastAttempt = order.assignmentAttempts[order.assignmentAttempts.length - 1];
      if (lastAttempt && lastAttempt.partnerName === previousPartnerName && lastAttempt.status === 'assigned') {
        lastAttempt.status = 'unassigned';
        lastAttempt.cancelledAt = now;
        lastAttempt.cancellationReason = 'Reassigned to another partner by admin';
      } else if (!lastAttempt || lastAttempt.partnerName !== previousPartnerName) {
        order.assignmentAttempts.push({
          attempt: order.assignmentAttempts.length + 1,
          partnerId: previousPartnerId ? String(previousPartnerId) : null,
          partnerName: previousPartnerName,
          partnerPhone: order.assignedTo?.phone || order.partnerPhone || null,
          assignedAt: order.assignedAt || order.assignedTo?.assignedAt || now,
          status: 'unassigned',
          cancelledAt: now,
          cancellationReason: 'Reassigned to another partner by admin',
        });
      }
    }

    // Resolve partner details from platform database if possible
    let profileOid: mongoose.Types.ObjectId | null = null;
    let partnerUid: string | null = null;
    let resolvedName = partnerName;
    let resolvedPhone = partnerPhone;

    try {
      const platformConn = await getPlatformDatabaseConnection();
      const pDb = platformConn?.db || mongoose.connection.db;
      if (pDb) {
        const queryCond = [];
        if (partnerId) {
          if (mongoose.Types.ObjectId.isValid(partnerId)) {
            queryCond.push({ _id: new mongoose.Types.ObjectId(partnerId) });
          }
          queryCond.push({ uid: partnerId });
        }
        if (partnerPhone) {
          queryCond.push({ phone: partnerPhone });
        }
        if (queryCond.length > 0) {
          const profileDoc = await pDb.collection('profiles').findOne({ $or: queryCond });
          if (profileDoc) {
            profileOid = profileDoc._id;
            partnerUid = profileDoc.uid || String(profileDoc._id);
            if (!resolvedName && profileDoc.name) resolvedName = profileDoc.name;
            if (!resolvedPhone && profileDoc.phone) resolvedPhone = profileDoc.phone;
          }
        }
      }
    } catch {
      // ignore
    }

    if (!profileOid && partnerId && mongoose.Types.ObjectId.isValid(partnerId)) {
      profileOid = new mongoose.Types.ObjectId(partnerId);
    }
    if (!partnerUid) {
      partnerUid = partnerId || (profileOid ? String(profileOid) : null);
    }

    // Record the new assignment attempt
    order.assignmentAttempts.push({
      attempt: order.assignmentAttempts.length + 1,
      partnerId: profileOid || (partnerUid ? (mongoose.Types.ObjectId.isValid(partnerUid) ? new mongoose.Types.ObjectId(partnerUid) : null) : null),
      partnerUid,
      partnerName: resolvedName,
      partnerPhone: resolvedPhone || null,
      assignedAt: now,
      status: 'assigned',
    });

    order.assignedTo = {
      userId: partnerUid || (profileOid ? String(profileOid) : 'prt_' + Date.now()),
      profileId: profileOid ? String(profileOid) : (partnerUid || 'prt_' + Date.now()),
      name: resolvedName,
      phone: resolvedPhone,
      vehicleType: vehicleType || undefined,
      role: 'delivery_partner',
      assignedAt: now,
    };
    order.assignedHelperName = resolvedName;
    order.partnerId = profileOid || (partnerUid && mongoose.Types.ObjectId.isValid(partnerUid) ? new mongoose.Types.ObjectId(partnerUid) : null);
    order.partnerUid = partnerUid;
    order.assigneeId = profileOid || (partnerUid && mongoose.Types.ObjectId.isValid(partnerUid) ? new mongoose.Types.ObjectId(partnerUid) : null);
    order.assigneeUid = partnerUid;
    order.partnerName = resolvedName;
    order.partnerPhone = resolvedPhone || null;
    order.assignedAt = now;
    order.assignmentStatus = 'assigned';

    if (['open', 'CONFIRMED', 'PAID', 'PENDING_ACCEPT'].includes(String(order.status))) {
      order.status = 'assigned' as any;
    }
    if (!order.fulfillmentStatus || order.fulfillmentStatus === 'PENDING_ACCEPT') {
      order.fulfillmentStatus = 'ACCEPTED';
    }

    // Update candidate responseStatus in notifiedCandidates
    if (Array.isArray(order.notifiedCandidates)) {
      order.notifiedCandidates.forEach((c: any) => {
        if (
          (partnerId && (c.partnerUid === partnerId || c.partnerId === partnerId)) ||
          (partnerPhone && c.phone === partnerPhone) ||
          (partnerName && c.name?.toLowerCase() === partnerName.toLowerCase())
        ) {
          c.responseStatus = 'accepted';
        }
      });
    }

    await order.save();
    return success(res, {
      message: 'Partner assigned successfully',
      orderId: order._id,
      assignmentAttempts: order.assignmentAttempts,
      dispatchLog: {
        notifiedCount: order.notifiedPartnerCount || (order.notifiedCandidates?.length || 0),
        notifiedAt: order.dispatchNotifiedAt || now,
        candidates: order.notifiedCandidates || [],
      },
    });
  } catch (e) { next(e); }
});

// Admin: unassign delivery partner from order
router.post('/admin/orders/:id/unassign', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id;
    const { reason } = req.body || {};
    const query = {
      $or: [
        ...(mongoose.Types.ObjectId.isValid(id) ? [{ _id: new mongoose.Types.ObjectId(id) }] : []),
        { orderNumber: id },
      ],
    };
    const order = await CustomerOrder.findOne(query);
    if (!order) throw new AppError('Order not found', 404);

    const now = new Date();
    const prevPartnerName = order.assignedTo?.name || order.assignedHelperName || order.partnerName;
    const prevPartnerId = order.assignedTo?.userId || order.partnerId;

    if (!Array.isArray(order.assignmentAttempts)) {
      order.assignmentAttempts = [];
    }

    if (prevPartnerName) {
      const lastAttempt = order.assignmentAttempts[order.assignmentAttempts.length - 1];
      if (lastAttempt && lastAttempt.partnerName === prevPartnerName && lastAttempt.status === 'assigned') {
        lastAttempt.status = 'unassigned';
        lastAttempt.cancelledAt = now;
        lastAttempt.cancellationReason = reason || 'Unassigned by admin';
      } else {
        order.assignmentAttempts.push({
          attempt: order.assignmentAttempts.length + 1,
          partnerId: prevPartnerId ? String(prevPartnerId) : null,
          partnerName: prevPartnerName,
          partnerPhone: order.assignedTo?.phone || order.partnerPhone || null,
          assignedAt: order.assignedAt || order.assignedTo?.assignedAt || now,
          status: 'unassigned',
          cancelledAt: now,
          cancellationReason: reason || 'Unassigned by admin',
        });
      }
    }

    order.assignedTo = undefined;
    order.assignedHelperName = null;
    order.partnerId = null;
    order.partnerUid = null;
    order.partnerName = null;
    order.partnerPhone = null;
    order.status = 'open' as any;
    order.fulfillmentStatus = 'PENDING_ACCEPT';
    order.assignmentStatus = 'pending';

    // Mark candidate as declined/unassigned in notifiedCandidates
    if (Array.isArray(order.notifiedCandidates) && prevPartnerName) {
      order.notifiedCandidates.forEach((c: any) => {
        if (
          (prevPartnerId && (c.partnerUid === String(prevPartnerId) || c.partnerId === String(prevPartnerId))) ||
          c.name?.toLowerCase() === prevPartnerName.toLowerCase()
        ) {
          c.responseStatus = 'declined';
          c.rejectionReason = reason || 'Unassigned by admin';
        }
      });
    }

    await order.save();
    return success(res, {
      message: 'Partner unassigned successfully',
      orderId: order._id,
      assignmentAttempts: order.assignmentAttempts,
      dispatchLog: {
        notifiedCount: order.notifiedPartnerCount || (order.notifiedCandidates?.length || 0),
        notifiedAt: order.dispatchNotifiedAt || now,
        candidates: order.notifiedCandidates || [],
      },
    });
  } catch (e) { next(e); }
});

// Admin: Ping / resend push notification to a specific delivery partner candidate
router.post('/admin/orders/:id/notify-partner', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id;
    const { partnerUid, partnerName, partnerPhone } = req.body || {};
    const query = {
      $or: [
        ...(mongoose.Types.ObjectId.isValid(id) ? [{ _id: new mongoose.Types.ObjectId(id) }] : []),
        { orderNumber: id },
      ],
    };
    const order = await CustomerOrder.findOne(query);
    if (!order) throw new AppError('Order not found', 404);

    const now = new Date();
    if (!Array.isArray(order.notifiedCandidates)) {
      order.notifiedCandidates = [];
    }

    let candidate = order.notifiedCandidates.find(
      (c: any) => (partnerUid && c.partnerUid === partnerUid) || (partnerPhone && c.phone === partnerPhone)
    );

    if (candidate) {
      candidate.pushStatus = 'sent';
      candidate.pushSentAt = now;
      candidate.responseStatus = 'pending';
    } else {
      order.notifiedCandidates.push({
        partnerUid: partnerUid || `candidate_${Date.now()}`,
        name: partnerName || 'Delivery Partner',
        phone: partnerPhone || '',
        distanceKm: 1.0,
        pushStatus: 'sent',
        pushSentAt: now,
        responseStatus: 'pending',
      });
    }
    order.notifiedPartnerCount = order.notifiedCandidates.length;

    // Trigger best-effort dispatch notification via task-service
    await notifyAvailableQcOrder({
      orderId: String(order._id),
      orderNumber: order.orderNumber,
      sellerId: String(order.sellerId || ''),
      shopName: order.shopName || undefined,
      deliveryFee: order.deliveryFeePaise ? order.deliveryFeePaise / 100 : undefined,
    }).catch(() => null);

    await order.save();
    return success(res, {
      message: `Push notification ping sent to ${partnerName || 'partner'}`,
      dispatchLog: {
        notifiedCount: order.notifiedPartnerCount || order.notifiedCandidates.length,
        notifiedAt: order.dispatchNotifiedAt || now,
        candidates: order.notifiedCandidates,
      },
    });
  } catch (e) { next(e); }
});

// Admin: Re-broadcast push notifications to all delivery partners within 3.0 km
router.post('/admin/orders/:id/broadcast-dispatch', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id;
    const query = {
      $or: [
        ...(mongoose.Types.ObjectId.isValid(id) ? [{ _id: new mongoose.Types.ObjectId(id) }] : []),
        { orderNumber: id },
      ],
    };
    const order = await CustomerOrder.findOne(query);
    if (!order) throw new AppError('Order not found', 404);

    let coords: [number, number] | undefined = undefined;
    if (Array.isArray(order.shopCoordinates) && order.shopCoordinates.length === 2) {
      coords = order.shopCoordinates;
    } else if (order.sellerId) {
      const store = (await SellerOnboarding.findOne({
        $or: [{ sellerId: order.sellerId }, { _id: order.sellerId }],
      }).lean()) as any;
      if (store && store.longitude && store.latitude) {
        coords = [store.longitude, store.latitude];
        order.shopCoordinates = coords;
        await order.save();
      }
    }

    const result = await notifyAvailableQcOrder({
      orderId: String(order._id),
      orderNumber: order.orderNumber,
      sellerId: String(order.sellerId || ''),
      shopName: order.shopName || undefined,
      shopCoordinates: coords,
      shopAddress: order.shopAddress || undefined,
      deliveryFee: order.deliveryFeePaise ? order.deliveryFeePaise / 100 : undefined,
    });

    const refreshedOrder = await CustomerOrder.findOne(query).lean();
    return success(res, {
      message: 'Broadcast dispatch notification sent to partners within 3.0 km',
      result,
      dispatchLog: {
        notifiedCount: (refreshedOrder as any)?.notifiedPartnerCount || ((refreshedOrder as any)?.notifiedCandidates?.length || 0),
        notifiedAt: (refreshedOrder as any)?.dispatchNotifiedAt || new Date(),
        candidates: (refreshedOrder as any)?.notifiedCandidates || [],
      },
    });
  } catch (e) { next(e); }
});

// Admin: delete/cancel order
router.delete('/admin/orders/:id', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id;
    const { reason } = req.body || {};
    const query = {
      $or: [
        ...(mongoose.Types.ObjectId.isValid(id) ? [{ _id: new mongoose.Types.ObjectId(id) }] : []),
        { orderNumber: id },
      ],
    };
    const order = await CustomerOrder.findOne(query);
    if (!order) throw new AppError('Order not found', 404);

    order.status = 'CANCELLED' as any;
    order.fulfillmentStatus = 'CANCELLED';
    order.rejectedReason = 'OTHER';
    order.rejectedNote = reason || 'Cancelled by Admin';
    await order.save();
    return success(res, { message: 'Order cancelled/deleted successfully' });
  } catch (e) { next(e); }
});

// Admin: list all sellers (scoped to assigned sellers for SELLER_OPERATIONS_ADMIN)
router.get('/', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try { return success(res, await SellerService.listSellers(req.query as never, req.user)); } catch (e) { next(e); }
});

// Admin: create seller account
router.post('/admin/create', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { fullName, mobileNumber, email, shopName, category } = req.body;
    if (!mobileNumber || !fullName) {
      return res.status(400).json({ success: false, error: 'Full name and mobile number are required' });
    }
    const cleanPhone = String(mobileNumber).replace(/\D/g, '').slice(-10);
    const userId = `S-${Math.floor(1000 + Math.random() * 9000)}`;
    const isOpsAdmin = req.user?.role === 'SELLER_OPERATIONS_ADMIN';
    const seller = await Seller.create({
      userId,
      fullName: String(fullName).trim(),
      mobileNumber: cleanPhone,
      email: email ? String(email).trim().toLowerCase() : undefined,
      status: 'ACTIVE',
      onboardingStatus: shopName ? 'PENDING_APPROVAL' : 'DRAFT',
      ...(isOpsAdmin && req.user?.sub
        ? {
          assignedAdminId: new mongoose.Types.ObjectId(req.user.sub),
          assignedAt: new Date(),
          assignedBy: req.user.sub,
        }
        : {}),
    });

    if (shopName) {
      await SellerOnboarding.create({
        sellerId: seller._id,
        fullName: seller.fullName,
        mobileNumber: cleanPhone,
        email: seller.email,
        shopName: String(shopName).trim(),
        category: category || 'grocery',
        status: 'PENDING_APPROVAL',
      });

      void ShopRegistrationNotificationService.handleShopRegistration({
        sellerId: String(seller._id),
        shopName: String(shopName).trim(),
        category: category || 'grocery',
        location: req.body.address || req.body.location || '',
        ownerName: seller.fullName,
        mobileNumber: cleanPhone,
        email: seller.email,
        registeredAt: new Date(),
      });
    }

    if (!isOpsAdmin) {
      const assigned = await SellerAssignmentService.assignIfUnassignedBestEffort(
        seller._id as mongoose.Types.ObjectId,
        'adminCreate',
      );
      if (assigned) {
        seller.assignedAdminId = new mongoose.Types.ObjectId(assigned.id);
        seller.assignedAt = new Date();
        seller.assignedBy = 'ROUND_ROBIN';
      }
    }

    return success(res, seller, 201);
  } catch (e) { next(e); }
});

// Super Admin: list Seller Operations Admins (active-only by default, or all with ?includeInactive=true)
router.get('/admin/support-admins', ...requireSuperAdmin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const includeInactive = String(req.query.includeInactive || '').toLowerCase() === 'true';
    return success(res, await SellerAssignmentService.listSupportAdmins(includeInactive));
  } catch (e) { next(e); }
});

// Super Admin: manually assign or reassign a seller to a Seller Operations Admin
router.patch('/:id([0-9a-fA-F]{24})/assign', ...requireSuperAdmin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const result = await SellerAssignmentService.assignSellerToAdmin(
      req.params.id,
      req.body?.assignedAdminId ?? null,
      req.user!.sub,
    );
    return success(res, result);
  } catch (e) { next(e); }
});

// Admin: approvals (must be registered before /:id)
router.get('/approvals/list', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try { return success(res, await SellerService.listApprovals(req.query as never, req.user)); } catch (e) { next(e); }
});

// Admin: approved seller stores
router.get('/stores', ...requireAdmin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try { return success(res, await SellerService.listStores(req.query as never, req.user)); } catch (e) { next(e); }
});

router.get('/:id([0-9a-fA-F]{24})/financial-summary', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await SellerAssignmentService.assertSellerAccess(req.params.id, req.user);
    return success(res, await AdminSellerFinancialService.getSellerFinancialSummary(req.params.id));
  } catch (e) { next(e); }
});

router.get('/:id([0-9a-fA-F]{24})/payouts', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await SellerAssignmentService.assertSellerAccess(req.params.id, req.user);
    return success(res, await AdminSellerFinancialService.listPayouts({ sellerId: req.params.id, ...req.query as any }));
  } catch (e) { next(e); }
});

router.get('/:id([0-9a-fA-F]{24})/settlements', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await SellerAssignmentService.assertSellerAccess(req.params.id, req.user);
    return success(res, await AdminSellerFinancialService.getSellerSettlements(req.params.id, Number(req.query.page || 1), Number(req.query.limit || 20)));
  } catch (e) { next(e); }
});

router.get('/:id([0-9a-fA-F]{24})/store/categories', ...requireAdmin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await SellerAssignmentService.assertSellerAccess(req.params.id, req.user);
    return success(res, await SellerService.getStoreCategories(req.params.id));
  } catch (e) { next(e); }
});

router.get('/:id([0-9a-fA-F]{24})/store/products', ...requireAdmin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await SellerAssignmentService.assertSellerAccess(req.params.id, req.user);
    return success(res, await SellerService.getStoreProducts(req.params.id, req.query as never));
  } catch (e) { next(e); }
});

router.post('/:id([0-9a-fA-F]{24})/store/products', ...requireAdmin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await SellerAssignmentService.assertSellerAccess(req.params.id, req.user);
    const adminId = (req as any).user?.id || (req as any).user?._id || 'admin';
    const result = await SellerService.adminAddProductToStore(req.params.id, req.body, String(adminId));
    return success(res, result, 201);
  } catch (e) { next(e); }
});

router.post('/admin/stores/add-product', ...requireAdmin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { sellerId, ...payload } = req.body;
    if (!sellerId) throw new AppError('sellerId is required in request body', 400);
    await SellerAssignmentService.assertSellerAccess(String(sellerId), req.user);
    const adminId = (req as any).user?.id || (req as any).user?._id || 'admin';
    const result = await SellerService.adminAddProductToStore(String(sellerId), payload, String(adminId));
    return success(res, result, 201);
  } catch (e) { next(e); }
});

router.get('/:id([0-9a-fA-F]{24})/orders', ...requireSellerAdmin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await SellerAssignmentService.assertSellerAccess(req.params.id, req.user);
    const { status, page, limit, search } = req.query as Record<string, string>;
    const sellerId = new mongoose.Types.ObjectId(req.params.id);
    const filter: Record<string, any> = { sellerId };
    if (status && status !== 'all') {
      const s = status.toUpperCase();
      if (s === 'CANCELLED') filter.$or = [{ status: { $in: ['CANCELLED', 'FAILED'] } }, { fulfillmentStatus: { $in: ['REJECTED', 'CANCELLED'] } }];
      else if (s === 'COMPLETED') filter.$or = [{ status: 'DELIVERED' }, { fulfillmentStatus: 'HANDED_OVER' }];
      else if (s === 'OPEN') filter.status = { $in: ['PENDING_PAYMENT', 'PAID', 'CONFIRMED'] };
      else filter.$or = [{ status: s }, { fulfillmentStatus: s }];
    }
    if (search?.trim()) {
      const regex = { $regex: search.trim(), $options: 'i' };
      filter.$or = [
        { orderNumber: regex },
        { 'address.name': regex },
        { 'address.phone': regex },
      ];
    }
    const pageNum = Math.max(1, parseInt(page || '1', 10));
    const limitNum = Math.max(1, Math.min(100, parseInt(limit || '20', 10)));
    const [total, orders] = await Promise.all([
      CustomerOrder.countDocuments(filter),
      CustomerOrder.find(filter)
        .sort({ createdAt: -1 })
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean(),
    ]);
    return success(res, {
      items: orders.map((o: any) => ({
        id: String(o._id),
        orderNumber: o.orderNumber,
        createdAt: o.createdAt,
        status: o.status,
        fulfillmentStatus: o.fulfillmentStatus,
        paymentStatus: o.paymentStatus,
        amount: typeof o.amount === 'number' ? o.amount : (o.amountPaise || 0) / 100,
        amountPaise: o.amountPaise || 0,
        itemsCount: o.items?.length || 0,
        items: o.items || [],
        address: o.address,
        shopName: o.shopName,
      })),
      total,
      page: pageNum,
      totalPages: Math.ceil(total / limitNum) || 1,
      limit: limitNum,
    });
  } catch (e) { next(e); }
});

// Admin: list staff members and store roles for a specific seller/store
router.get('/:id([0-9a-fA-F]{24})/staff', ...requireSellerAdmin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await SellerAssignmentService.assertSellerAccess(req.params.id, req.user);
    const sellerObjectId = new mongoose.Types.ObjectId(req.params.id);
    const sellerExists = await Seller.exists({ _id: sellerObjectId });
    if (!sellerExists) {
      throw new AppError('Seller not found', 404);
    }

    const [staffDocs, roleDocs] = await Promise.all([
      SellerStaff.find({
        sellerId: sellerObjectId,
        status: { $ne: 'REMOVED' },
      })
        .populate('roleId', 'name isSystem permissions')
        .sort({ createdAt: -1 })
        .lean(),
      SellerRole.find({ sellerId: sellerObjectId })
        .select('_id name description isSystem permissions')
        .sort({ isSystem: -1, name: 1 })
        .lean(),
    ]);

    const now = Date.now();
    const items = staffDocs.map((s: any) => {
      const populatedRole = s.roleId && typeof s.roleId === 'object' ? s.roleId : null;
      const effectivePermissions: string[] =
        Array.isArray(populatedRole?.permissions) && populatedRole.permissions.length > 0
          ? populatedRole.permissions
          : Array.isArray(s.permissions)
            ? s.permissions
            : [];
      const isExpired =
        s.status === 'PENDING' &&
        Boolean(s.invitationExpiresAt) &&
        new Date(s.invitationExpiresAt).getTime() < now;

      return {
        id: String(s._id),
        name: s.name,
        phone: s.phone,
        role: populatedRole?.name || s.role || 'Staff',
        isSystemRole: Boolean(populatedRole?.isSystem),
        permissions: effectivePermissions,
        status: s.status,
        isExpired,
        invitedAt: s.invitedAt || s.createdAt,
        invitationExpiresAt: s.invitationExpiresAt || null,
        acceptedAt: s.acceptedAt || null,
        activatedAt: s.activatedAt || null,
        lastLoginAt: s.lastLoginAt || null,
        devicesCount: Array.isArray(s.devices) ? s.devices.length : 0,
        temporaryUntil: s.temporaryUntil || null,
      };
    });

    const summary = {
      total: items.length,
      active: items.filter((s) => s.status === 'ACTIVE' || s.status === 'ACCEPTED').length,
      pending: items.filter((s) => s.status === 'PENDING' && !s.isExpired).length,
      expired: items.filter((s) => s.isExpired).length,
      inactiveSuspended: items.filter((s) => s.status === 'INACTIVE' || s.status === 'SUSPENDED').length,
    };

    return success(res, {
      items,
      roles: roleDocs.map((r: any) => ({
        id: String(r._id),
        name: r.name,
        description: r.description || '',
        isSystem: Boolean(r.isSystem),
        permissions: r.permissions || [],
      })),
      summary,
    });
  } catch (e) { next(e); }
});

// Secure document access: authorizes requester via signed token or JWT role & seller ownership
router.get('/:id([0-9a-fA-F]{24})/documents/:docIdOrType/file', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const sellerId = req.params.id;
    const docIdOrType = req.params.docIdOrType;

    // SEC-V03: Set security and no-cache headers BEFORE any redirect, stream, or error response
    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    // 1. Authorization: check Query Token or Bearer JWT
    const { token, expires } = req.query as { token?: string; expires?: string };
    let authorized = false;
    let isAdmin = false;
    let verifiedAdminUser: { sub?: string; role?: string } | undefined;

    if (token) {
      if (verifyDocumentAccessToken(sellerId, docIdOrType, token, expires)) {
        authorized = true;
      }
    }

    if (!authorized) {
      const header = req.headers.authorization;
      const bearerToken = header?.startsWith('Bearer ') ? header.slice(7) : null;
      if (bearerToken) {
        try {
          const user = verifyToken(bearerToken);
          // Check role permissions:
          // Admin review personnel (SUPER_ADMIN, SELLER_OPERATIONS_ADMIN, OPERATIONS_ADMIN, ADMIN)
          const adminRoles = ['SUPER_ADMIN', 'SELLER_OPERATIONS_ADMIN', 'OPERATIONS_ADMIN', 'ADMIN'];
          if (adminRoles.includes(user.role) || (user as any).isSuperAdmin) {
            authorized = true;
            isAdmin = true;
            verifiedAdminUser = user;
          } else if (user.role === 'SELLER') {
            // Check seller ownership association
            let effectiveSellerId = user.sellerId;
            if (!effectiveSellerId) {
              const profile = await fetchVerifiedProfile(bearerToken);
              const resolution = await resolveSellerByUidOrPhone({
                userId: user.sub,
                verifiedPhone: profile?.phone,
              });
              if (resolution.ok) {
                effectiveSellerId = resolution.seller._id.toString();
              }
            }
            if (effectiveSellerId && effectiveSellerId === sellerId) {
              authorized = true;
            } else {
              return res.status(403).json({ success: false, error: 'Forbidden: Access denied to another seller documents' });
            }
          } else {
            return res.status(403).json({ success: false, error: 'Forbidden: Insufficient privileges' });
          }
        } catch {
          // Token verification failed
        }
      }
    }

    if (!authorized) {
      return res.status(401).json({ success: false, error: 'Authentication or valid access token required' });
    }

    if (isAdmin && verifiedAdminUser?.role === 'SELLER_OPERATIONS_ADMIN') {
      await SellerAssignmentService.assertSellerAccess(sellerId, verifiedAdminUser);
    }

    // SEC-V06: Check seller account status before serving documents
    const seller = await Seller.findById(sellerId);
    if (!seller) {
      const onb = await SellerOnboarding.findOne({ sellerId });
      if (!onb) {
        return res.status(404).json({ success: false, error: 'Seller not found' });
      }
    } else if (!isAdmin) {
      // Non-admin access (seller JWT or query token): verify seller status is not suspended or deleted
      if (seller.status === 'SUSPENDED' || seller.status === 'DELETED') {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Seller account is suspended or deleted',
        });
      }
    }

    // 2. Fetch document record for this seller from database (never trust client-supplied path)
    let fileUrl: string | undefined;
    let mimeType: string = 'application/octet-stream';
    let fileName: string = 'document';

    if (mongoose.Types.ObjectId.isValid(docIdOrType)) {
      const doc = await SellerDocument.findOne({ _id: docIdOrType, sellerId });
      if (doc?.fileUrl) {
        fileUrl = doc.fileUrl;
        if (doc.mimeType) mimeType = doc.mimeType;
        if (doc.fileName) fileName = doc.fileName;
      }
    }

    if (!fileUrl) {
      // Search by documentType
      const normalizedDocType = docIdOrType.toUpperCase().replace(/[- ]/g, '_');
      const doc = await SellerDocument.findOne({
        sellerId,
        $or: [
          { documentType: normalizedDocType },
          { documentType: docIdOrType },
          { fileName: docIdOrType },
        ],
      });
      if (doc?.fileUrl) {
        fileUrl = doc.fileUrl;
        if (doc.mimeType) mimeType = doc.mimeType;
        if (doc.fileName) fileName = doc.fileName;
      }
    }

    if (!fileUrl) {
      // Fallback check on SellerOnboarding
      const onboarding = await SellerOnboarding.findOne({ sellerId });
      const lower = docIdOrType.toLowerCase();
      const oAny = onboarding as any;
      if ((lower.includes('bank') || lower.includes('passbook')) && (onboarding?.bankAccount?.passbookImageUrl || onboarding?.bankAccount?.passbookUri)) {
        fileUrl = onboarding.bankAccount.passbookImageUrl || onboarding.bankAccount.passbookUri;
        fileName = 'passbook';
      } else if (lower.includes('pan') && (oAny?.panCardUrl || oAny?.panCardUri || oAny?.panImageUrl || oAny?.panDocumentUri)) {
        fileUrl = oAny.panCardUrl || oAny.panCardUri || oAny.panImageUrl || oAny.panDocumentUri;
        fileName = 'pan-card';
      } else if (lower.includes('back') && (onboarding?.aadhaarBackImageUrl || oAny?.aadhaarBackImage || oAny?.aadhaarBackUri)) {
        fileUrl = onboarding?.aadhaarBackImageUrl || oAny?.aadhaarBackImage || oAny?.aadhaarBackUri;
        fileName = 'aadhaar-back';
      } else if ((lower.includes('aadhaar') || lower.includes('aadhar') || lower.includes('front') || lower.includes('kyc')) &&
        (onboarding?.aadhaarFrontImageUrl || onboarding?.aadhaarDocumentUri)) {
        fileUrl = onboarding.aadhaarFrontImageUrl || onboarding.aadhaarDocumentUri;
        fileName = 'aadhaar-front';
      } else if ((lower.includes('selfie') || lower.includes('photo')) &&
        (onboarding?.kycSelfieUri || oAny?.selfieUrl || (seller as any)?.photoURL)) {
        fileUrl = onboarding?.kycSelfieUri || oAny?.selfieUrl || (seller as any)?.photoURL;
        fileName = 'selfie';
      }
    }

    // Unwind circular proxy URLs if present in database
    if (fileUrl && fileUrl.includes('/documents/') && fileUrl.includes('/file')) {
      const onboarding = await SellerOnboarding.findOne({ sellerId });
      const oAny = onboarding as any;
      const lower = docIdOrType.toLowerCase();
      if ((lower.includes('aadhaar') || lower.includes('front')) &&
        onboarding?.aadhaarDocumentUri && !onboarding.aadhaarDocumentUri.includes('/documents/')) {
        fileUrl = onboarding.aadhaarDocumentUri;
      } else if (lower.includes('back') && oAny?.aadhaarBackImage && !oAny.aadhaarBackImage.includes('/documents/')) {
        fileUrl = oAny.aadhaarBackImage;
      } else if (lower.includes('pan') && oAny?.panDocumentUri && !oAny.panDocumentUri.includes('/documents/')) {
        fileUrl = oAny.panDocumentUri;
      } else if (lower.includes('selfie') && onboarding?.kycSelfieUri && !onboarding.kycSelfieUri.includes('/documents/')) {
        fileUrl = onboarding.kycSelfieUri;
      }
    }

    if (!fileUrl) {
      return res.status(404).json({ success: false, error: 'Document not found' });
    }

    // 3A. Serve Base64 Data URI directly
    if (fileUrl.startsWith('data:')) {
      const match = fileUrl.match(/^data:([^;]+);base64,(.+)$/);
      if (match) {
        const contentType = match[1];
        const buffer = Buffer.from(match[2], 'base64');
        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Length', buffer.length);
        return res.send(buffer);
      }
    }

    // 3B. Serve MinIO object (stream directly through proxy, avoiding client CORS/network issues)
    const minioParsed = parseMinioObjectUrl(fileUrl);
    if (minioParsed && env.STORAGE_PROVIDER === 'minio') {
      try {
        const client = await getMinioClient();
        const stat = await client.statObject(minioParsed.bucket, minioParsed.objectName);
        if (stat.metaData?.['content-type']) {
          res.setHeader('Content-Type', stat.metaData['content-type']);
        } else if (minioParsed.objectName.endsWith('.jpg') || minioParsed.objectName.endsWith('.jpeg')) {
          res.setHeader('Content-Type', 'image/jpeg');
        } else if (minioParsed.objectName.endsWith('.png')) {
          res.setHeader('Content-Type', 'image/png');
        } else if (minioParsed.objectName.endsWith('.pdf')) {
          res.setHeader('Content-Type', 'application/pdf');
        }
        if (stat.size) {
          res.setHeader('Content-Length', stat.size);
        }
        const dataStream = await client.getObject(minioParsed.bucket, minioParsed.objectName);
        return dataStream.pipe(res);
      } catch (err: any) {
        logger.error('Failed to stream MinIO object, falling back to presigned URL redirect', {
          bucket: minioParsed.bucket,
          objectName: minioParsed.objectName,
          error: err?.message,
        });
        try {
          const presignedUrl = await getPresignedReadUrl(minioParsed.bucket, minioParsed.objectName, 86400);
          return res.redirect(302, presignedUrl);
        } catch {
          return res.status(404).json({ success: false, error: 'Document file not found in storage' });
        }
      }
    }

    // 3C. External web URL: redirect directly to allow external CDN / Unsplash / S3 URLs
    if (/^https?:\/\//i.test(fileUrl)) {
      return res.redirect(302, fileUrl);
    }

    // 3D. Local storage path resolution & traversal guard
    const parsedPath = parseStoredAssetPath(fileUrl);
    if (!parsedPath || !parsedPath.relPath) {
      return res.status(404).json({ success: false, error: 'Document file path cannot be resolved' });
    }
    const resolvedPath = path.resolve(LOCAL_UPLOAD_DIR, parsedPath.relPath);
    const resolvedUploadDir = path.resolve(LOCAL_UPLOAD_DIR);

    if (!resolvedPath.startsWith(resolvedUploadDir)) {
      logger.error('Path traversal attempt detected in document serving endpoint', {
        sellerId,
        docIdOrType,
        fileUrl,
        resolvedPath,
      });
      return res.status(400).json({ success: false, error: 'Invalid document file path' });
    }

    if (!fs.existsSync(resolvedPath)) {
      return res.status(404).json({ success: false, error: 'Document file not found on disk' });
    }

    const ext = path.extname(resolvedPath).toLowerCase();
    if (ext === '.pdf') {
      res.setHeader('Content-Type', 'application/pdf');
    } else if (ext === '.jpg' || ext === '.jpeg') {
      res.setHeader('Content-Type', 'image/jpeg');
    } else if (ext === '.png') {
      res.setHeader('Content-Type', 'image/png');
    } else if (ext === '.webp') {
      res.setHeader('Content-Type', 'image/webp');
    } else if (mimeType && mimeType !== 'application/octet-stream') {
      res.setHeader('Content-Type', mimeType);
    }

    return res.sendFile(resolvedPath);
  } catch (e) {
    next(e);
  }
});

router.get('/:id([0-9a-fA-F]{24})', ...requireAdmin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try { return success(res, await SellerService.getSeller(req.params.id, req.user)); } catch (e) { next(e); }
});

router.patch('/:id([0-9a-fA-F]{24})/status', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await SellerAssignmentService.assertSellerAccess(req.params.id, req.user);
    return success(res, await SellerService.updateSellerStatus(req.params.id, req.body.status));
  } catch (e) { next(e); }
});

router.delete('/:id([0-9a-fA-F]{24})', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await SellerAssignmentService.assertSellerAccess(req.params.id, req.user);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    return success(res, await SellerService.deleteSeller(req.params.id, reason, req.user?.sub));
  } catch (e) { next(e); }
});

router.post('/:id([0-9a-fA-F]{24})/approve', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await SellerAssignmentService.assertSellerAccess(req.params.id, req.user);
    return success(res, await SellerService.reviewOnboarding(req.params.id, 'APPROVE', req.body.comment, req.user!.sub, req.body.shopType));
  } catch (e) { next(e); }
});

router.post('/:id([0-9a-fA-F]{24})/reject', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await SellerAssignmentService.assertSellerAccess(req.params.id, req.user);
    return success(res, await SellerService.reviewOnboarding(req.params.id, 'REJECT', req.body.comment, req.user!.sub, req.body.shopType));
  } catch (e) { next(e); }
});

router.post('/:id([0-9a-fA-F]{24})/request-changes', ...admin, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await SellerAssignmentService.assertSellerAccess(req.params.id, req.user);
    return success(res, await SellerService.reviewOnboarding(req.params.id, 'CHANGES_REQUESTED', req.body.comment, req.user!.sub, req.body.shopType));
  } catch (e) { next(e); }
});

// Seller-facing: platform JWT from user-service
router.post('/register', authenticateSeller, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
    // Trusted phone for UID-rotation recovery — never req.body.
    const verifiedPhone = token ? (await fetchVerifiedProfile(token))?.phone : undefined;

    const seller = await SellerService.registerSeller({
      userId: req.user!.sub,
      fullName: req.body.fullName || req.user!.name || 'Seller',
      mobileNumber: req.body.mobileNumber,
      email: req.body.email || req.user!.email,
      verifiedPhone,
    });
    return success(res, seller, 201);
  } catch (e) { next(e); }
});

router.get('/onboarding/me', ...requireSeller, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const data = await SellerService.getSeller(req.user!.sellerId!);
    const staffRole = req.user?.sellerRole || 'OWNER';
    const isOwner = staffRole === 'OWNER';
    const staffName = req.user?.staffName;
    const permissions = req.user?.permissions || (isOwner ? ['*'] : ['ORDERS_MANAGE', 'INVENTORY_MANAGE', 'STORE_TIMINGS']);
    return success(res, {
      ...data,
      staffRole,
      isOwner,
      staffName,
      permissions,
    });
  } catch (e) { next(e); }
});

router.put('/onboarding/me', ...requireOwner, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const onboarding = await SellerService.saveOnboarding(req.user!.sellerId!, req.body, req.body.submit);
    return success(res, onboarding);
  } catch (e) { next(e); }
});

router.post('/onboarding/verify-pan', ...requireSeller, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { pan } = req.body as { pan?: string };

    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('📱 [SELLER APP → SELLER BACKEND] Received PAN Verification Request');
    console.log(`📍 Seller ID: ${req.user?.sellerId || 'N/A'}`);
    console.log(`📍 PAN Number: ${pan ? (pan.trim().substring(0, 2) + 'XXX' + pan.trim().slice(-4)) : 'N/A'}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

    if (!pan?.trim()) {
      return res.status(400).json({ success: false, error: 'PAN number is required' });
    }
    const token = req.headers.authorization || '';
    const result = await SellerService.verifySellerPAN(req.user!.sellerId!, pan.trim(), token);

    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('✅ [SELLER BACKEND → SELLER APP] PAN Verification Response Sent');
    console.log(`📍 Status: ${result.panVerificationStatus}`);
    console.log(`📍 Name: ${result.panVerifiedName || 'N/A'}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

    return success(res, result);
  } catch (e) { next(e); }
});

router.post('/onboarding/verify-gstin', ...requireSeller, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { gstin, businessName } = req.body as { gstin?: string; businessName?: string };

    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('📱 [SELLER APP → SELLER BACKEND] Received GSTIN Verification Request');
    console.log(`📍 Seller ID: ${req.user?.sellerId || 'N/A'}`);
    console.log(`📍 GSTIN: ${gstin ? (gstin.trim().substring(0, 2) + 'XXXXXXXXX' + gstin.trim().slice(-4)) : 'N/A'}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

    if (!gstin?.trim()) {
      return res.status(400).json({ success: false, error: 'GSTIN number is required' });
    }
    const token = req.headers.authorization || '';
    const result = await SellerService.verifySellerGSTIN(req.user!.sellerId!, gstin.trim(), token, businessName?.trim());

    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('✅ [SELLER BACKEND → SELLER APP] GSTIN Verification Response Sent');
    console.log(`📍 Status: ${result.gstinVerificationStatus}`);
    console.log(`📍 Legal Name: ${result.gstinVerifiedLegalName || 'N/A'}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

    return success(res, result);
  } catch (e) { next(e); }
});

router.post('/onboarding/verify-aadhaar', ...requireSeller, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const {
      aadhaarNumber,
      aadhaarFrontImage,
      aadhaarFrontUri,
      frontImage,
      aadhaarBackImage,
      aadhaarBackUri,
      backImage,
      aadhaarFrontCrop,
      aadhaarBackCrop,
      frontCrop,
      backCrop,
    } = req.body as {
      aadhaarNumber?: string;
      aadhaarFrontImage?: string;
      aadhaarFrontUri?: string;
      frontImage?: string;
      aadhaarBackImage?: string;
      aadhaarBackUri?: string;
      backImage?: string;
      aadhaarFrontCrop?: Record<string, unknown>;
      aadhaarBackCrop?: Record<string, unknown>;
      frontCrop?: Record<string, unknown>;
      backCrop?: Record<string, unknown>;
    };

    const targetFront = (aadhaarFrontImage || aadhaarFrontUri || frontImage || '').trim();
    const targetBack = (aadhaarBackImage || aadhaarBackUri || backImage || '').trim();
    const targetFrontCrop = aadhaarFrontCrop || frontCrop;
    const targetBackCrop = aadhaarBackCrop || backCrop;

    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('📱 [SELLER APP → SELLER BACKEND] Received Aadhaar Verification Request');
    console.log(`📍 Seller ID: ${req.user?.sellerId || 'N/A'}`);
    console.log(`📍 Aadhaar: ${aadhaarNumber ? ('XXXX-XXXX-' + aadhaarNumber.replace(/[\s-]/g, '').slice(-4)) : 'N/A'}`);
    console.log(`📍 Front Image: ${targetFront ? 'Uploaded' : 'Missing'}`);
    console.log(`📍 Back Image: ${targetBack ? 'Uploaded' : 'Missing'}`);
    console.log(`📍 Crop Data: ${targetFrontCrop ? 'Provided' : 'Default'}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

    if (!targetFront) {
      return res.status(400).json({ success: false, error: 'Aadhaar front-side image is required' });
    }
    if (!targetBack) {
      return res.status(400).json({ success: false, error: 'Aadhaar back-side image is required' });
    }

    const token = req.headers.authorization || '';
    const result = await SellerService.verifySellerAadhaar(
      req.user!.sellerId!,
      aadhaarNumber?.trim() || undefined,
      token,
      targetFront,
      targetBack,
      targetFrontCrop,
      targetBackCrop,
    );

    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('✅ [SELLER BACKEND → SELLER APP] Aadhaar Verification Response Sent');
    console.log(`📍 Status: ${result.aadhaarVerificationStatus}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

    return success(res, result);
  } catch (e) { next(e); }
});

router.post('/onboarding/verify-aadhaar-otp', ...requireSeller, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { refId, otp, aadhaarNumber } = req.body as { refId?: string; otp?: string; aadhaarNumber?: string };
    if (!otp?.trim()) {
      return res.status(400).json({ success: false, error: 'OTP is required' });
    }

    const token = req.headers.authorization || '';
    const result = await SellerService.verifySellerAadhaarOTP(
      req.user!.sellerId!,
      token,
      refId ? refId.trim() : '',
      otp.trim(),
      aadhaarNumber?.trim()
    );

    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('✅ [SELLER BACKEND → SELLER APP] Aadhaar OTP Verification Response Sent');
    console.log(`📍 Status: ${result.aadhaarVerificationStatus}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

    return success(res, result);
  } catch (e) { next(e); }
});

router.post('/onboarding/resend-aadhaar-otp', ...requireSeller, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const token = req.headers.authorization || '';
    const result = await SellerService.resendSellerAadhaarOTP(
      req.user!.sellerId!,
      token
    );

    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('✅ [SELLER BACKEND → SELLER APP] Aadhaar OTP Resend Response Sent');
    console.log(`📍 RefId: ${result.refId}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

    return success(res, result);
  } catch (e) { next(e); }
});

router.post('/onboarding/verify-bank', ...requireSeller, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { accountNumber, ifscCode, ifsc, accountHolderName } = req.body as {
      accountNumber?: string;
      ifscCode?: string;
      ifsc?: string;
      accountHolderName?: string;
    };

    const targetAccount = (accountNumber || '').trim();
    const targetIfsc = (ifscCode || ifsc || '').trim().toUpperCase();

    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('📱 [SELLER APP → SELLER BACKEND] Received Bank Verification Request');
    console.log(`📍 Seller ID: ${req.user?.sellerId || 'N/A'}`);
    console.log(`📍 Account: ${targetAccount ? ('XXXX' + targetAccount.slice(-4)) : 'N/A'}`);
    console.log(`📍 IFSC: ${targetIfsc || 'N/A'}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

    if (!targetAccount) {
      return res.status(400).json({ success: false, error: 'Bank account number is required' });
    }
    if (!targetIfsc) {
      return res.status(400).json({ success: false, error: 'IFSC code is required' });
    }

    const token = req.headers.authorization || '';
    const result = await SellerService.verifySellerBankAccount(
      req.user!.sellerId!,
      targetAccount,
      targetIfsc,
      accountHolderName?.trim(),
      token
    );

    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('✅ [SELLER BACKEND → SELLER APP] Bank Verification Response Sent');
    console.log(`📍 Status: ${result.verificationStatus}`);
    console.log(`📍 Holder: ${result.accountHolderName}`);
    console.log(`📍 Bank: ${result.bankName}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

    return success(res, result);
  } catch (e) { next(e); }
});

router.post('/documents/register', ...requireSeller, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { documentType, documentNumber } = req.body as { documentType?: string; documentNumber?: string };
    if (!documentType) {
      return res.status(400).json({ success: false, error: 'documentType is required' });
    }
    if (!DOCUMENT_TYPES.includes(documentType as (typeof DOCUMENT_TYPES)[number])) {
      return res.status(400).json({ success: false, error: `Unsupported document type: ${documentType}` });
    }
    if (!documentNumber?.trim()) {
      return res.status(400).json({ success: false, error: 'documentNumber is required' });
    }

    const onboarding = await SellerOnboarding.findOne({ sellerId: req.user!.sellerId });
    if (!onboarding) {
      return res.status(400).json({ success: false, error: 'Save onboarding details before registering documents' });
    }
    if (onboarding.status === 'PENDING_APPROVAL' || onboarding.status === 'APPROVED') {
      return res.status(403).json({ success: false, error: 'Cannot modify documents while application is under review or approved' });
    }

    const existing = await SellerDocument.findOne({
      sellerId: req.user!.sellerId,
      documentType,
    });
    if (existing) {
      existing.documentNumber = documentNumber.trim();
      existing.fileName = `${documentType}-number`;
      await existing.save();
      return success(res, existing);
    }

    const doc = await SellerDocument.create({
      sellerId: req.user!.sellerId,
      onboardingId: onboarding._id,
      documentType,
      documentNumber: documentNumber.trim(),
      fileName: `${documentType}-number`,
      mimeType: 'text/plain',
      fileSize: 0,
    });
    return success(res, doc, 201);
  } catch (e) { next(e); }
});

router.post('/documents/upload', ...requireSeller, uploadDocument.single('document'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, error: 'No document provided' });
    const documentType = req.body.documentType;
    if (!DOCUMENT_TYPES.includes(documentType as (typeof DOCUMENT_TYPES)[number])) {
      return res.status(400).json({ success: false, error: `Unsupported document type: ${documentType}` });
    }
    const onboarding = await SellerOnboarding.findOne({ sellerId: req.user!.sellerId });
    if (!onboarding) {
      return res.status(400).json({ success: false, error: 'Save onboarding details before uploading documents' });
    }
    if (onboarding.status === 'PENDING_APPROVAL') {
      return res.status(403).json({ success: false, error: 'Cannot modify documents while application is under review' });
    }

    const isBankDoc = ['BANK_PASSBOOK', 'PASSBOOK', 'BANK_DOCUMENT', 'CANCELLED_CHEQUE', 'CHEQUE'].includes(String(documentType).toUpperCase());
    const uploadSubdir = documentType === 'SHOP_IMAGE' ? 'shop-images' : isBankDoc ? 'bank-documents' : 'seller-documents';
    const result = await uploadFile(req.file, uploadSubdir);
    if (documentType === 'SHOP_IMAGE') {
      onboarding.shopImageUrl = result.url;
      await onboarding.save();
    } else if (documentType === 'SELFIE') {
      onboarding.kycSelfieUri = result.url;
      await onboarding.save();
    } else if (documentType === 'PHARMACIST_DETAILS') {
      if (!onboarding.pharmacistDetails) {
        onboarding.pharmacistDetails = {};
      }
      if (req.body.name) onboarding.pharmacistDetails.name = String(req.body.name).trim();
      if (req.body.documentNumber) onboarding.pharmacistDetails.registrationNumber = String(req.body.documentNumber).trim();
      onboarding.pharmacistDetails.certificateUri = result.url;
      onboarding.markModified('pharmacistDetails');
      await onboarding.save();
    } else if (isBankDoc) {
      if (!onboarding.bankAccount) {
        onboarding.bankAccount = {};
      }
      onboarding.bankAccount.passbookImageUrl = result.url;
      onboarding.bankAccount.passbookUri = result.url;
      onboarding.markModified('bankAccount');
      await onboarding.save();
    }
    const existing = await SellerDocument.findOne({
      sellerId: req.user!.sellerId,
      documentType,
    });
    if (existing) {
      existing.onboardingId = onboarding._id;
      existing.documentNumber = req.body.documentNumber;
      existing.fileUrl = result.url;
      existing.fileName = result.fileName;
      existing.mimeType = result.mimeType;
      existing.fileSize = result.fileSize;
      await existing.save();

      const existingObj = existing.toObject ? existing.toObject() : { ...existing };
      if (documentType === 'SHOP_IMAGE') {
        existingObj.fileUrl = resolvePublicAssetUrl(result.url);
        (existingObj as any).downloadUrl = existingObj.fileUrl;
      } else {
        const secureUrl = await resolveSecureDocumentUrl(
          req.user!.sellerId!,
          String(existing._id),
          result.url,
        );
        existingObj.fileUrl = secureUrl;
        (existingObj as any).downloadUrl = secureUrl;
      }
      return success(res, existingObj);
    }

    const doc = await SellerDocument.create({
      sellerId: req.user!.sellerId,
      onboardingId: onboarding._id,
      documentType,
      documentNumber: req.body.documentNumber,
      fileUrl: result.url,
      fileName: result.fileName,
      mimeType: result.mimeType,
      fileSize: result.fileSize,
    });

    const docObj = doc.toObject ? doc.toObject() : { ...doc };
    if (documentType === 'SHOP_IMAGE') {
      docObj.fileUrl = resolvePublicAssetUrl(result.url);
      (docObj as any).downloadUrl = docObj.fileUrl;
    } else {
      const secureUrl = await resolveSecureDocumentUrl(
        req.user!.sellerId!,
        String(doc._id),
        result.url,
      );
      docObj.fileUrl = secureUrl;
      (docObj as any).downloadUrl = secureUrl;
    }
    return success(res, docObj, 201);
  } catch (e) { next(e); }
});

export default router;
