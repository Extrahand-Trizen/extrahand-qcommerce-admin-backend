import assert from 'node:assert/strict';
import type { StoreHomePayload, StoreProduct } from '../services/StorefrontService';
import { mergeNearbyStorefrontHomes } from '../services/storefront/nearbyStorefrontHome';

function makeProduct(id: string): StoreProduct {
  return {
    id,
    name: id,
    unit: '1 pc',
    price: 100,
    imageUrl: '',
    inStock: true,
    purchasable: true,
  };
}

function makeHome(sellerId: string, shopName: string, productId: string): StoreHomePayload {
  const product = makeProduct(productId);
  return {
    serviceable: true,
    locationUsed: true,
    store: { sellerId, shopName },
    categories: [{ id: productId, label: productId, imageUrl: '' }],
    bestsellers: [product],
    freshPicks: [product],
    popular: [product],
    recommended: [product],
  };
}

const nearbyHome = mergeNearbyStorefrontHomes([
  makeHome('seller-a', 'Store A', 'milk'),
  makeHome('seller-b', 'Store B', 'bread'),
]);

assert.equal(nearbyHome.serviceable, true);
assert.equal(nearbyHome.store?.sellerId, 'seller-a');
assert.equal(nearbyHome.stores?.length, 2);
assert.equal(nearbyHome.categories.length, 2);

for (const rail of [
  nearbyHome.bestsellers,
  nearbyHome.freshPicks,
  nearbyHome.popular,
  nearbyHome.recommended,
]) {
  assert.deepEqual(
    rail.map((product) => product.sellerId),
    ['seller-a', 'seller-b'],
  );
  assert.deepEqual(
    rail.map((product) => product.listingId),
    ['seller-a::milk', 'seller-b::bread'],
  );
}

const emptyNearbyHome = mergeNearbyStorefrontHomes([]);
assert.equal(emptyNearbyHome.serviceable, false);
assert.equal(emptyNearbyHome.store, null);
assert.deepEqual(emptyNearbyHome.bestsellers, []);

console.log('Nearby storefront home aggregation contract passed.');
