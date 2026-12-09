import { NextFunction, Request, Response } from 'express';
import { AppError, success } from '../utils/response';
import {
  getActiveDeliveryPartnerIssueCategory,
  listActiveDeliveryPartnerIssueCategories,
  listActiveDeliveryPartnerIssueSubcategories,
  validateDeliveryPartnerCategoryId,
} from '../services/DeliveryPartnerIssueTaxonomyService';

function readIncludeSubcategories(value: unknown): boolean {
  if (value === undefined) return true;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new AppError('includeSubcategories must be true or false', 400);
}

export class DeliveryPartnerIssueCategoryController {
  static async list(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const includeSubcategories = readIncludeSubcategories(req.query.includeSubcategories);
      success(res, await listActiveDeliveryPartnerIssueCategories(includeSubcategories));
    } catch (err) {
      next(err);
    }
  }

  static async getById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      validateDeliveryPartnerCategoryId(req.params.categoryId);
      const category = await getActiveDeliveryPartnerIssueCategory(req.params.categoryId);
      if (!category) throw new AppError('Issue category not found', 404);
      success(res, category);
    } catch (err) {
      next(err);
    }
  }

  static async getSubcategories(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      validateDeliveryPartnerCategoryId(req.params.categoryId);
      const subcategories = await listActiveDeliveryPartnerIssueSubcategories(req.params.categoryId);
      if (subcategories === null) throw new AppError('Issue category not found', 404);
      success(res, subcategories);
    } catch (err) {
      next(err);
    }
  }
}
