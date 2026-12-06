/**
 * @fileoverview The one answer to "can a stranger use this door?" — worked out once,
 * here, and written onto every door so the CLI, ATLAS.md, the browser and MCP all say
 * the same thing.
 *
 * Every door a stranger can knock on gets exactly one of four verdicts:
 *
 *   - **checked** — code on its path stops a caller who has no identity or token before
 *     the real work. The receipt is the refusal itself (`auth.ts:104 throw new
 *     HttpError(401, …)`), never a name that merely sounds like a check.
 *   - **open on purpose** — public by nature (signing in, a health check, a page that
 *     shows everyone the same thing, a webhook that checks its sender's signature), let
 *     through by name by the app's own gate, or declared public in `atlas.json`.
 *   - **couldn't tell** — anything not proven either way, with the reason. Never red,
 *     and never counted as unprotected.
 *   - **open** — red, and only when App Atlas can write the stranger sentence: "Anyone
 *     can send POST /x and it will write to the database. I followed the code from A to
 *     B and nothing stops them." That needs the handler itself (not the file it sits
 *     in), a real effect, nothing on the path it could not read, and a framework whose
 *     routing it reads properly. A real effect is a write, a call to a paid service, or
 *     a read pointed at somebody — a user id the caller chose. Reading what may well be
 *     public (a menu, a help page) is not red on its own: "couldn't tell", with the
 *     sentence written out.
 *
 * The facts all come from the analyzer (`guards` with their `basis`, `open`,
 * `allowListed`, …); nothing here reads code. Getting a door wrong in the green
 * direction is the worst thing this tool can do, so every rule below leans the other
 * way: when in doubt, "couldn't tell".
 */
import { supabaseFunctionAccess } from './supabase-functions.js';
import { postgrestAccess, type TableApproval, type TableRules } from './tables.js';
import { isAuthRelevant } from './exposure.js';
import type {
  AccessCounts,
  AccessGate,
  AtlasEdge,
  AtlasNode,
  CodeSite,
  DoorAccess,
  DoorEffect,
  EndpointMeta,
  GuardInfo,
  ServiceMeta,
} from './types.js';

/**
 * What a project's `atlas.json` says about its doors: the names of its own checks, the
 * addresses that are public on purpose, and a reason for each door that is open on
 * purpose. Read at the start of every analysis (see `analyze/intent.ts`).
 *
 * It teaches App Atlas the project's words; it never overrides the code. A check
 * listed here counts only at a door whose handler really calls it first.
 */
export interface IntentFile {
  /** Where the file is, relative to the repo, for receipts and warnings. */
  path: string;
  /**
   * Function names that are checks: a call to one at the top of a handler checks the door.
   * The owner vouches for code App Atlas can't read (a package's `requireAuth`), and the
   * analyzer confirms it is called first. A name that only reads who is signed in
   * (`getSession`, `getUser`, `auth`…) or a project function App Atlas read and saw let
   * every caller through is never counted — see `rejectedGuard`.
   */
  guards: string[];
  /** Route patterns that are open on purpose: `/api/auth/*`, `/api/e/:token`. */
  public: string[];
  /** One door each, with the reason it is open on purpose: `"GET /api/me": "…"`. */
  intended: Record<string, string>;
  /**
   * Tables or views shared on purpose, with the read audience and reason. A name may
   * include its schema (`app.tasks`). Older string reasons cover either read audience.
   * A broad add, change or delete on the same table is still raised.
   */
  tables: Record<string, TableApproval>;
  /**
   * Credentials the server sends to the browser on purpose, each named by the door it
   * leaves by and the credential, with the reason:
   * `"GET /rotate#PARTNER_SECRET": "the partner's widget signs requests itself"` (see
   * `secretEntry`). The report then shows the reason instead of a problem, and a later
   * comparison says "marked intended", never "fixed": nothing in the code changed. The
   * same door sending a different credential is a new problem. Optional because files
   * written before it existed have no such key.
   */
  secrets?: Record<string, string>;
}

/**
 * The `atlas.json` `"secrets"` entry for one credential sent to the browser: the door it
 * leaves by (as the report reads it aloud, or `file:line` when App Atlas couldn't tell the
 * door), a `#`, and the credential's name as the report gives it — a secret setting's
 * name (`PARTNER_SECRET`), the field the code reads (`apiKey`, `token`), or
 * `decrypted key` / `decrypted secret` for a stored one the code decrypts.
 * Example: `"GET /rotate#PARTNER_SECRET"`.
 */
export function secretEntry(door: string, credential: string): string {
  return `${door}#${credential}`;
}

/**
 * Splits a `"secrets"` entry into its door and credential (see `secretEntry`). The
 * credential is missing when the entry names only a door, which App Atlas no longer
 * accepts: one approval must never cover every key a door might send.
 */
export function splitSecretEntry(entry: string): { door: string; credential?: string } {
  const text = entry.trim();
  const at = text.lastIndexOf('#');
  if (at <= 0 || at === text.length - 1) return { door: text };
  return { door: text.slice(0, at).trim(), credential: text.slice(at + 1).trim() };
}

/**
 * A `"secrets"` entry read aloud, for confirmations and error messages:
 * "GET /rotate sends PARTNER_SECRET to the browser", "POST /x sends a decrypted key to the
 * browser". An entry without a credential reads "… sends a key to the browser".
 */
export function secretEntryWords(entry: string): string {
  const { door, credential } = splitSecretEntry(entry);
  if (!credential) return `${door} sends a key to the browser`;
  return `${door} sends ${/\s/.test(credential) ? `a ${credential}` : credential} to the browser`;
}

/**
 * Whether an `atlas.json` table entry names this table: its full name (`app.tasks`), or
 * its name without the schema (`tasks`), which is how a person would write it.
 */
export function tableEntryMatches(entry: string, table: string): boolean {
  const wanted = entry.trim().toLowerCase();
  const name = table.toLowerCase();
  return wanted === name || wanted === name.slice(name.lastIndexOf('.') + 1);
}

