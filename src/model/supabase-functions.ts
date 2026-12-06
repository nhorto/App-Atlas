/** @fileoverview Turns evidence from an Edge Function and its deployment into one door verdict. */
import type { CodeSite, DoorAccess, EndpointMeta } from './types.js';

/** A database operation or paid call the function can make before authenticating. */
export interface SupabaseEffect {
  kind: 'write' | 'read' | 'paid';
  target: string;
  site: CodeSite;
  /** The rows it touches are picked by a user id or email the request supplied (see `DoorEffect.anyUserId`). */
  anyUserId?: boolean;
}

/** The caller check, or the reachable effects that run without one, read from the handler. */
export interface SupabaseFunctionEvidence {
  check?: { name: string; site: CodeSite; signature?: true };
  effects: SupabaseEffect[];
}

/**
 * Applies the function's own check. The platform's legacy public JWT establishes no caller identity.
 *
 * The first effect the function reaches without a check is also recorded on the verdict
 * (`DoorAccess.effect`), so the report can file a function that calls a paid API under
 * "can someone run up your bill" without reading the sentence.
 */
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

  // A write outranks a read, and one pointed at a user the caller names outranks one that isn't.
  const effects = evidence?.effects ?? [];
  const effect = effects.find((e) => e.kind === 'paid') ?? effects.find((e) => e.kind === 'write' && e.anyUserId)
    ?? effects.find((e) => e.kind === 'write') ?? effects[0];
  // Where verify_jwt stays on, only call a sensitive path open if this analysis
  // also saw a legacy anon JWT used by the app, or it is explicitly off.
  if (effect && (disabled || meta.supabaseLegacyPublicJwt)) {
    // The public key ships inside every copy of the app, so "anyone with it" is anyone who opens it.
    const who = disabled ? 'anyone' : 'anyone who opens your app (its public key is all this needs)';
    const verb = effect.kind === 'write' ? 'write to' : effect.kind === 'read' ? 'read from' : 'call';
    const whose = effect.anyUserId && effect.kind !== 'paid' ? ' for any user they name' : '';
    return {
      verdict: 'open',
      reason: `${who} can send a request to ${meta.route} and it will ${verb} ${effect.target}${whose}. App Atlas followed the code to ${effect.site.path}:${effect.site.line} and found no caller check on that path`,
      // In the order the sentence tells it: the function, what it reaches, and the setting that lets everyone in.
      receipt: [entry, effect.site, disabled].filter((site): site is CodeSite => !!site),
      source: 'code',
      effect: { kind: effect.kind, target: effect.target, ...(effect.anyUserId ? { anyUserId: true } : {}) },
    };
  }
  return {
    verdict: 'unknown',
    reason: disabled ? "Supabase lets anyone call this function (verify_jwt is off), and App Atlas couldn't see what it does for them"
      : "Supabase lets anyone with your app's public key call this function, and App Atlas couldn't see the function check who is calling",
    receipt,
    source: 'code',
    ...(effect ? { effect: { kind: effect.kind, target: effect.target, ...(effect.anyUserId ? { anyUserId: true } : {}) } } : {}),
  };
}
