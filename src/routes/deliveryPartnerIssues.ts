import { Router } from 'express';
import { DeliveryPartnerIssueController } from '../controllers/DeliveryPartnerIssueController';
import { uploadDeliveryPartnerIssueEvidence } from '../middleware/deliveryPartnerIssueEvidenceUpload';
import { requirePermission } from '../middleware/auth';

const router = Router();

router.get(
  '/delivery-partner-issues',
  ...requirePermission('orders:view'),
  DeliveryPartnerIssueController.list,
);
router.get(
  '/delivery-partner-issues/:ticketId',
  ...requirePermission('orders:view'),
  DeliveryPartnerIssueController.get,
);
router.post(
  '/delivery-partner-issues',
  ...requirePermission('orders:view'),
  uploadDeliveryPartnerIssueEvidence,
  DeliveryPartnerIssueController.create,
);

export default router;
