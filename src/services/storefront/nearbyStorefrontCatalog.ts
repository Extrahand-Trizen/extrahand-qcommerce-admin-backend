export function withStorefrontListingIdentity<T extends { id: string }>(
  product: T,
  sellerId: string,
  shopName: string,
): T & { listingId: string; sellerId: string; shopName: string } {
  return {
    ...product,
    listingId: `${sellerId}::${product.id}`,
    sellerId,
    shopName,
  };
}
