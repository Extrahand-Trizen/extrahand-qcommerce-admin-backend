import assert from 'node:assert/strict';
import DeliveryPartnerIssueCategory from '../models/DeliveryPartnerIssueCategory';
import DeliveryPartnerIssueSubcategory from '../models/DeliveryPartnerIssueSubcategory';
import {
  APPROVED_DELIVERY_PARTNER_CATEGORY_COUNT,
  APPROVED_DELIVERY_PARTNER_SUBCATEGORY_COUNT,
  DELIVERY_PARTNER_ISSUE_TAXONOMY,
} from '../data/deliveryPartnerIssueTaxonomy';
import {
  getActiveDeliveryPartnerIssueCategory,
  listActiveDeliveryPartnerIssueCategories,
  listActiveDeliveryPartnerIssueSubcategories,
  validateDeliveryPartnerCategoryId,
  validateDeliveryPartnerIssueTaxonomy,
} from '../services/DeliveryPartnerIssueTaxonomyService';

validateDeliveryPartnerIssueTaxonomy();

const categoryIds = new Set(DELIVERY_PARTNER_ISSUE_TAXONOMY.map(({ categoryId }) => categoryId));
const subcategoryIds = DELIVERY_PARTNER_ISSUE_TAXONOMY.flatMap(({ subcategories }) =>
  subcategories.map(({ subcategoryId }) => subcategoryId),
);

assert.equal(DELIVERY_PARTNER_ISSUE_TAXONOMY.length, APPROVED_DELIVERY_PARTNER_CATEGORY_COUNT);
assert.equal(subcategoryIds.length, APPROVED_DELIVERY_PARTNER_SUBCATEGORY_COUNT);
assert.equal(categoryIds.size, APPROVED_DELIVERY_PARTNER_CATEGORY_COUNT);
assert.equal(new Set(subcategoryIds).size, APPROVED_DELIVERY_PARTNER_SUBCATEGORY_COUNT);

const invalidCategoryId = new DeliveryPartnerIssueCategory({
  categoryId: 'invalid-category',
  categoryName: 'Invalid category',
  categoryGroup: 'Invalid',
  displayOrder: 17,
});
assert.ok(invalidCategoryId.validateSync()?.errors.categoryId);

const invalidPriority = new DeliveryPartnerIssueSubcategory({
  subcategoryId: 'ARR01',
  categoryId: 'PARTNER_ARRIVAL_DELAY',
  subcategoryName: 'Invalid priority test',
  priority: 'P4',
  evidenceRequirement: 'Optional',
  routingTeam: 'Pickup Operations',
  displayOrder: 1,
});
assert.ok(invalidPriority.validateSync()?.errors.priority);

const invalidEvidenceRequirement = new DeliveryPartnerIssueSubcategory({
  subcategoryId: 'ARR01',
  categoryId: 'PARTNER_ARRIVAL_DELAY',
  subcategoryName: 'Invalid evidence test',
  priority: 'P1',
  evidenceRequirement: 'Required',
  routingTeam: 'Pickup Operations',
  displayOrder: 1,
});
assert.ok(invalidEvidenceRequirement.validateSync()?.errors.evidenceRequirement);

assert.doesNotThrow(() => validateDeliveryPartnerCategoryId('PARTNER_ARRIVAL_DELAY'));
assert.throws(() => validateDeliveryPartnerCategoryId('invalid-category'));

interface MockQuery {
  select: () => MockQuery;
  sort: () => MockQuery;
  lean: () => Promise<unknown>;
}

function mockQuery(result: unknown): MockQuery {
  const query: MockQuery = {
    select: () => query,
    sort: () => query,
    lean: async () => result,
  };
  return query;
}

function replaceStatic(target: object, name: string, value: unknown): () => void {
  const original = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { configurable: true, value });
  return () => {
    if (original) Object.defineProperty(target, name, original);
    else Reflect.deleteProperty(target, name);
  };
}

async function testReadApiServices(): Promise<void> {
  const category = {
    categoryId: 'PARTNER_ARRIVAL_DELAY',
    categoryName: 'Partner Arrival & Delay',
    categoryGroup: 'Operational',
    displayOrder: 1,
  };
  const subcategory = {
    subcategoryId: 'ARR01',
    categoryId: 'PARTNER_ARRIVAL_DELAY',
    subcategoryName: 'Delivery partner arrived late',
    priority: 'P2',
    evidenceRequirement: 'Optional',
    routingTeam: 'Pickup Operations',
    displayOrder: 1,
  };
  let subcategoryQueries = 0;
  let returnEmptySubcategories = false;
  const restoreCategoryFind = replaceStatic(DeliveryPartnerIssueCategory, 'find', () =>
    mockQuery([category]),
  );
  const restoreCategoryFindOne = replaceStatic(DeliveryPartnerIssueCategory, 'findOne', () =>
    mockQuery(category),
  );
  const restoreSubcategoryFind = replaceStatic(DeliveryPartnerIssueSubcategory, 'find', () => {
    subcategoryQueries += 1;
    return mockQuery(returnEmptySubcategories ? [] : [subcategory]);
  },
  );

  try {
    const categories = await listActiveDeliveryPartnerIssueCategories();
    assert.equal(categories.length, 1);
    assert.equal(categories[0].categoryId, 'PARTNER_ARRIVAL_DELAY');
    assert.equal(categories[0].subcategories?.[0].subcategoryId, 'ARR01');

    const categoryDetails = await getActiveDeliveryPartnerIssueCategory('PARTNER_ARRIVAL_DELAY');
    assert.equal(categoryDetails?.subcategories?.[0].routingTeam, 'Pickup Operations');

    const subcategories = await listActiveDeliveryPartnerIssueSubcategories('PARTNER_ARRIVAL_DELAY');
    assert.equal(subcategories?.length, 1);
    assert.equal(subcategories?.[0].priority, 'P2');

    const queryCountBeforeExclude = subcategoryQueries;
    const categoriesWithoutSubcategories = await listActiveDeliveryPartnerIssueCategories(false);
    assert.equal(subcategoryQueries, queryCountBeforeExclude);
    assert.ok(!('subcategories' in categoriesWithoutSubcategories[0]));

    returnEmptySubcategories = true;
    assert.deepEqual(
      (await getActiveDeliveryPartnerIssueCategory('PARTNER_ARRIVAL_DELAY'))?.subcategories,
      [],
    );
    assert.deepEqual(await listActiveDeliveryPartnerIssueSubcategories('PARTNER_ARRIVAL_DELAY'), []);
  } finally {
    restoreSubcategoryFind();
    restoreCategoryFindOne();
    restoreCategoryFind();
  }

  const restoreMissingCategory = replaceStatic(DeliveryPartnerIssueCategory, 'findOne', () =>
    mockQuery(null),
  );
  try {
    assert.equal(await getActiveDeliveryPartnerIssueCategory('UNKNOWN_CATEGORY'), null);
    assert.equal(await listActiveDeliveryPartnerIssueSubcategories('UNKNOWN_CATEGORY'), null);
  } finally {
    restoreMissingCategory();
  }

  console.log(
    `Validated taxonomy and read services: ${APPROVED_DELIVERY_PARTNER_CATEGORY_COUNT} categories, ${APPROVED_DELIVERY_PARTNER_SUBCATEGORY_COUNT} subcategories.`,
  );
}

testReadApiServices().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
