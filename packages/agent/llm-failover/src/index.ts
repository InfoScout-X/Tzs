/** The @tzs/llm-failover Wave 1 entry point. */
export const VERSION = '0.0.0'

export type {
  ProviderHealthState,
  ProviderCapabilityRequirements,
  FailoverDecision,
} from '@tzs/contracts'

export {
  ByokFailoverRouter, ProviderRoutingError,
  type ByokFailoverOptions, type FailoverCandidate, type FailoverChain, type FailoverStreamOptions, type ProviderRoute,
} from './router.ts'
