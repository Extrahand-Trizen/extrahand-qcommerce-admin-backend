import { Router } from 'express';
import { DeliveryPartnerIssueCategoryController } from '../controllers/DeliveryPartnerIssueCategoryController';
import { requireAdminOrSeller } from '../middleware/auth';

const router = Router();

router.get('/issue-categories', ...requireAdminOrSeller, DeliveryPartnerIssueCategoryController.list);
router.get(
  '/issue-categories/:categoryId/subcategories',
  ...requireAdminOrSeller,
  DeliveryPartnerIssueCategoryController.getSubcategories,
);
router.get('/issue-categories/:categoryId', ...requireAdminOrSeller, DeliveryPartnerIssueCategoryController.getById);

export default router;
