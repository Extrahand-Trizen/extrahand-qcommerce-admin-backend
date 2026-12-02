import { Request, Response } from 'express';
import mongoose from 'mongoose';
import CustomerOrder from '../models/CustomerOrder';
import { calculateSellerOrderEarnings } from '../config/sellerSettlement';
import { OrderPickupService } from '../services/OrderPickupService';
import { emitOrderUpdated } from '../socket/orderSocket';

function orderQuery(id: string) {
  return {
    $or: [
      ...(id.match(/^[0-9a-fA-F]{24}$/) ? [{ _id: id }] : []),
      { orderNumber: id },
      { orderNumber: id.startsWith('#') ? id : `#${id}` },
    ],
  };
}

function dashboardStatus(order: any): 'open' | 'assigned' | 'completed' | 'cancelled' {
  const status = String(order.status || '').toUpperCase();
  const fulfillment = String(order.fulfillmentStatus || '').toUpperCase();
  if (['CANCELLED', 'FAILED'].includes(status) || ['REJECTED', 'CANCELLED'].includes(fulfillment)) {
    return 'cancelled';
  }
  if (status === 'DELIVERED' || fulfillment === 'HANDED_OVER') return 'completed';
  if (order.assignedTo?.name || order.assigneeName || order.assignedHelperName) return 'assigned';
  return 'open';
}

function toDashboardOrder(order: any) {
  const amount = typeof order.amount === 'number' ? order.amount : (order.amountPaise || 0) / 100;
  const itemTotal = order.itemTotalPaise != null
    ? order.itemTotalPaise / 100
    : (Array.isArray(order.items) && order.items.length > 0
      ? order.items.reduce((sum: number, it: any) => sum + (it.lineTotalPaise || (it.unitPricePaise || 0) * (it.quantity || 1) || 0), 0) / 100
      : amount);
  const deliveryFee = order.deliveryFeePaise != null ? order.deliveryFeePaise / 100 : 0;
  const handlingFee = order.handlingFeePaise != null ? order.handlingFeePaise / 100 : 0;
  const partnerTip = order.partnerTipPaise != null ? order.partnerTipPaise / 100 : 0;
  const discountAmount = order.couponDiscountPaise != null
    ? order.couponDiscountPaise / 100
    : (order.discountPaise != null ? order.discountPaise / 100 : 0);
  const totalCustomerPaid = amount;

  let storePayout = 0;
  let platformCommission = 0;
  try {
    const earnings = calculateSellerOrderEarnings(order);
    storePayout = (earnings.netEarningsPaise || 0) / 100;
    platformCommission = (earnings.commissionPaise || 0) / 100;
  } catch {
    platformCommission = Math.round(itemTotal * 0.05 * 100) / 100;
    storePayout = Math.max(0, itemTotal - platformCommission);
  }

  const basePartnerPayout = order.deliveryFeePaise != null && order.deliveryFeePaise > 0
    ? order.deliveryFeePaise / 100
    : (typeof order.deliveryFee === 'number' && order.deliveryFee > 0
      ? order.deliveryFee
      : (typeof order.budget?.amount === 'number' && order.budget.amount > 0 && order.budget.amount < amount
        ? order.budget.amount
        : 29));
  const partnerPayout = basePartnerPayout + partnerTip;

  return {
    ...order,
    id: String(order._id),
    amount,
    amountPaise: order.amountPaise || Math.round(amount * 100),
    totalCustomerPaid,
    itemTotal,
    deliveryFee,
    handlingFee,
    partnerTip,
    partnerDeliveryFee: basePartnerPayout,
    discountAmount,
    couponDiscount: discountAmount,
    storePayout,
    platformCommission,
    partnerPayout,
    customerRating: order.customerReview?.deliveryPartnerRating,
    deliveryPartnerRating: order.customerReview?.deliveryPartnerRating,
    itemRatings: order.customerReview?.itemRatings || [],
    customerReview: order.customerReview ? {
      deliveryPartnerRating: order.customerReview.deliveryPartnerRating,
      deliveryPartnerUid: order.customerReview.deliveryPartnerUid,
      deliveryPartnerName: order.customerReview.deliveryPartnerName,
      itemRatings: Array.isArray(order.customerReview.itemRatings) ? order.customerReview.itemRatings.map((ir: any) => {
        const matchItem = (order.items || []).find((it: any) => it.productSlug && it.productSlug === ir.productSlug);
        return {
          productSlug: ir.productSlug || matchItem?.productSlug || '',
          name: ir.name || matchItem?.name || ir.productSlug || 'Product',
          rating: typeof ir.rating === 'number' ? ir.rating : 5,
          description: typeof ir.description === 'string' ? ir.description : '',
        };
      }) : [],
      submittedAt: order.customerReview.submittedAt,
    } : undefined,
    status: dashboardStatus(order),
    shopName: order.shopName || 'Shop',
    opsAdminName: order.opsAdmin?.name || 'Durgamshiva',
    assignedHelperName: order.assignedTo?.name || order.assignedHelperName || null,
    assignmentAttempts: Array.isArray(order.assignmentAttempts) ? order.assignmentAttempts : [],
    sellerSettlement: {
      status: (['CANCELLED', 'FAILED'].includes(String(order.status || '').toUpperCase()) || ['REJECTED', 'CANCELLED'].includes(String(order.fulfillmentStatus || '').toUpperCase()))
        ? 'REFUNDED'
        : (order.status === 'DELIVERED' || order.fulfillmentStatus === 'COMPLETED')
        ? ((order.deliveredAt || order.completedAt) && Date.now() - new Date(order.deliveredAt || order.completedAt).getTime() >= 48 * 60 * 60 * 1000 ? 'SETTLED' : 'PENDING_SETTLEMENT')
        : 'PENDING_ORDER_COMPLETION',
      storePayout,
      completedAt: order.deliveredAt || order.completedAt || null,
      settlementEligibleAt: (order.deliveredAt || order.completedAt) ? new Date(new Date(order.deliveredAt || order.completedAt).getTime() + 48 * 60 * 60 * 1000) : null,
      holdingWindowHours: 48,
    },
  };
}

