import { AppError } from '../utils/response';
import logger from '../config/logger';
import DeliveryPartnerIssueCategory from '../models/DeliveryPartnerIssueCategory';
import DeliveryPartnerIssueSubcategory from '../models/DeliveryPartnerIssueSubcategory';
import {
  APPROVED_DELIVERY_PARTNER_CATEGORY_COUNT,
  APPROVED_DELIVERY_PARTNER_SUBCATEGORY_COUNT,
  DELIVERY_PARTNER_ISSUE_TAXONOMY,
} from '../data/deliveryPartnerIssueTaxonomy';

export interface DeliveryPartnerIssueSubcategoryResponse {
  subcategoryId: string;
  categoryId: string;
  subcategoryName: string;
  priority: string;
  evidenceRequirement: string;
  routingTeam: string;
}

export interface DeliveryPartnerIssueCategoryResponse {
  categoryId: string;
  categoryName: string;
  categoryGroup: string;
  subcategories?: DeliveryPartnerIssueSubcategoryResponse[];
}

function categoryIdFromName(name: string): string {
  return name
    .toUpperCase()
    .replace(/&/g, ' ')
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

export function validateDeliveryPartnerIssueTaxonomy(): void {
  const categoryIds = new Set<string>();
  const subcategoryIds = new Set<string>();
  let subcategoryCount = 0;

  if (DELIVERY_PARTNER_ISSUE_TAXONOMY.length !== APPROVED_DELIVERY_PARTNER_CATEGORY_COUNT) {
    throw new Error(
      `Expected ${APPROVED_DELIVERY_PARTNER_CATEGORY_COUNT} approved categories, found ${DELIVERY_PARTNER_ISSUE_TAXONOMY.length}`,
    );
  }

  DELIVERY_PARTNER_ISSUE_TAXONOMY.forEach((category, categoryIndex) => {
    const expectedId = categoryIdFromName(category.categoryName);
    if (category.categoryId !== expectedId) {
      throw new Error(
        `Unexpected category ID at position ${categoryIndex + 1}: expected ${expectedId}, found ${category.categoryId}`,
      );
    }
    if (!category.categoryName.trim() || !category.categoryGroup.trim()) {
      throw new Error(`Category ${category.categoryId} is missing its approved name or group`);
    }
    if (categoryIds.has(category.categoryId)) {
      throw new Error(`Duplicate category ID: ${category.categoryId}`);
    }
    categoryIds.add(category.categoryId);

    category.subcategories.forEach((subcategory) => {
      subcategoryCount += 1;
      if (subcategoryIds.has(subcategory.subcategoryId)) {
        throw new Error(`Duplicate subcategory ID: ${subcategory.subcategoryId}`);
      }
      if (!/^[A-Z]{3}\d{2}$/.test(subcategory.subcategoryId)) {
        throw new Error(`Invalid subcategory ID: ${subcategory.subcategoryId}`);
      }
      if (!categoryIds.has(subcategory.categoryId)) {
        throw new Error(`Unknown category reference ${subcategory.categoryId} for ${subcategory.subcategoryId}`);
      }
      if (!['P0', 'P1', 'P2', 'P3'].includes(subcategory.priority)) {
        throw new Error(`Invalid priority for ${subcategory.subcategoryId}: ${subcategory.priority}`);
      }
      if (!['Mandatory', 'Optional'].includes(subcategory.evidenceRequirement)) {
        throw new Error(
          `Invalid evidence requirement for ${subcategory.subcategoryId}: ${subcategory.evidenceRequirement}`,
        );
      }
      if (!subcategory.subcategoryName.trim() || !subcategory.routingTeam.trim()) {
        throw new Error(`Missing approved name or routing team for ${subcategory.subcategoryId}`);
      }
      subcategoryIds.add(subcategory.subcategoryId);
    });
  });

  if (subcategoryCount !== APPROVED_DELIVERY_PARTNER_SUBCATEGORY_COUNT) {
    throw new Error(
      `Expected ${APPROVED_DELIVERY_PARTNER_SUBCATEGORY_COUNT} approved subcategories, found ${subcategoryCount}`,
    );
  }
}

export function validateDeliveryPartnerCategoryId(categoryId: string): void {
  if (!/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/.test(categoryId)) {
    throw new AppError('Invalid category ID', 400);
  }
}

export async function listActiveDeliveryPartnerIssueCategories(
  includeSubcategories = true,
): Promise<DeliveryPartnerIssueCategoryResponse[]> {
  const categories = await DeliveryPartnerIssueCategory.find({ isActive: true })
    .select('categoryId categoryName categoryGroup displayOrder')
    .sort({ displayOrder: 1 })
    .lean();

  if (!includeSubcategories || categories.length === 0) {
    return categories.map(({ categoryId, categoryName, categoryGroup }) => ({
      categoryId,
      categoryName,
      categoryGroup,
    }));
  }

  const categoryIds = categories.map((category) => category.categoryId);
  const subcategories = await DeliveryPartnerIssueSubcategory.find({
    categoryId: { $in: categoryIds },
    isActive: true,
  })
    .select('subcategoryId categoryId subcategoryName priority evidenceRequirement routingTeam displayOrder')
    .sort({ categoryId: 1, displayOrder: 1 })
    .lean();
  const grouped = new Map<string, DeliveryPartnerIssueSubcategoryResponse[]>();

  for (const subcategory of subcategories) {
    const items = grouped.get(subcategory.categoryId) || [];
    items.push({
      subcategoryId: subcategory.subcategoryId,
      categoryId: subcategory.categoryId,
      subcategoryName: subcategory.subcategoryName,
      priority: subcategory.priority,
      evidenceRequirement: subcategory.evidenceRequirement,
      routingTeam: subcategory.routingTeam,
    });
    grouped.set(subcategory.categoryId, items);
  }

  return categories.map((category) => ({
    categoryId: category.categoryId,
    categoryName: category.categoryName,
    categoryGroup: category.categoryGroup,
    subcategories: grouped.get(category.categoryId) || [],
  }));
}

export async function getActiveDeliveryPartnerIssueCategory(
  categoryId: string,
): Promise<DeliveryPartnerIssueCategoryResponse | null> {
  const category = await DeliveryPartnerIssueCategory.findOne({ categoryId, isActive: true })
    .select('categoryId categoryName categoryGroup')
    .lean();
  if (!category) return null;

  const subcategories = await DeliveryPartnerIssueSubcategory.find({ categoryId, isActive: true })
    .select('subcategoryId categoryId subcategoryName priority evidenceRequirement routingTeam displayOrder')
    .sort({ displayOrder: 1 })
    .lean();

  return {
    categoryId: category.categoryId,
    categoryName: category.categoryName,
    categoryGroup: category.categoryGroup,
    subcategories: subcategories.map((subcategory) => ({
      subcategoryId: subcategory.subcategoryId,
      categoryId: subcategory.categoryId,
      subcategoryName: subcategory.subcategoryName,
      priority: subcategory.priority,
      evidenceRequirement: subcategory.evidenceRequirement,
      routingTeam: subcategory.routingTeam,
    })),
  };
}

export async function listActiveDeliveryPartnerIssueSubcategories(
  categoryId: string,
): Promise<DeliveryPartnerIssueSubcategoryResponse[] | null> {
  const category = await DeliveryPartnerIssueCategory.findOne({ categoryId, isActive: true })
    .select('categoryId')
    .lean();
  if (!category) return null;

  const subcategories = await DeliveryPartnerIssueSubcategory.find({ categoryId, isActive: true })
    .select('subcategoryId categoryId subcategoryName priority evidenceRequirement routingTeam displayOrder')
    .sort({ displayOrder: 1 })
    .lean();

  return subcategories.map((subcategory) => ({
    subcategoryId: subcategory.subcategoryId,
    categoryId: subcategory.categoryId,
    subcategoryName: subcategory.subcategoryName,
    priority: subcategory.priority,
    evidenceRequirement: subcategory.evidenceRequirement,
    routingTeam: subcategory.routingTeam,
  }));
}

interface SeedCounts {
  inserted: string[];
  updated: string[];
  skipped: string[];
}

function hasChanged(existing: Record<string, unknown>, expected: Record<string, unknown>): boolean {
  return Object.entries(expected).some(([key, value]) => existing[key] !== value);
}

export async function seedDeliveryPartnerIssueTaxonomy(): Promise<void> {
  validateDeliveryPartnerIssueTaxonomy();

  const categoryCounts: SeedCounts = { inserted: [], updated: [], skipped: [] };
  const subcategoryCounts: SeedCounts = { inserted: [], updated: [], skipped: [] };
  const failures: string[] = [];

  for (const category of DELIVERY_PARTNER_ISSUE_TAXONOMY) {
    const approvedFields = {
      categoryName: category.categoryName,
      categoryGroup: category.categoryGroup,
      displayOrder: category.displayOrder,
    };
    try {
      const existing = await DeliveryPartnerIssueCategory.findOne({ categoryId: category.categoryId }).lean();
      if (!existing) {
        await DeliveryPartnerIssueCategory.create({
          categoryId: category.categoryId,
          ...approvedFields,
          isActive: true,
        });
        categoryCounts.inserted.push(category.categoryId);
      } else if (hasChanged(existing, approvedFields)) {
        await DeliveryPartnerIssueCategory.updateOne(
          { categoryId: category.categoryId },
          { $set: approvedFields },
          { runValidators: true },
        );
        categoryCounts.updated.push(category.categoryId);
      } else {
        categoryCounts.skipped.push(category.categoryId);
      }
    } catch (err) {
      failures.push(`category:${category.categoryId}`);
      logger.error('Failed to seed delivery partner issue category', {
        categoryId: category.categoryId,
        error: err,
      });
    }
  }

  for (const category of DELIVERY_PARTNER_ISSUE_TAXONOMY) {
    for (const subcategory of category.subcategories) {
      const approvedFields = {
        categoryId: subcategory.categoryId,
        subcategoryName: subcategory.subcategoryName,
        priority: subcategory.priority,
        evidenceRequirement: subcategory.evidenceRequirement,
        routingTeam: subcategory.routingTeam,
        displayOrder: subcategory.displayOrder,
      };
      try {
        const existing = await DeliveryPartnerIssueSubcategory.findOne({
          subcategoryId: subcategory.subcategoryId,
        }).lean();
        if (!existing) {
          await DeliveryPartnerIssueSubcategory.create({
            subcategoryId: subcategory.subcategoryId,
            ...approvedFields,
            isActive: true,
          });
          subcategoryCounts.inserted.push(subcategory.subcategoryId);
        } else if (hasChanged(existing, approvedFields)) {
          await DeliveryPartnerIssueSubcategory.updateOne(
            { subcategoryId: subcategory.subcategoryId },
            { $set: approvedFields },
            { runValidators: true },
          );
          subcategoryCounts.updated.push(subcategory.subcategoryId);
        } else {
          subcategoryCounts.skipped.push(subcategory.subcategoryId);
        }
      } catch (err) {
        failures.push(`subcategory:${subcategory.subcategoryId}`);
        logger.error('Failed to seed delivery partner issue subcategory', {
          subcategoryId: subcategory.subcategoryId,
          categoryId: subcategory.categoryId,
          error: err,
        });
      }
    }
  }

  const expectedCategories = DELIVERY_PARTNER_ISSUE_TAXONOMY.map((category) => ({
    categoryId: category.categoryId,
    categoryName: category.categoryName,
    categoryGroup: category.categoryGroup,
    displayOrder: category.displayOrder,
  }));
  const expectedSubcategories = DELIVERY_PARTNER_ISSUE_TAXONOMY.flatMap((category) => category.subcategories);
  try {
    const [persistedCategories, persistedSubcategories] = await Promise.all([
      DeliveryPartnerIssueCategory.find({
        categoryId: { $in: expectedCategories.map((category) => category.categoryId) },
      }).lean(),
      DeliveryPartnerIssueSubcategory.find({
        subcategoryId: { $in: expectedSubcategories.map((subcategory) => subcategory.subcategoryId) },
      }).lean(),
    ]);

    const categoryById = new Map(persistedCategories.map((item) => [item.categoryId, item]));
    for (const expected of expectedCategories) {
      const actual = categoryById.get(expected.categoryId);
      if (!actual || hasChanged(actual, expected)) failures.push(`verification:category:${expected.categoryId}`);
    }

    const subcategoryById = new Map(persistedSubcategories.map((item) => [item.subcategoryId, item]));
    for (const expected of expectedSubcategories) {
      const actual = subcategoryById.get(expected.subcategoryId);
      if (!actual || hasChanged(actual, expected)) {
        failures.push(`verification:subcategory:${expected.subcategoryId}`);
      }
    }
  } catch (err) {
    logger.error('Failed to verify seeded delivery partner issue taxonomy', { error: err });
    throw err;
  }

  logger.info('Delivery partner issue taxonomy seed summary', {
    categories: categoryCounts,
    subcategories: subcategoryCounts,
    failures,
  });

  if (failures.length > 0) {
    throw new Error(`Delivery partner issue taxonomy seed had ${failures.length} failure(s)`);
  }
}
