export const VERSION = '0.0.0'

export type {
  TrustLevel,
  TaintOrigin,
  TaintLabel,
  TaintPolicyDecision,
} from '@tzs/contracts'

export { detectInjection, type InjectionDetection } from './detector.ts'
export { tagUntrustedContent, type TaggedContent, type TaintContentMeta } from './envelope.ts'
export {
  evaluateTaintPolicy, fingerprintAction, toolKey, toolOutputSource, workspaceRelativePath, workspaceToolPath,
  type TaintAction, type TaintPolicyContext,
} from './policy.ts'
export { SessionTaintTracker } from './tracker.ts'
