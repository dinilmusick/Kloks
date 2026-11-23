/** Only the official Luth OAuth Provider and Kloks OAuth BFF are supported. */
export { DEFAULT_LUTH_URL } from '@dinilmusick/gutts/auth';
export {
  CANONICAL_PUBLIC_ROUTES,
  extractLuthToken,
  isPublicRoute,
  verifyLuthRequest,
} from './UniversalLuthGuard.js';
export type { LuthPrincipal } from './UniversalLuthGuard.js';

/** Browser-only same-origin HttpOnly BFF client; no bearer exposure. */
export { createApplicationAuthClient, ApplicationAuthClient } from '@dinilmusick/gutts/auth';
export type { ApplicationAuthClientConfig, LuthSessionResult } from '@dinilmusick/gutts/auth';

export { createApplicationUniversalInitializationClient } from './applicationInitialization.js';
export type { ApplicationInitializationClient } from './applicationInitialization.js';