/** Frameworks whose routing App Atlas reads closely enough to ever call a door open. */
const OPEN_CAPABLE = new Set(['Express', 'Fastify', 'Hono', 'Koa', 'Next.js', 'Next.js App Router']);

/**
 * A rate limit this tight in front of a paid service — a few calls per visitor per day — is
 * a free trial somebody chose on purpose, so the door is "couldn't tell", not red. Above
 * it, the limit only slows a stranger down (and more than one address gets around it).
 */
const TRIAL_CALLS_PER_DAY = 20;

/** Calls that only open a connection to a store, which is not the line that touches the data. */
const CLIENT_SETUP = /^(drizzle|createClient|new \w+|\w*[cC]lient\(|getDb|connect|neon|postgres|knex|mongoose\.connect)\b/;

/** Services that cost money or send things in the owner's name when called. */
const PAID_CATEGORIES = new Set(['ai', 'payments', 'email', 'sms']);

/** Calls that only read who is signed in. Never a check on their own. */
const SESSION_READERS = /(^|\.)(getServerSession|getServerAuthSession|auth|getAuth|getSession|getUser|currentUser|getCurrentUser|validateRequest|ClerkExpressWithAuth|clerkMiddleware)$/;

/**
 * Why an `atlas.json` guard name is not counted at a door, or null when it is.
 *
 * The council's design: the owner vouches for a check App Atlas can't read (a package's
 * `requireAuth`), and the analyzer confirms it is called first — so a name it cannot read
 * still counts. What the owner's word never does is turn code App Atlas *can* judge into
 * a check: a name that only reads who is signed in (`getSession()` hands back a session
 * or nothing and lets the request carry on), or a function in the project that App
 * Atlas opened and found no refusal in. Counting either would call a door "checked"
 * that nothing guards — a false green — so the entry is set aside and said out loud by
 * `verifyIntent`.
 *
 * `meta` is the door; without one only the name is judged (for the warning).
 */
export function rejectedGuard(name: string, meta?: EndpointMeta): 'session-read' | 'not-refusing' | null {
  if (SESSION_READERS.test(name)) return 'session-read';
  if (meta && (meta.firstCallsNotRefusing ?? []).some((call) => sameName(call, name))) return 'not-refusing';
  return null;
}

/** Function names that sound like they decide who may come in. Only ever used to *withhold* red. */
const CHECK_LIKE = /auth|session|user|guard|protect|verify|require|assert|check|permission|role|admin|token|login|sign|access|owner|member|tenant/i;

/** Names the stop-the-caller reader gives a refusal written in the handler itself. */
const HANDLER_REFUSAL = /^a (401|403|sign-in redirect|not-found answer|refusal) in the handler$/;

/**
 * The four verdicts in the words a reader sees — Checked, Open on purpose, Couldn't
 * tell, Open — in the order every screen lists them. One table, so the CLI, ATLAS.md,
 * the browser and MCP never drift into four different vocabularies.
 */
export const ACCESS_WORDS: Record<DoorAccess['verdict'], string> = {
  checked: 'Checked',
  'intended-open': 'Open on purpose',
  unknown: "Couldn't tell",
  open: 'Open',
};

/**
 * One door's verdict as a line a reader can act on: "Checked: requirePerson,
 * src/auth.ts:106", "Open on purpose: signing out — …", "Couldn't tell: …", or the red
 * stranger sentence. Every surface that shows a single door uses this.
 */
export function accessLine(access: DoorAccess): string {
  if (access.verdict === 'checked') {
    const at = access.receipt[0];
    return `Checked: ${access.check ?? 'a check'}${at?.path ? `, ${at.path}:${at.line}` : ''}`;
  }
  return `${ACCESS_WORDS[access.verdict]}: ${access.reason}`;
}

function isRlsPolicies(guard: GuardInfo): boolean {
  return guard.provider === 'Supabase' && guard.how === 'config' && /^RLS · \d/.test(guard.name);
}

/**
 * Supabase's `verify_jwt`: before an edge function runs, the platform asks for a JWT
 * signed by the project. The project's public anon key is such a JWT, and it ships in
 * the app's browser code, so this lets any stranger through. It is not a check on who
 * is calling — only the function's own code can be.
 */
function isPlatformJwt(guard: GuardInfo): boolean {
  return guard.provider === 'Supabase' && guard.how === 'config' && /^JWT verified by the platform/.test(guard.name);
}

/**
 * Whether a door gets an access verdict at all: a door a stranger can knock on.
 *
 * Web routes, server actions, live connections and webhooks do. Schedules, queues,
 * the settings bundle and command-line entry points do not, because nobody outside can
 * call them. A webhook whose sender's signature is checked is left out of the
 * unprotected count elsewhere, but still gets a verdict here, so it can be shown as
 * open on purpose.
 */
export function hasAccessQuestion(meta: EndpointMeta): boolean {
  return isAuthRelevant(meta) || (meta.endpointKind === 'webhook' && meta.verified === true);
}

/**
 * Whether a guard on a door is real evidence that a stranger is turned away — the
 * stop-the-caller rule — rather than a name that sounds like a check or a call that
 * only reads who is signed in.
 *
 * Used for every door's verdict. A refusal found in the code, or a known library's
 * check, counts. A session read (`getSession()` and carrying on), a name match,
 * Supabase row-level security whose policies have not been read (`USING (true)` is a
 * policy too), and Supabase's platform key check (which the public key passes) never
 * count. Older detectors that report checks in their framework's own vocabulary still
 * count, except the ones that only read the session.
 */
export function guardRefuses(guard: GuardInfo): boolean {
  if (guard.basis === 'refusal' || guard.basis === 'library') return true;
  // A policy count never proves a check. PostgREST verdicts read the operation's table rule.
  if (isRlsPolicies(guard)) return false;
  if (isPlatformJwt(guard)) return false;
  if (guard.basis === 'session-read' || guard.basis === 'name') return false;
  // Older detectors (decorators, other languages) report checks by their framework's own
  // vocabulary. Those stand — except the ones that only read the session.
  return !SESSION_READERS.test(guard.name);
}

/**
 * The verdict for every door in the atlas, keyed by node id. Doors that are not about
 * access (crons, queues, the env bundle) are absent.
 *
 * Runs once per analysis, after every door, check and effect is known. When the gate
 * says App Atlas could not read how the app registers routes, no door may be red:
 * a would-be "open" becomes "couldn't tell", with the gate's reason, because a door we
 * cannot place in an app we cannot read is not one we can follow to the end.
 */
export function computeAccess(
  nodes: AtlasNode[],
  edges: AtlasEdge[],
  options: { intent?: IntentFile | null; gate?: AccessGate } = {},
): Map<string, DoorAccess> {
  const out = new Map<string, DoorAccess>();
  const tableRules = new Map(nodes.filter((node) => node.kind === 'type' && node.meta.tableRules)
    .map((node) => [node.name, node.meta.tableRules as TableRules]));
  const effects = effectFinder(nodes, edges);
  for (const node of nodes) {
    if (node.kind !== 'endpoint') continue;
    const meta = node.meta as unknown as EndpointMeta;
    if (!hasAccessQuestion(meta)) continue;
    let access = decide(node, meta, options.intent ?? null, effects, tableRules);
    // The owner says a function is a check; App Atlas read it and found no refusal. Its
    // reading has limits (a refusal two calls down), so that disagreement is "couldn't
    // tell", never red on the strength of App Atlas over-ruling the owner.
    const disputed = access.verdict === 'open'
      ? options.intent?.guards.find((name) => (meta.firstCalls ?? []).some((call) => sameName(call, name)) && rejectedGuard(name, meta) === 'not-refusing')
      : undefined;
    if (disputed) {
      access = {
        verdict: 'unknown',
        reason: `${options.intent!.path} says ${disputed} is a check, but App Atlas read it and found no place where it turns a caller away — couldn't tell`,
        receipt: access.receipt,
        source: 'code',
        ...(access.effect ? { effect: access.effect } : {}),
      };
    }
    // No safety headline means no red either: a door we cannot place in an app we
    // cannot read is not one we can follow to the end.
    if (options.gate && !options.gate.readable && access.verdict === 'open') {
      access = {
        verdict: 'unknown',
        reason: options.gate.reason ?? "I can't read how this app registers routes yet",
        receipt: access.receipt,
        source: 'code',
        ...(access.effect ? { effect: access.effect } : {}),
      };
    }
    out.set(node.id, access);
  }
  return out;
}

/**
 * Counts how many doors got each verdict, for the summary line and the headline.
 * Leaves out doors only the test suite declares, and also counts the two caveats the
 * headline mentions: checks recognised by pattern rather than read, and doors where a
 * middleware reads who is calling but refuses nobody.
 */
export function tallyAccess(nodes: AtlasNode[]): AccessCounts {
  const counts: AccessCounts = { checked: 0, intendedOpen: 0, unknown: 0, open: 0 };
  for (const node of nodes) {
    if (node.kind !== 'endpoint') continue;
    const meta = node.meta as unknown as EndpointMeta;
    if (!meta.access || meta.declaredInTest) continue;
    if (meta.access.verdict === 'checked') {
      counts.checked++;
      if (meta.access.matched) counts.matched = (counts.matched ?? 0) + 1;
    }
    else if (meta.access.verdict === 'intended-open') counts.intendedOpen++;
    else if (meta.access.verdict === 'open') counts.open++;
    else {
      counts.unknown++;
      if (meta.identityOnly) counts.identityOnly = (counts.identityOnly ?? 0) + 1;
    }
  }
  return counts;
}

// ---------------------------------------------------------------------------
// One door
// ---------------------------------------------------------------------------

function site(path: string | null, line: number | null, snippet?: string): CodeSite {
  return { path: path ?? '', line: line ?? 1, nodeId: null, ...(snippet ? { snippet } : {}) };
}

function where(s: CodeSite | undefined): string {
  return s && s.path ? `${s.path}:${s.line}` : 'an unknown place';
}

function doorLabel(meta: EndpointMeta, node: AtlasNode): string {
  if (meta.method && meta.route && meta.method !== 'PAGE') return `${meta.method} ${meta.route}`;
  return meta.route ?? node.name;
}

function decide(
  node: AtlasNode,
  meta: EndpointMeta,
  intent: IntentFile | null,
  effects: (node: AtlasNode) => Effect | null,
  tableRules: Map<string, TableRules>,
): DoorAccess {
  const doorSite = meta.sites[0];

  if (meta.declaredInTest) {
    return {
      verdict: 'unknown',
      reason: 'declared by the test suite — nobody outside a test run can knock on this',
      receipt: doorSite ? [doorSite] : [],
      source: 'code',
    };
  }

  if (meta.framework === 'Supabase Edge Function') {
    const declared = intent ? intendedFor(meta, intent) : null;
    const paid = meta.supabaseFunction?.effects.find((effect) => effect.kind === 'paid');
    return declared
      ? {
          verdict: 'intended-open', reason: declared, receipt: doorSite ? [doorSite] : [], source: 'intent-file',
          ...(paid ? { effect: { kind: 'paid' as const, target: paid.target }, receipt: doorSite ? [doorSite, paid.site] : [paid.site] } : {}),
        }
      : supabaseFunctionAccess(meta);
  }

  if (meta.framework === 'Supabase PostgREST') {
    const table = meta.route?.slice('/rest/v1/'.length) ?? '';
    return postgrestAccess(table, meta.method, tableRules.get(table));
  }

  const refusing = meta.guards.filter(guardRefuses);
  const onlyInHandler = refusing.length > 0 && refusing.every((g) => HANDLER_REFUSAL.test(g.name));
  const convention = conventionFor(meta);

  // A sign-in door answers a wrong password with a 401. That is the door working, not a
  // check on who may use it — so a refusal written in its own handler does not outrank
  // what the door is for.
  if (refusing.length > 0 && !(onlyInHandler && convention?.kind === 'sign-in')) {
    // A named check (requirePerson, the app-wide hook) says more to a reader than the
    // handler's own 403, which is often about *which* signed-in user may do this.
    const ranked = [...refusing].sort((a, b) => Number(HANDLER_REFUSAL.test(a.name)) - Number(HANDLER_REFUSAL.test(b.name)));
    const best = ranked.find((g) => g.refusal) ?? ranked[0];
    const refusal = best.refusal ?? site(best.path, best.line);
    const receipt = [refusal];
    if (best.path && (best.path !== refusal.path || best.line !== refusal.line)) receipt.push(site(best.path, best.line));
    return {
      verdict: 'checked',
      reason: `${best.name} turns away a caller without a valid sign-in or token (${where(refusal)})`,
      receipt,
      source: 'code',
      check: best.name,
      ...(best.basis === undefined && best.confidence !== 'certain' ? { matched: true } : {}),
    };
  }

  if (meta.allowListed) {
    return {
      verdict: 'intended-open',
      reason: `the app-wide check${meta.allowListed.check === 'an app-wide check' ? '' : ` (${meta.allowListed.check})`} lets this path through by name, at ${where(meta.allowListed)}`,
      receipt: [site(meta.allowListed.path, meta.allowListed.line)],
      source: 'code',
    };
  }

  const cookieSession = meta.guards.find((g) => g.basis === 'session-read' && g.refusal);

  // atlas.json: a check the project names, called first in this handler — unless it is a
  // session read or code App Atlas read and saw let callers through (`rejectedGuard`).
  const named = !cookieSession && intent?.guards.find((name) =>
    (meta.firstCalls ?? []).some((call) => sameName(call, name)) && !rejectedGuard(name, meta));
  if (named) {
    return {
      verdict: 'checked',
      reason: `${named} is called first, and ${intent!.path} says it is a check`,
      receipt: doorSite ? [doorSite] : [],
      source: 'intent-file',
      check: named,
    };
  }

  const declared = intent ? intendedFor(meta, intent) : null;
  if (declared) {
    // Open on purpose is the owner's call about who may come in. It says nothing about
    // the bill, so a paid call behind the door is still recorded for the Report to raise.
    const effect = effects(node);
    return {
      verdict: 'intended-open', reason: declared, receipt: doorSite ? [doorSite] : [], source: 'intent-file',
      ...(effect?.paid ? { effect: { kind: 'paid' as const, target: effect.target }, receipt: doorSite ? [doorSite, effect.site] : [effect.site] } : {}),
    };
  }

  if (cookieSession?.refusal) {
    return {
      verdict: 'unknown',
      reason: 'this door uses the sign-in session from the request cookie without verifying who is calling',
      receipt: [site(cookieSession.path, cookieSession.line, 'auth.getSession()'), cookieSession.refusal],
      source: 'code',
    };
  }

  if (meta.endpointKind === 'webhook' && meta.verified) {
    return {
      verdict: 'intended-open',
      reason: "a webhook that checks the sender's signature — the signature is its lock",
      receipt: doorSite ? [doorSite] : [],
      source: 'convention',
    };
  }

  const open = meta.open;
  if (open?.kind === 'unreadable' || open?.kind === 'unlinked' || open?.kind === 'generated') {
    return { verdict: 'unknown', reason: open.because ?? 'App Atlas could not follow this door', receipt: doorSite ? [doorSite] : [], source: 'code' };
  }
  if (open?.kind === 'auth-mount') {
    return { verdict: 'intended-open', reason: open.because ?? 'the door people sign in through', receipt: doorSite ? [doorSite] : [], source: 'convention' };
  }
  if (open?.kind === 'declared-public') {
    return { verdict: 'intended-open', reason: open.because ?? 'the code marks it open on purpose', receipt: doorSite ? [doorSite] : [], source: 'code' };
  }
  if (convention) {
    const receipt = [...(doorSite ? [doorSite] : []), ...(convention.site ? [convention.site] : [])];
    return { verdict: 'intended-open', reason: convention.reason, receipt, source: 'convention' };
  }

  // A door whose whole reply is fixed text carries nothing private, whatever stands in
  // front of it — so an unclear step in front does not make it a question.
  if (meta.handlerFacts?.fixedReply && meta.handlerFacts.input === 'none' && isRead(meta)) {
    return {
      verdict: 'intended-open',
      reason: 'answers everyone with the same fixed reply, and reads nothing stored',
      receipt: doorSite ? [doorSite] : [],
      source: 'convention',
    };
  }

  if (meta.gateUnclear) {
    return {
      verdict: 'unknown',
      reason: meta.gateUnclear.unread
        ? `${meta.gateUnclear.check} runs in front of it (${where(meta.gateUnclear)}) and can answer a request by itself, and App Atlas couldn't read whether it turns strangers away`
        : `an app-wide check (${meta.gateUnclear.check}, ${where(meta.gateUnclear)}) lets some requests through on a condition App Atlas couldn't read`,
      receipt: [site(meta.gateUnclear.path, meta.gateUnclear.line)],
      source: 'code',
    };
  }

  const reader = meta.guards.find((g) => !guardRefuses(g));
  if (meta.nextMetadata) {
    const metadataEffect = meta.nextMetadata === 'function' ? effects(node) : null;
    if (reader || meta.identityOnly || meta.writes || metadataEffect) {
      return {
        verdict: 'unknown',
        reason: 'the metadata route uses identity or data, so App Atlas could not tell whether it is public',
        receipt: [doorSite, metadataEffect?.site].filter((at): at is CodeSite => Boolean(at)),
        source: 'code',
      };
    }
    return { verdict: 'intended-open', reason: 'Next.js serves this metadata for crawlers, browser tabs or link previews',
      receipt: doorSite ? [doorSite] : [], source: 'convention' };
  }
  if (meta.method === 'PAGE' && !meta.writes) {
    if (reader) {
      return {
        verdict: 'unknown',
        reason: `the page reads who is signed in (${reader.name}) but shows itself to everyone — couldn't tell whether anything private is on it`,
        receipt: doorSite ? [doorSite] : [],
        source: 'code',
      };
    }
    const effect = effects(node);
    if (effect?.reads) {
      return {
        verdict: 'unknown',
        reason: `a page anyone can open that reads ${effect.target} — couldn't tell whether that data is private`,
        receipt: doorSite ? [doorSite, effect.site] : [effect.site],
        source: 'code',
        effect: { kind: 'read', target: effect.target },
      };
    }
    return {
      verdict: 'intended-open',
      reason: 'a page that shows everyone the same thing and reads no stored data App Atlas can see',
      receipt: doorSite ? [doorSite] : [],
      source: 'convention',
    };
  }

  return openOrUnknown(node, meta, reader, effects);
}

/**
 * A door that only answers questions. A fixed reply from a `POST` or `DELETE` is more
 * likely a stub whose real work happens somewhere App Atlas didn't see.
 */
function isRead(meta: EndpointMeta): boolean {
  return meta.method === 'GET' || meta.method === 'HEAD';
}

/**
 * The last step: nothing on the path refuses a stranger. Red only with the stranger
 * sentence; otherwise "couldn't tell", saying which part of the walk was missing.
 *
 * Since Week 2 inline handlers are followed on their own, so this is where most red doors
 * are decided. On top of the walk it reads what the analyzer learned about the handler:
 * a user id from the request reaching the database turns "write to the database" into
 * "write to favorite for any user id they choose"; a read with no such id is couldn't tell
 * (the data may be public); a rate limiter in front of a paid service is named, and a
 * free-trial-tight one keeps the door from red; a `GET` whose whole reply is fixed text is
 * open on purpose.
 */
function openOrUnknown(
  node: AtlasNode,
  meta: EndpointMeta,
  reader: GuardInfo | undefined,
  effects: (node: AtlasNode) => Effect | null,
): DoorAccess {
  const doorSite = meta.sites[0];
  const receipt = doorSite ? [doorSite] : [];
  // A user id from the request that reaches the database is worth saying even when the
  // rest can't be proven: it is the shape where one user reaches another's records.
  const owner = meta.handlerFacts?.owner;
  const ownerNote = owner
    ? `. It also takes a user id from the request (${owner.name}) and uses it to ${owner.writes ? 'change' : 'read'} ${owner.table ?? 'stored data'} (${where(owner.site)}), and App Atlas couldn't see anything check that id is the caller's own`
    : '';
  // The owner shape is the one effect known before the walk below: the id from the request
  // reaches a store. A walk that finds more replaces it.
  const ownerEffect: DoorEffect | undefined = owner
    ? { kind: owner.writes ? 'write' : 'read', target: owner.table ?? 'stored data', anyUserId: true }
    : undefined;
  const unknown = (reason: string, extra: { effect?: DoorEffect; unreadCheck?: string } = {}): DoorAccess => {
    const effect = extra.effect ?? ownerEffect;
    return {
      verdict: 'unknown',
      reason: reason + ownerNote,
      receipt: owner ? [...receipt, owner.site] : receipt,
      source: 'code',
      ...(effect ? { effect } : {}),
      ...(extra.unreadCheck ? { unreadCheck: extra.unreadCheck } : {}),
    };
  };

  if (meta.identityOnly) {
    return unknown(`${meta.identityOnly} runs in front of it and reads who is calling, but turns nobody away — couldn't tell whether anything further in does`);
  }
  if (reader) {
    return unknown(
      reader.basis === 'name'
        ? `calls ${reader.name}, which is named like a check, but App Atlas couldn't read it to see whether it turns anyone away`
        : `reads who is signed in (${reader.name}) but never turns a signed-out caller away that App Atlas could see`,
      reader.basis === 'name' ? { unreadCheck: reader.name } : {},
    );
  }
  if (!OPEN_CAPABLE.has(meta.framework)) {
    return unknown(`nothing found turns a stranger away, but App Atlas doesn't read ${meta.framework} routing closely enough yet to say the door is open`);
  }
  // Something check-like is called first and nothing showed it refusing — a package App
  // Atlas couldn't read, or a helper it couldn't follow. Not proof of an open door.
  const suspect = (meta.firstCalls ?? []).find((call) => CHECK_LIKE.test(call.split('.').pop() ?? call));
  if (suspect) {
    return unknown(`calls ${suspect} first, and App Atlas couldn't follow it far enough to tell whether it turns strangers away`, { unreadCheck: suspect });
  }
  if (meta.handlerIsScope) {
    return unknown("nothing in the handler turns a stranger away, but App Atlas couldn't follow the handler on its own to see what it does");
  }
  const effect = effects(node);
  if (!effect) {
    // `GET /` answering "Hello" to everyone: nothing in it can differ from one caller to
    // the next, so there is nothing a stranger could get that anyone else couldn't.
    if (meta.handlerFacts?.fixedReply && meta.handlerFacts.input === 'none' && isRead(meta)) {
      return {
        verdict: 'intended-open',
        reason: 'answers everyone with the same fixed reply, and reads nothing stored',
        receipt,
        source: 'convention',
      };
    }
    return unknown("nothing found turns a stranger away, but App Atlas didn't see it change data, read a store or call a paid service");
  }
  const door = doorLabel(meta, node);
  const found: DoorEffect = { kind: effect.paid ? 'paid' : effect.reads ? 'read' : 'write', target: effect.target };
  // A rate limiter in front of a paid service bounds the bill, not who gets in. A tight
  // one — a handful of calls per visitor per day — is a free trial somebody chose, and
  // whether it is enough is the owner's call, not something App Atlas can prove.
  let limitNote = '';
  if (effect.paid && meta.limits?.length) {
    const unread = meta.limits.find((l) => l.perDay === null);
    if (unread) {
      return unknown(`anyone can make it call ${effect.target}, but a rate limit (${unread.name}, ${where(unread.site)}) stands in front of it and App Atlas couldn't read how tight it is`, { effect: found });
    }
    const tightest = [...meta.limits].sort((a, b) => (a.perDay ?? 0) - (b.perDay ?? 0))[0];
    if ((tightest.perDay ?? 0) <= TRIAL_CALLS_PER_DAY) {
      return unknown(
        `anyone can make it call ${effect.target}, but only ${tightest.perDay} ${tightest.perDay === 1 ? 'time' : 'times'} a day per visitor ` +
          `(${tightest.name}, ${where(tightest.site)}) — that looks like a free trial on purpose; couldn't tell whether the limit is enough`,
        { effect: found },
      );
    }
    limitNote = `. Only a rate limit stands in the way (${tightest.name}: about ${tightest.perDay} calls a day per visitor, ${where(tightest.site)}), and a caller with more than one address gets around it`;
  }
  // Reading is not a problem by itself: a help page, a menu or a product list is meant to be
  // read by anyone, and "anyone can read the guides" would be a false alarm. Red needs the
  // read to be pointed at somebody — a user id the caller chose picks whose rows come back.
  if (effect.reads && !effect.paid && !(owner && !owner.writes)) {
    return unknown(
      `anyone can ${meta.method === 'PAGE' ? 'open' : 'send'} ${door} and it will read ${effect.target} (${where(effect.site)}) — couldn't tell whether that data is meant to be public`,
      // A write the owner id reaches is the more serious shape, and the one the note names.
      { effect: ownerEffect ?? found },
    );
  }
  // The favorites shape: the user id comes from the request, so the stranger picks whose
  // records are read or changed. Said only when the id reaches the same kind of effect the
  // walk found (a write for a write, a read for a read).
  const chosen = owner && !effect.paid && owner.writes === !effect.reads ? owner : null;
  const action = chosen
    ? `${chosen.writes ? 'write to' : 'read'} ${chosen.table ?? effect.target} for any user id they choose`
    : effect.reads ? `read ${effect.target}` : effect.paid ? `call ${effect.target}` : `write to ${effect.target}`;
  const end = chosen ? chosen.site : effect.site;
  const knock =
    meta.method === 'PAGE'
      ? `open the page ${door}`
      : meta.endpointKind === 'server-action'
        ? `call the server action ${door}`
        : `send ${door}`;
  return {
    verdict: 'open',
    reason:
      `anyone can ${knock} and it will ${action}. ` +
      `App Atlas followed the code from ${where(doorSite)} to ${where(end)} and nothing stops them${limitNote}`,
    receipt: doorSite ? [doorSite, end] : [end],
    source: 'code',
    effect: chosen
      ? { kind: chosen.writes ? 'write' : 'read', target: chosen.table ?? effect.target, anyUserId: true }
      : found,
  };
}

// ---------------------------------------------------------------------------
// Conventions: doors that are public by their nature
// ---------------------------------------------------------------------------

interface Convention {
  kind: 'sign-in' | 'health' | 'token-link' | 'whoami';
  reason: string;
  /** The line that shows it, when there is one beyond the door itself. */
  site?: CodeSite;
}

/** Words that mean signing in wherever they appear as the last segment. */
const SIGN_IN_LAST = /^(log-?in|sign-?in|signin|sign-?up|signup|forgot-?password|reset-?password|password-?reset|magic-?link)$/i;
const SIGN_OUT_LAST = /^(log-?out|sign-?out|signout)$/i;
/**
 * Words that mean a sign-in step only under an auth segment, or at the top of the API:
 * `/api/auth/refresh` and `/register` are; `/api/feeds/refresh` and
 * `/api/devices/register` are not.
 */
const AUTH_STEP_LAST = /^(register|refresh|refresh-?token|verify|verify-?email|start|token|confirm|code|callback|exchange|otp)$/i;
const AUTH_SEGMENT = /^(auth|oauth|sso)$/i;
const HEALTH = /^\/(api\/)?(v\d+\/)?(health|healthz|healthcheck|health-check|ping|ready|readyz|livez|live|alive|status|version)$/i;
const TOKEN_PARAM = /^(token|magic[-_]?token|magic[-_]?link|otp|nonce|invite[-_]?token|login[-_]?token)$/i;
/** The addresses a signed-in app asks "who am I?" at. */
const WHOAMI_LAST = /^(me|session|whoami|who-?am-?i|current-?user|current-?session|get-?session)$/i;

function segmentsOf(route: string): string[] {
  return route.split('/').filter(Boolean);
}

function paramName(segment: string): string | null {
  const m = /^(?::(\w+)|\[(\w+)\]|\{(\w+)\})$/.exec(segment);
  return m ? (m[1] ?? m[2] ?? m[3]) : null;
}

/**
 * Whether a door is public by its nature, read from its address: signing in, up or out,
 * a health check, or a link that carries its own one-time token. Each comes with the
 * plain reason a reader is shown.
 *
 * Two also need the handler to have been read (`handlerFacts`), because the address alone
 * would excuse too much: `GET /me` (or `/session`, `/whoami`) only when all it answers with
 * is the caller's own sign-in and it reads nothing from the address, query or body; and a
 * catch-all under `/auth` only when its whole handler hands the request to the sign-in
 * library (`auth.handler(c.req.raw)`).
 */
export function conventionFor(meta: EndpointMeta): Convention | null {
  const route = meta.route;
  if (!route || !route.startsWith('/')) return null;
  const segments = segmentsOf(route);
  const last = segments[segments.length - 1] ?? '';
  const read = !meta.method || ['GET', 'HEAD', 'ANY'].includes(meta.method);

  if (SIGN_OUT_LAST.test(last)) {
    return { kind: 'sign-in', reason: "signing out — it only ends the caller's own session" };
  }
  const head = segments.slice(0, -1).filter((s) => !/^(api|v\d+)$/i.test(s));
  const authStep = AUTH_STEP_LAST.test(last) && (head.some((s) => AUTH_SEGMENT.test(s)) || (head.length === 0 && /^(register|refresh|verify-?email)$/i.test(last)));
  if (SIGN_IN_LAST.test(last) || authStep) {
    return { kind: 'sign-in', reason: 'part of signing in — it has to work for someone who is not signed in yet' };
  }
  // `app.on(['GET', 'POST'], '/api/auth/*', (c) => auth.handler(c.req.raw))`: a catch-all
  // under an auth segment whose whole handler hands the request to the sign-in library.
  if (/^\*+$/.test(last) && head.some((s) => AUTH_SEGMENT.test(s)) && meta.handlerFacts?.handsOff) {
    return {
      kind: 'sign-in',
      reason: `the sign-in library's own address (${meta.handlerFacts.handsOff}) — it has to work for someone who is not signed in yet`,
    };
  }
  if (read && HEALTH.test(route)) {
    return { kind: 'health', reason: 'a health check — it only says whether the app is up' };
  }
  // `GET /me`: reads the caller's own sign-in and hands it back to that caller, or null.
  // Only when the handler was read and that is *all* it answers with — nothing from the
  // address, the query or the body, so it can never be pointed at somebody else.
  if (read && WHOAMI_LAST.test(last) && meta.handlerFacts?.selfOnly && meta.handlerFacts.input === 'none') {
    return { kind: 'whoami', reason: 'tells a visitor who they are signed in as, and nothing else', site: meta.handlerFacts.selfOnly };
  }
  const param = paramName(last);
  if (read && param && TOKEN_PARAM.test(param)) {
    return {
      kind: 'token-link',
      reason: 'a link that carries its own one-time token, like an emailed sign-in link — the token is the key',
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// atlas.json
// ---------------------------------------------------------------------------

function sameName(call: string, name: string): boolean {
  return call === name || call.endsWith(`.${name}`);
}

/**
 * Writes an address in one standard form, so the spellings different frameworks use
 * for the same thing compare equal: `/api/e/[token]`, `/api/e/{token}` and
 * `/api/e/:token` are one address. Every placeholder becomes `:param`, and a trailing
 * slash is dropped.
 */
export function normalizeRoute(route: string): string {
  return (
    route
      .split('/')
      .map((segment) => (paramName(segment) !== null ? ':param' : segment))
      .join('/')
      .replace(/\/+$/, '') || '/'
  );
}

/**
 * Whether an `atlas.json` entry names this door. An entry is an address, optionally
 * with a method in front (`POST /api/feedback`); without a method it covers every
 * method. A `*` at the end covers that address and everything below it, and
 * placeholders match whatever the framework calls them.
 */
export function patternMatches(pattern: string, meta: EndpointMeta): boolean {
  const trimmed = pattern.trim();
  const space = trimmed.indexOf(' ');
  const method = space > 0 ? trimmed.slice(0, space).toUpperCase() : null;
  const path = space > 0 ? trimmed.slice(space + 1).trim() : trimmed;
  if (method && method !== 'ANY' && meta.method && method !== meta.method.toUpperCase()) return false;
  if (!meta.route) return false;
  const route = normalizeRoute(meta.route);
  if (path.endsWith('*')) {
    const head = normalizeRoute(path.replace(/\/?\*+$/, ''));
    return route === head || route.startsWith(head === '/' ? '/' : `${head}/`);
  }
  return normalizeRoute(path) === route;
}

function intendedFor(meta: EndpointMeta, intent: IntentFile): string | null {
  for (const [pattern, reason] of Object.entries(intent.intended)) {
    if (patternMatches(pattern, meta)) return `${reason} (${intent.path})`;
  }
  const pattern = intent.public.find((p) => patternMatches(p, meta));
  return pattern ? `declared public in ${intent.path} (${pattern})` : null;
}

// ---------------------------------------------------------------------------
// What a door does: the "real effect" half of the stranger sentence
// ---------------------------------------------------------------------------

interface Effect {
  /** The store or service, as a reader would name it. */
  target: string;
  site: CodeSite;
  reads: boolean;
  paid: boolean;
}

/**
 * For a door, the first thing its handler does that matters: write to a store, read
 * one, or call a paid service — looked for in the handler and the functions it calls,
 * two hops deep. Only from a handler pinned down to a function of its own.
 */
function effectFinder(nodes: AtlasNode[], edges: AtlasEdge[]): (node: AtlasNode) => Effect | null {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const handlers = new Map<string, string[]>();
  const calls = new Map<string, string[]>();
  const flows = new Map<string, AtlasEdge[]>();
  for (const edge of edges) {
    const bucket =
      edge.kind === 'exposed-by' ? handlers : edge.kind === 'references' ? calls : null;
    if (bucket) {
      const list = bucket.get(edge.fromId);
      if (list) list.push(edge.toId);
      else bucket.set(edge.fromId, [edge.toId]);
    } else if (edge.kind === 'reads-from' || edge.kind === 'writes-to') {
      const list = flows.get(edge.fromId);
      if (list) list.push(edge);
      else flows.set(edge.fromId, [edge]);
    }
  }

  const effectOf = (fnId: string): Effect | null => {
    let best: Effect | null = null;
    for (const edge of flows.get(fnId) ?? []) {
      const target = byId.get(edge.toId);
      if (!target) continue;
      const fn = byId.get(fnId);
      // The line that does it, when the store or service recorded one in this function;
      // the function's own first line otherwise.
      const sites = ((target.meta as { sites?: CodeSite[] }).sites ?? []).filter((s) => s.nodeId === fnId);
      // `drizzle(c.env.DB)` only opens the connection; the line after it is the one that
      // reads or writes, and it is the line a reader should be sent to.
      const at = sites.find((s) => !CLIENT_SETUP.test(s.snippet ?? '')) ?? sites[0] ?? site(fn?.path ?? null, fn?.startLine ?? null);
      const name = /^(database|db|the database)$/i.test(target.name) ? 'the database' : target.name;
      if (target.kind === 'store') {
        const effect = { target: name, site: at, reads: edge.kind === 'reads-from', paid: false };
        if (!effect.reads) return effect;
        best ??= effect;
      } else if (target.kind === 'service') {
        const category = (target.meta as unknown as ServiceMeta).category;
        if (PAID_CATEGORIES.has(category)) return { target: name, site: at, reads: false, paid: true };
      }
    }
    return best;
  };

  return (door) => {
    const start = (handlers.get(door.id) ?? []).filter((id) => {
      const fn = byId.get(id);
      return fn !== undefined && fn.kind !== 'file' && fn.kind !== 'module';
    });
    let frontier = start;
    const seen = new Set<string>(start);
    let readOnly: Effect | null = null;
    for (let hop = 0; hop <= 2 && frontier.length > 0; hop++) {
      const next: string[] = [];
      for (const id of frontier) {
        const effect = effectOf(id);
        if (effect && !effect.reads) return effect;
        readOnly ??= effect;
        for (const callee of calls.get(id) ?? []) {
          if (seen.has(callee)) continue;
          const target = byId.get(callee);
          if (!target || target.kind === 'file' || target.kind === 'module') continue;
          seen.add(callee);
          next.push(callee);
        }
      }
      frontier = next;
    }
    return readOnly;
  };
}

// ---------------------------------------------------------------------------
// The verdict gate: whether a safety headline can be given at all
// ---------------------------------------------------------------------------

/** Server frameworks whose routes are registered by calls App Atlas reads. */
const CALL_ROUTED = ['Express', 'Fastify', 'Hono', 'Koa'];

/**
 * What the verdict gate needs to know about the project beyond the doors it found:
 * which frameworks it declares, which of those App Atlas has no route reader for, and
 * how many route registrations it saw but could not read the address of.
 */
export interface GateFacts {
  /** Frameworks the project declares, as named on the map. */
  frameworks: string[];
  /** Declared frameworks with no route reader at all. */
  unreadFrameworks?: string[];
  /** Route registrations whose address could not be read. */
  unreadRoutes: number;
  /** The first of those, for the sentence. */
  firstUnreadRoute?: CodeSite | null;
  /** Unread registrations grouped by framework, so other routers cannot hide them. */
  unreadByFramework?: ReadonlyMap<string, { count: number; first: CodeSite }>;
}

/**
 * Whether App Atlas read enough of how this app registers routes to give a safety
 * headline. Compares unresolved registrations to known addresses in the same router
 * family. With no address evidence, the sparse-router check also catches large
 * projects whose registration style prevented the detector from even seeing the calls.
 * Closed means the app gets no count headline, and no door is red.
 *
 * Runs once per analysis, before the verdicts. It exists because a count of "0 open"
 * from an app whose routes were mostly missed would describe only what was missed — a
 * false green at the scale of the whole app, which is the worst thing this tool can say.
 */
export function accessGateFor(nodes: AtlasNode[], facts: GateFacts): AccessGate {
  const routes = new Map<string, number>();
  let read = 0;
  let fileRoutes = 0;
  let codeFiles = 0;
  for (const node of nodes) {
    if (node.kind === 'file' && node.zone !== 'test' && node.zone !== 'config' && /^(typescript|javascript)$/.test(node.language ?? '')) {
      codeFiles++;
    }
    if (node.kind !== 'endpoint') continue;
    const meta = node.meta as unknown as EndpointMeta;
    if (meta.endpointKind !== 'http-route' || meta.declaredInTest || !meta.route?.startsWith('/')) continue;
    read++;
    if (['Next.js', 'Next.js App Router', 'SvelteKit', 'Remix'].includes(meta.framework)) fileRoutes++;
    // Pages and metadata are public addresses, but do not show that call-based
    // route registration was understood.
    if (meta.method === 'PAGE' || meta.nextMetadata) continue;
    routes.set(meta.framework, (routes.get(meta.framework) ?? 0) + 1);
  }

  const mostlyUnread = [...facts.unreadByFramework ?? []]
    .find(([framework, group]) => group.count >= (routes.get(framework) ?? 0))?.[1];
  const globalUnread = !facts.unreadByFramework && facts.unreadRoutes > 0 && facts.unreadRoutes >= read
    ? { count: facts.unreadRoutes, first: facts.firstUnreadRoute } : null;
  const unread = mostlyUnread ?? globalUnread;
  if (unread) {
    const at = unread.first ? ` (the first is at ${where(unread.first)})` : '';
    return {
      readable: false,
      reason:
        `I can't read how this app registers routes yet: ${unread.count} ` +
        `${unread.count === 1 ? 'registration uses an address' : 'registrations use addresses'} App Atlas couldn't follow${at}`,
    };
  }
  for (const framework of CALL_ROUTED) {
    if (!facts.frameworks.includes(framework)) continue;
    const count = routes.get(framework) ?? 0;
    if (fileRoutes === 0 && ((count === 0 && codeFiles >= 25) ||
        (count > 0 && count <= 2 && codeFiles >= 40))) {
      return {
        readable: false,
        reason:
          `I found ${framework} and ${count === 0 ? 'no routes' : `only ${count} ${count === 1 ? 'route' : 'routes'}`} in ${codeFiles} files, ` +
          "so I can't read how this app registers routes yet",
      };
    }
  }
  const unreadFrameworks = facts.unreadFrameworks ?? [];
  if (unreadFrameworks.length > 0 && read === 0) {
    return {
      readable: false,
      reason: `this project uses ${unreadFrameworks.join(', ')}, whose routes App Atlas doesn't read yet`,
    };
  }
  return { readable: true, reason: null };
}
