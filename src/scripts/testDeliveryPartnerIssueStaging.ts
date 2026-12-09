import {
  DeliveryPartnerIssueStagingTargets,
  StagingTargetConfigurationError,
  validateDeliveryPartnerIssueStagingTargets,
} from '../utils/deliveryPartnerIssueStagingGuard';

export type StagingIntegrationExecutor = (
  targets: DeliveryPartnerIssueStagingTargets,
) => Promise<void>;

export async function executeDeliveryPartnerIssueStagingTests(
  source: NodeJS.ProcessEnv,
  execute?: StagingIntegrationExecutor,
): Promise<void> {
  const targets = validateDeliveryPartnerIssueStagingTargets(source);
  if (execute) {
    await execute(targets);
    return;
  }

  const { runDeliveryPartnerIssueStagingIntegration } =
    await import('../services/deliveryPartnerIssueStagingIntegration');
  await runDeliveryPartnerIssueStagingIntegration(targets);
}

async function main(): Promise<void> {
  try {
    await executeDeliveryPartnerIssueStagingTests(process.env);
    console.info('Delivery partner issue staging integration checks completed.');
  } catch (error) {
    if (error instanceof StagingTargetConfigurationError) {
      console.error(error.message);
    } else if (error instanceof Error && error.name === 'StagingIntegrationError') {
      console.error(error.message);
    } else {
      console.error('Delivery partner issue staging integration failed; diagnostic details are redacted.');
    }
    process.exitCode = 1;
  }
}

if (require.main === module) {
  void main();
}
