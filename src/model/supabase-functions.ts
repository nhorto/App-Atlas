/** @fileoverview Turns evidence from an Edge Function and its deployment into one door verdict. */
import type { CodeSite, DoorAccess, EndpointMeta } from './types.js';

/** A database operation or paid call the function can make before authenticating. */
export interface SupabaseEffect {
  kind: 'write' | 'read' | 'paid';
  target: string;
  site: CodeSite;
}

/** The caller check, or the reachable effects that run without one, read from the handler. */
export interface SupabaseFunctionEvidence {
  check?: { name: string; site: CodeSite; signature?: true };
  effects: SupabaseEffect[];
}

/** Applies the function's own check. The platform's legacy public JWT establishes no caller identity. */
export function supabaseFunctionAccess(meta: EndpointMeta): DoorAccess {
  const evidence = meta.supabaseFunction;
  const entry = meta.sites[0];
  const disabled = meta.sites.find((site) => site.snippet === 'verify_jwt = false');
  const receipt = [entry, disabled].filter((site): site is CodeSite => !!site);
  const check = evidence?.check;
  if (check) {
    return {
      verdict: check.signature ? 'intended-open' : 'checked',
      reason: `${check.name} turns away requests that fail verification`,
      receipt: [check.site], source: 'code', check: check.name,
    };
  }

  const effect = evidence?.effects[0];
  // Where verify_jwt stays on, only call a sensitive path open if this analysis
  // also saw a legacy anon JWT used by the app, or it is explicitly off.
  if (effect && (disabled || meta.supabaseLegacyPublicJwt)) {
    const who = disabled ? 'anyone' : "anyone with the app's public key";
    const verb = effect.kind === 'write' ? 'write to' : effect.kind === 'read' ? 'read from' : 'call';
    return {
      verdict: 'open',
      reason: `${who} can send a request to ${meta.route} and it will ${verb} ${effect.target}. App Atlas followed the code to ${effect.site.path}:${effect.site.line} and found no caller check on that path`,
      receipt: [...receipt, effect.site],
      source: 'code',
    };
  }
  return {
    verdict: 'unknown',
    reason: disabled ? 'the platform JWT check is off, and App Atlas could not prove what a caller can do'
      : "the platform can accept the project's legacy public key, and App Atlas could not establish access from the function's own code",
    receipt,
    source: 'code',
  };
}
