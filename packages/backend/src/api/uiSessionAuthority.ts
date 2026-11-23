/**
 * Target-side authority for Kloks UI-session access.
 * The application passes trusted context from its verified Luth/Window host,
 * never identifiers, grants or callbacks parsed from an external request.
 */
export interface VerifiedUiWindowScope {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly windowId: string;
}

export interface UiTargetConsent {
  readonly grantId: string;
  readonly tabId: string;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly windowId: string;
  readonly permission: 'inspect' | 'action';
  /**
   * Re-read the current consent generation and live Luth/window/workspace
   * authority. Strictly true means authorized for this exact operation.
   * Must not trust the fields from the request's headers or JSON body.
   */
  readonly verify: (claim: Readonly<UiTargetClaim>) => Promise<boolean> | boolean;
}

export interface UiTargetClaim extends VerifiedUiWindowScope {
  readonly appId: string;
  readonly principalId: string;
  readonly tabId: string;
  readonly origin: string;
  readonly grantId: string;
  readonly permission: 'inspect' | 'action';
}

export interface UiSessionInput {
  readonly appId: string;
  readonly principalId: string;
  /** A host-derived, currently valid Luth/window scope, used by publisher and agent. */
  readonly uiScope?: VerifiedUiWindowScope;
  /** An ephemeral, host-verified consent. Never supplied by HTTP/MCP caller. */
  readonly agentAccess?: UiTargetConsent;
  /** Trusted live publisher verification for scoped snapshots and commands. */
  readonly verifyPublisher?: (claim: Readonly<UiTargetClaim>) => Promise<boolean> | boolean;
  readonly env?: Record<string, unknown>;
}

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const sane = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value;

export function uiSessionNamespace(input: UiSessionInput, origin: string): string | null {
  if (!sane(input.appId) || !sane(input.principalId)) return null;
  const scope = input.uiScope;
  if (!scope) return input.appId + ':' + origin; // legacy *publisher* only
  if (!sane(scope.sessionId) || !sane(scope.workspaceId) || !sane(scope.windowId)) return null;
  // Opaque JSON scope avoids delimiter ambiguities and binds every UI snapshot
  // to one exact Luth login, workspace and live window.
  return JSON.stringify([input.appId, origin, scope.sessionId, scope.workspaceId, scope.windowId]);
}

export function targetConsentClaim(
  input: UiSessionInput, tab: string, origin: string,
  requiredPermission: 'inspect' | 'action',
): Readonly<UiTargetClaim> | null {
  const scope = input.uiScope, access = input.agentAccess;
  if (!scope || !access || typeof access.verify !== 'function' ||
      !sane(access.grantId) || !idPattern.test(tab) || access.tabId !== tab ||
      !sane(scope.sessionId) || !sane(scope.workspaceId) || !sane(scope.windowId) ||
      access.sessionId !== scope.sessionId || access.workspaceId !== scope.workspaceId ||
      access.windowId !== scope.windowId ||
      (access.permission !== requiredPermission &&
        !(requiredPermission === 'inspect' && access.permission === 'action'))) return null;
  return Object.freeze({
    appId: input.appId, principalId: input.principalId,
    sessionId: scope.sessionId, workspaceId: scope.workspaceId,
    windowId: scope.windowId, tabId: tab, origin,
    grantId: access.grantId, permission: access.permission,
  });
}

export async function confirmTargetConsent(
  input: UiSessionInput, claim: Readonly<UiTargetClaim> | null,
): Promise<boolean> {
  if (!claim || !input.agentAccess) return false;
  try {
    return (await input.agentAccess.verify(claim)) === true;
  } catch {
    return false;
  }
}

/** The live publisher must be validated separately from any agent consent. */
export async function confirmUiPublisher(input: UiSessionInput, tab: string, origin: string): Promise<boolean> {
  if (!input.uiScope) return true; // Legacy, unscoped publisher cannot serve scoped agent reads.
  const scope = input.uiScope;
  if (typeof input.verifyPublisher !== 'function') return false;
  if (!sane(scope.sessionId) || !sane(scope.workspaceId) || !sane(scope.windowId)) return false;
  const claim: UiTargetClaim = Object.freeze({
    appId: input.appId, principalId: input.principalId, tabId: tab, origin,
    sessionId: scope.sessionId, workspaceId: scope.workspaceId,
    windowId: scope.windowId, grantId: '', permission: 'inspect' as const,
  });
  try { return (await input.verifyPublisher(claim)) === true; } catch { return false; }
}
