// reuse-exempt: Three channel names shared verbatim by the preload (no imports allowed) and the main process.
//
// The preload runs in a sandboxed Renderer, so it cannot import
// `safe-storage-bridge.ts` (which pulls the OS-seal package and Node crypto).
// Keeping the names here — dependency-free — is what stops the two halves from
// drifting onto different channel strings.

/** S24 channels. */
export const SEALED_CREDENTIAL_CHANNELS = {
  status: 'tzs:sealed-credential-status',
  seal: 'tzs:sealed-credential-seal',
  unseal: 'tzs:sealed-credential-unseal',
} as const
