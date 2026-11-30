import { Request, Response } from 'express';
import logger from '../config/logger';
import CustomerOrder from '../models/CustomerOrder';
import { notifyCustomerRefundStatus } from '../services/QcOrderNotificationService';

type RefundWebhookStatus = 'ISSUED' | 'FAILED';

export class InternalRefundController {
  static async updateRazorpayStatus(req: Request, res: Response): Promise<void> {
    const orderNumber = String(req.body?.orderNumber || '').trim();
    const razorpayRefundId = String(req.body?.razorpayRefundId || '').trim();
    const providerStatus = String(req.body?.providerStatus || '').trim().toLowerCase();
    const reason = String(req.body?.reason || '').trim().toLowerCase();

    if (!orderNumber || !razorpayRefundId || !providerStatus) {
      res.status(400).json({ success: false, error: 'orderNumber, razorpayRefundId, and providerStatus are required' });
      return;
    }

    let targetStatus: RefundWebhookStatus | undefined;
    if (['processed', 'completed', 'success', 'refunded'].includes(providerStatus)) {
      targetStatus = 'ISSUED';
    } else if (['failed', 'rejected'].includes(providerStatus)) {
      targetStatus = 'FAILED';
    }

    try {
      const order = await CustomerOrder.findOne({ orderNumber });
      if (!order) {
        res.status(404).json({ success: false, error: 'ExtraMart order not found' });
        return;
      }

      let refund = [...order.refunds].reverse().find(
        (entry) => entry.razorpayRefundId === razorpayRefundId,
      );
      if (!refund) {
        const pending = order.refunds.filter((entry) => (
          entry.status === 'PENDING' &&
          (!reason || entry.reason.toLowerCase() === reason)
        ));
        if (pending.length !== 1) {
          res.status(404).json({ success: false, error: 'Matching ExtraMart refund not found' });
          return;
        }
        refund = pending[0];
      }

      refund.razorpayRefundId = razorpayRefundId;
      const transitioned = Boolean(targetStatus && refund.status === 'PENDING');
      if (transitioned && targetStatus) {
        refund.status = targetStatus;
      }
      await order.save();

      if (transitioned && targetStatus) {
        const notificationStatus = targetStatus === 'ISSUED' ? 'processed' : 'failed';
        await notifyCustomerRefundStatus({
          customerUserId: order.userId,
          orderId: String(order._id),
          orderNumber: order.orderNumber,
          refundId: razorpayRefundId,
          amountPaise: refund.amountPaise,
          status: notificationStatus,
        });
        logger.info('ExtraMart refund status updated from Razorpay webhook', {
          orderNumber,
          razorpayRefundId,
          status: targetStatus,
        });
      }

      res.json({
        success: true,
        status: refund.status,
        transitioned,
      });
    } catch (error) {
      logger.error('Failed to sync ExtraMart refund status from Razorpay webhook', {
        error,
        orderNumber,
        razorpayRefundId,
      });
      res.status(500).json({ success: false, error: 'Failed to update ExtraMart refund status' });
    }
  }
}
