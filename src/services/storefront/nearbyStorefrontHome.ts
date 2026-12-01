import type { StoreHomePayload } from '../StorefrontService';
import { withStorefrontListingIdentity } from './nearbyStorefrontCatalog';

type HomeRail = 'bestsellers' | 'freshPicks' | 'popular' | 'recommended';

export function mergeNearbyStorefrontHomes(
  homes: StoreHomePayload[],
): StoreHomePayload {
  const availableHomes = homes.filter((home) => home.serviceable && home.store);
  const categories = new Map<
    string,
    StoreHomePayload['categories'][number]
  >();

  for (const home of availableHomes) {
    for (const category of home.categories) {
      if (!categories.has(category.id)) categories.set(category.id, category);
    }
  }

  const mergeRail = (rail: HomeRail) =>
    availableHomes.flatMap((home) => {
      if (!home.store) return [];
      return home[rail].map((product) =>
        withStorefrontListingIdentity(
          product,
          home.store!.sellerId,
          home.store!.shopName,
        ),
      );
    });

  return {
    serviceable: availableHomes.length > 0,
    locationUsed: true,
    store: availableHomes[0]?.store ?? null,
    stores: availableHomes.flatMap((home) => (home.store ? [home.store] : [])),
    categories: [...categories.values()],
    bestsellers: mergeRail('bestsellers'),
    freshPicks: mergeRail('freshPicks'),
    popular: mergeRail('popular'),
    recommended: mergeRail('recommended'),
  };
}
