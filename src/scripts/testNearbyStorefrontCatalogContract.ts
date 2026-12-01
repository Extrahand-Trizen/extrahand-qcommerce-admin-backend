import assert from 'node:assert/strict';
import { withStorefrontListingIdentity } from '../services/storefront/nearbyStorefrontCatalog';

const product = { id: 'milk-1l', name: 'Milk' };
const firstStoreListing = withStorefrontListingIdentity(product, 'seller-a', 'Store A');
const sameListingAgain = withStorefrontListingIdentity(product, 'seller-a', 'Store A');
const otherStoreListing = withStorefrontListingIdentity(product, 'seller-b', 'Store B');

assert.equal(firstStoreListing.listingId, 'seller-a::milk-1l');
assert.equal(firstStoreListing.listingId, sameListingAgain.listingId);
assert.notEqual(firstStoreListing.listingId, otherStoreListing.listingId);
assert.equal(firstStoreListing.id, product.id);
assert.equal(firstStoreListing.sellerId, 'seller-a');
assert.equal(firstStoreListing.shopName, 'Store A');

console.log('Nearby storefront listing identity contract passed.');