export class InternalAdminOrderController {
  static async listOrders(req: Request, res: Response): Promise<void> {
    const search = String(req.query.search || '').trim();
    const status = String(req.query.status || 'all').trim();
    const shop = String(req.query.shop || 'all').trim();
    const category = String(req.query.category || 'all').trim();
    const subcategory = String(req.query.subcategory || 'all').trim();
    const assignedTo = String(req.query.assignedTo || 'all').trim();
    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10));
    const limit = Math.max(1, Math.min(100, parseInt(String(req.query.limit || '20'), 10)));
    const andConditions: Array<Record<string, any>> = [];

    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      andConditions.push({
        $or: [
          { orderNumber: { $regex: `^${escaped}`, $options: 'i' } },
          { shopName: { $regex: `^${escaped}|\\b${escaped}`, $options: 'i' } },
          { 'address.name': { $regex: `^${escaped}|\\b${escaped}`, $options: 'i' } },
          { 'address.phone': { $regex: `^${escaped}`, $options: 'i' } },
          { 'address.line1': { $regex: `^${escaped}|\\b${escaped}`, $options: 'i' } },
          { 'assignedTo.name': { $regex: `^${escaped}|\\b${escaped}`, $options: 'i' } },
          { 'opsAdmin.name': { $regex: `^${escaped}|\\b${escaped}`, $options: 'i' } },
        ],
      });
    }
    if (shop !== 'all') andConditions.push({ shopName: { $regex: `^${shop}$`, $options: 'i' } });
    if (category !== 'all') andConditions.push({ shopCategory: { $regex: `^${category}$`, $options: 'i' } });
    if (subcategory !== 'all') andConditions.push({ shopSubcategory: { $regex: `^${subcategory}$`, $options: 'i' } });
    if (assignedTo === 'unassigned') {
      andConditions.push({ 'assignedTo.name': { $in: [null, ''] } });
    } else if (assignedTo !== 'all') {
      const escapedAssigned = assignedTo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      andConditions.push({ 'assignedTo.name': { $regex: `^${escapedAssigned}|\\b${escapedAssigned}`, $options: 'i' } });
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
          { fulfillmentStatus: 'HANDED_OVER' },
        ],
      });
    } else if (status === 'assigned') {
      andConditions.push({ 'assignedTo.name': { $exists: true, $nin: [null, ''] } });
    } else if (status === 'open') {
      andConditions.push({ status: { $in: ['PENDING_PAYMENT', 'PAID', 'CONFIRMED'] } });
    }

    const filter: Record<string, any> = andConditions.length > 0 ? { $and: andConditions } : {};

    const sortDirection = String(req.query.deadlineSortOrder || 'desc') === 'asc' ? 1 : -1;
    const rawOrders = await CustomerOrder.find(filter)
      .sort({ deadline: sortDirection, createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    const total = (page === 1 && rawOrders.length < limit)
      ? rawOrders.length
      : await CustomerOrder.countDocuments(filter);

    res.json({
      success: true,
      data: rawOrders.map(toDashboardOrder),
      pagination: { page, limit, total, pages: Math.ceil(total / limit) || 1 },
    });
  }

  static async getOrder(req: Request, res: Response): Promise<void> {
    const order = await CustomerOrder.findOne(orderQuery(req.params.id)).lean();
    if (!order) {
      res.status(404).json({ success: false, error: 'Order not found' });
      return;
    }
    res.json({ success: true, data: toDashboardOrder(order) });
  }

  static async assignHelper(req: Request, res: Response): Promise<void> {
    const { helperUid, helperProfileId, helperName, helperPhone } = req.body;
    if (!helperUid && !helperProfileId && !helperName) {
      res.status(400).json({ success: false, error: 'Helper details are required' });
      return;
    }
    const order = await CustomerOrder.findOne(orderQuery(req.params.id));
    if (!order) {
      res.status(404).json({ success: false, error: 'Order not found' });
      return;
    }
    const now = new Date();
    const partnerUid = helperUid || helperProfileId || order.assignedTo?.userId;
    const partnerProfileId = helperProfileId || order.assignedTo?.profileId;
    const partnerObjectId =
      typeof partnerProfileId === 'string' && mongoose.Types.ObjectId.isValid(partnerProfileId)
        ? new mongoose.Types.ObjectId(partnerProfileId)
        : undefined;

    order.assignedTo = {
      userId: helperUid || order.assignedTo?.userId,
      profileId: helperProfileId || order.assignedTo?.profileId,
      name: helperName || order.assignedTo?.name,
      phone: helperPhone || order.assignedTo?.phone,
      role: 'partner',
      assignedAt: now,
    };
    order.assignedHelperName = helperName || order.assignedHelperName || null;
    order.assigneeName = helperName || order.assigneeName || null;
    order.assignedToName = helperName || order.assignedToName || null;
    order.partnerName = helperName || order.partnerName || null;
    order.partnerPhone = helperPhone || order.partnerPhone || null;
    order.partnerUid = partnerUid || null;
    order.assigneeUid = partnerUid || null;
    order.partnerId = partnerObjectId || null;
    order.assigneeId = partnerObjectId || null;
    order.partnerAcceptedAt = now;
    order.confirmed = true;
    order.confirmedAt = now;
    order.assignedAt = now;
    order.assignmentStatus = 'assigned';
    if (!['DELIVERED', 'CANCELLED'].includes(String(order.status))) order.status = 'assigned';
    if (!Array.isArray(order.assignmentAttempts)) order.assignmentAttempts = [];
    order.assignmentAttempts.push({
      attempt: order.assignmentAttempts.length + 1,
      partnerId: partnerObjectId || null,
      partnerUid: partnerUid || null,
      partnerName: helperName || null,
      partnerPhone: helperPhone || null,
      assignedAt: now,
      status: 'assigned',
    });
    await order.save();
    emitOrderUpdated(order);
    res.json({ success: true, data: toDashboardOrder(order.toObject()), message: 'Helper assigned successfully' });
  }

  static async updateOrderStatus(req: Request, res: Response): Promise<void> {
    const requestedStatus = String(req.body?.status || '').toLowerCase();
    if (!requestedStatus) {
      res.status(400).json({ success: false, error: 'Status is required' });
      return;
    }
    const order = await CustomerOrder.findOne(orderQuery(req.params.id));
    if (!order) {
      res.status(404).json({ success: false, error: 'Order not found' });
      return;
    }
    const now = new Date();
    if (requestedStatus === 'completed') {
      order.status = 'DELIVERED';
      order.fulfillmentStatus = 'HANDED_OVER';
      order.completedAt = order.completedAt || now;
    } else if (requestedStatus === 'cancelled') {
      order.status = 'CANCELLED';
      order.fulfillmentStatus = 'CANCELLED';
      order.cancelledAt = order.cancelledAt || now;
      await OrderPickupService.revokeForOrder(order._id, 'ORDER_CANCELLED').catch(() => undefined);
    } else if (requestedStatus === 'assigned') {
      order.status = 'CONFIRMED';
    } else {
      order.status = 'CONFIRMED';
    }
    await order.save();
    emitOrderUpdated(order);
    res.json({ success: true, data: toDashboardOrder(order.toObject()), message: 'Order status updated successfully' });
  }
}