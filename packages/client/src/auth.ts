import {
  ApplicationAuthClient as GuttsApplicationAuthClient,
  createApplicationAuthClient as createGuttsApplicationAuthClient,
  type ApplicationAuthClientConfig,
} from '@dinilmusick/gutts/auth';

/** Only the official Luth OAuth Provider and Kloks OAuth BFF are supported. */
export { DEFAULT_LUTH_URL } from '@dinilmusick/gutts/auth';
export {
  CANONICAL_PUBLIC_ROUTES,
  extractLuthToken,
  isPublicRoute,
  verifyLuthRequest,
} from './UniversalLuthGuard.js';
export type { LuthPrincipal, VerifyLuthRequestOptions } from './UniversalLuthGuard.js';

/** Browser-only same-origin HttpOnly BFF client; no bearer exposure.
 * Always wraps globalThis.fetch to avoid Window Illegal invocation in Chromium. */
const boundFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

export class ApplicationAuthClient extends GuttsApplicationAuthClient {
  constructor(config: ApplicationAuthClientConfig = {}) {
    super({ ...config, fetcher: config.fetcher ?? boundFetch });
  }
}

export function createApplicationAuthClient(config: ApplicationAuthClientConfig = {}) {
  return createGuttsApplicationAuthClient({ ...config, fetcher: config.fetcher ?? boundFetch });
}

export type { ApplicationAuthClientConfig, LuthSessionResult } from '@dinilmusick/gutts/auth';

export { createApplicationUniversalInitializationClient } from './applicationInitialization.js';
export type { ApplicationInitializationClient } from './applicationInitialization.js';
