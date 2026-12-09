import { connectDatabase, disconnectDatabase } from '../config/database';
import logger from '../config/logger';
import { seedDeliveryPartnerIssueTaxonomy } from '../services/DeliveryPartnerIssueTaxonomyService';

async function main(): Promise<void> {
  await connectDatabase();
  try {
    await seedDeliveryPartnerIssueTaxonomy();
  } finally {
    await disconnectDatabase();
  }
}

if (require.main === module) {
  main().catch((err) => {
    logger.error('Delivery partner issue taxonomy seed failed', { error: err });
    process.exitCode = 1;
  });
}
