import { DEFAULT_LUTH_URL } from '@dinilmusick/gutts/auth';

export const LUTH_FAILOVER_HTTP_STATUSES = new Set([502, 503, 504]);
const DEFAULT_LUTH_TIMEOUT_MS = 10_000;

export interface SkipoLuthAuthConfig {
  authentication?: { luthUrls?: unknown } | null;
  luthUrls?: unknown;
}

export interface LuthFailoverOptions {
  skipoConfig?: unknown;
  luthUrls?: unknown;
  preferredOrigin?: string | null;
  transport?: typeof fetch;
  timeoutMs?: number;
  shouldFailoverResponse?: (response: Response) => boolean;
}

export interface LuthFailoverResult {
  origin: string;
  issuer: string;
  response: Response;
  attemptedOrigins: string[];
}

export function validateLuthOrigin(candidate: unknown): string {
  if (typeof candidate !== 'string' || !candidate.trim()) {
    throw new Error('INVALID_LUTH_ISSUER');
  }
  const normalized = candidate.replace(/\/$/, '');
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('INVALID_LUTH_ISSUER');
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== '/' ||
    parsed.origin !== normalized
  ) {
    throw new Error('INVALID_LUTH_ISSUER');
  }
  return parsed.origin;
}

function deduplicateOrigins(candidates: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const candidate of candidates) {
    const origin = validateLuthOrigin(candidate);
    if (!seen.has(origin)) {
      seen.add(origin);
      ordered.push(origin);
    }
  }
  return ordered;
}

export function resolveLuthOrigins(configOrUrls?: unknown): string[] {
  if (configOrUrls === undefined || configOrUrls === null) {
    return [validateLuthOrigin(DEFAULT_LUTH_URL)];
  }
  if (typeof configOrUrls === 'string') {
    return [validateLuthOrigin(configOrUrls)];
  }
  if (Array.isArray(configOrUrls)) {
    return configOrUrls.length
      ? deduplicateOrigins(configOrUrls)
      : [validateLuthOrigin(DEFAULT_LUTH_URL)];
  }
  if (typeof configOrUrls !== 'object') {
    throw new Error('INVALID_LUTH_ISSUER');
  }
  const record = configOrUrls as SkipoLuthAuthConfig;
  const auth = record.authentication;
  const urls = auth && typeof auth === 'object' ? auth.luthUrls : record.luthUrls;
  if (urls === undefined) {
    return [validateLuthOrigin(DEFAULT_LUTH_URL)];
  }
  if (!Array.isArray(urls)) {
    throw new Error('INVALID_LUTH_ISSUER');
  }
  return urls.length ? deduplicateOrigins(urls) : [validateLuthOrigin(DEFAULT_LUTH_URL)];
}

export function orderLuthOrigins(
  origins: readonly string[],
  preferredOrigin?: string | null,
): string[] {
  if (preferredOrigin && origins.includes(preferredOrigin)) {
    return [preferredOrigin, ...origins.filter(origin => origin !== preferredOrigin)];
  }
  return [...origins];
}

export function isFailoverLuthResponse(response: Response): boolean {
  return LUTH_FAILOVER_HTTP_STATUSES.has(response.status);
}

function withTimeoutSignal(
  callerSignal: AbortSignal | null | undefined,
  timeoutMs: number,
): { signal: AbortSignal | undefined; cleanup: () => void } {
  if (timeoutMs <= 0 || typeof AbortController !== 'function') {
    return { signal: callerSignal ?? undefined, cleanup: () => undefined };
  }
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
      return { signal: controller.signal, cleanup: () => undefined };
    }
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error('LUTH_REQUEST_TIMEOUT')), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    },
  };
}

export async function fetchLuthWithFailover(
  pathOrBuilder: string | ((origin: string) => { url: string | URL; init?: RequestInit }),
  init: RequestInit = {},
  options: LuthFailoverOptions = {},
): Promise<LuthFailoverResult> {
  const origins = resolveLuthOrigins(options.luthUrls ?? options.skipoConfig);
  const candidates = orderLuthOrigins(origins, options.preferredOrigin);
  const transport = options.transport ?? fetch;
  const shouldFailover = options.shouldFailoverResponse ?? isFailoverLuthResponse;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LUTH_TIMEOUT_MS;
  const attemptedOrigins: string[] = [];
  let lastError: unknown;

  for (let index = 0; index < candidates.length; index++) {
    const origin = candidates[index]!;
    attemptedOrigins.push(origin);
    const built = typeof pathOrBuilder === 'function'
      ? pathOrBuilder(origin)
      : { url: new URL(pathOrBuilder, origin).toString(), init: undefined };
    const merged: RequestInit = {
      ...init,
      ...built.init,
      redirect: built.init?.redirect ?? init.redirect ?? 'manual',
      cache: built.init?.cache ?? init.cache ?? 'no-store',
    };
    const callerSignal = merged.signal ?? null;
    const { signal, cleanup } = withTimeoutSignal(callerSignal, timeoutMs);
    try {
      const response = await transport(
        built.url,
        signal ? { ...merged, signal } : merged,
      );
      if (shouldFailover(response) && index + 1 < candidates.length) {
        void response.body?.cancel?.().catch(() => undefined);
        continue;
      }
      return {
        origin,
        issuer: origin + '/api/auth',
        response,
        attemptedOrigins,
      };
    } catch (error) {
      lastError = error;
      if (callerSignal?.aborted || index + 1 >= candidates.length) {
        throw error;
      }
    } finally {
      cleanup();
    }
  }

  throw lastError instanceof Error ? lastError : new Error('LUTH_UNAVAILABLE');
}
