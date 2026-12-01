/**
 * Program faces the workspace runs Typert generation against.
 *
 * Only the Host face is generated: the Client face is a browser bundle whose
 * cross-package service graph is resolved by Cordis at run time, so it
 * publishes no reflection artifact. Emitting it anyway would make every
 * client package carry a second `lib/typert.client.*` payload nothing imports.
 *
 * @module @tzs/scripts/typert-faces
 */

/** Faces passed to `WorkspaceTypertGenerator.generateContributors`. */
export const WORKSPACE_TYPERT_FACES = ['host'] as const
