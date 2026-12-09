import { Router } from 'express';
import { DeliveryPartnerIssueAdminController } from '../controllers/DeliveryPartnerIssueAdminController';
import { requireSellerAdmin } from '../middleware/auth';

const router = Router();

router.use(...requireSellerAdmin);
router.get('/dashboard', DeliveryPartnerIssueAdminController.dashboard);
router.get('/', DeliveryPartnerIssueAdminController.list);
router.get('/:ticketId/evidence/:evidenceIndex', DeliveryPartnerIssueAdminController.evidence);
router.get('/:ticketId', DeliveryPartnerIssueAdminController.details);

export default router;
