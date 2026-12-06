/** @fileoverview Reads PostgreSQL policy conditions and explains what browser roles can do with them. */
import { TABLE_OPERATIONS, type TableOperation, type TableRule, type TableRules } from '../model/tables.js';
import type { CodeSite } from '../model/types.js';
import type { SqlPolicy, SqlTable } from './sql.js';

type Predicate = 'all' | 'owner' | 'staff' | 'none' | 'unknown';
type BrowserRole = 'anon' | 'authenticated';

/** Reads the optional clauses in order. An unfamiliar clause leaves the policy uncertain. */
export function readPolicyClauses(text: string): Pick<SqlPolicy, 'command' | 'roles' | 'restrictive' | 'using' | 'check' | 'unread'> {
  let tail = text.trim();
  const take = (pattern: RegExp): string | undefined => {
    const match = pattern.exec(tail);
    if (match) tail = tail.slice(match[0].length).trimStart();
    return match?.[1];
  };
  const mode = take(/^AS\s+(PERMISSIVE|RESTRICTIVE)\b/i);
  const command = take(/^FOR\s+(ALL|SELECT|INSERT|UPDATE|DELETE)\b/i)?.toLowerCase() ?? 'all';
  const identifier = '"(?:[^"]|"")+"|[a-z_][\\w$]*';
  const roleList = take(new RegExp(`^TO\\s+((?:${identifier})(?:\\s*,\\s*(?:${identifier}))*)`, 'i'));
  const roles = roleList?.match(new RegExp(identifier, 'gi'))?.map((role) => role.startsWith('"')
    ? role.slice(1, -1).replace(/""/g, '"') : role.toLowerCase()) ?? ['public'];
  const condition = (keyword: RegExp): string | undefined => {
    if (!keyword.test(tail)) return undefined;
    const start = tail.indexOf('(');
    const end = closingParen(tail, start);
    if (end === -1) return undefined;
    const body = tail.slice(start + 1, end).trim();
    tail = tail.slice(end + 1).trimStart();
    return body;
  };
  const using = condition(/^USING\s*\(/i);
  const check = condition(/^WITH\s+CHECK\s*\(/i);
  return { command, roles, restrictive: mode?.toLowerCase() === 'restrictive', using, check, unread: tail.length > 0 };
}

function closingParen(text: string, start: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote && text[i + 1] === quote) i++;
      else if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i;
  }
  return -1;
}

function unwrap(raw: string): string {
  let text = raw.trim();
  while (text[0] === '(' && closingParen(text, 0) === text.length - 1) text = text.slice(1, -1).trim();
  return text;
}

function predicate(raw: string | undefined, role: BrowserRole, table: SqlTable): Predicate {
  if (raw === undefined) return 'all';
  const text = unwrap(raw);
  if (/^true$/i.test(text)) return 'all';
  if (/^false$/i.test(text)) return 'none';

  // Match the whole comparison. Looking for a substring would miss an additional
  // AND condition or an OR that grants more access than the owner comparison.
  const pair = text.split(/\s*=\s*/);
  if (pair.length !== 2) return 'unknown';
  const sides = pair.map(unwrap);
  const uid = sides.findIndex((side) => /^(?:select\s+)?auth\s*\.\s*uid\s*\(\s*\)$/i.test(side));
  if (uid >= 0) {
    const column = /^(?:(\w+)\s*\.\s*)?"?([\w]+)"?$/i.exec(sides[1 - uid]);
    const name = column?.[2];
    if (name && (!column[1] || column[1] === table.name.split('.').at(-1)) &&
      /^(?:user_?id|owner_?id|created_by|profile_id|id)$/i.test(name)) {
      return role === 'authenticated' ? 'owner' : 'none';
    }
  }
  const authRole = sides.findIndex((side) => /^(?:select\s+)?auth\s*\.\s*role\s*\(\s*\)$/i.test(side));
  if (authRole >= 0) {
    const target = /^'(anon|authenticated|service_role)'(?:\s*::\s*text)?$/.exec(sides[1 - authRole])?.[1];
    if (target) return target === role ? 'all' : 'none';
  }
  // Supabase sets app_metadata on the server. User-editable metadata or a
  // custom function whose body we haven't read can't establish a staff check.
  const staffClaim = sides.findIndex((side) => /^(?:select\s+)?auth\s*\.\s*jwt\s*\(\s*\)\s*->\s*'app_metadata'\s*->>\s*'role'$/i.test(side));
  if (staffClaim >= 0 && /^'(admin|staff)'(?:\s*::\s*text)?$/.test(sides[1 - staffClaim])) {
    return role === 'authenticated' ? 'staff' : 'none';
  }
  return 'unknown';
}

function either(left: Predicate, right: Predicate): Predicate {
  if (left === 'all' || right === 'all') return 'all';
  if (left === 'none') return right;
  if (right === 'none' || left === right && left !== 'owner') return left;
  // Two owner predicates can use different owner columns.
  return 'unknown';
}

function both(left: Predicate, right: Predicate): Predicate {
  if (left === 'none' || right === 'none') return 'none';
  if (left === 'all') return right;
  if (right === 'all') return left;
  return left === right ? left : 'unknown';
}

function roleAccess(policies: SqlPolicy[], role: BrowserRole, operation: TableOperation, table: SqlTable): Predicate {
  const applicable = policies.filter((policy) => policy.roles.some((name) => name === role || name === 'public'));
  const combine = (clause: 'using' | 'check'): Predicate => {
    let permit: Predicate = 'none';
    let restrict: Predicate = 'all';
    const seen = new Set<string | undefined>();
    for (const policy of applicable) {
      const raw = clause === 'check' ? policy.check ?? policy.using : policy.using;
      const result = predicate(raw, role, table);
      if (policy.restrictive) restrict = both(restrict, result);
      else if (!seen.has(raw)) {
        seen.add(raw);
        permit = either(permit, result);
      }
    }
    return both(permit, restrict);
  };
  if (operation === 'insert') return combine('check');
  if (operation !== 'update') return combine('using');
  const using = combine('using');
  const check = combine('check');
  if (using === 'none' || check === 'none') return 'none';
  // With only one side owner-bound, a caller can claim another user's row or
  // transfer an owned row to a different owner.
  return using === check ? using : 'unknown';
}

function at(path: string, line: number): CodeSite {
  return { path, line, nodeId: null };
}

function tableRule(table: SqlTable, operation: TableOperation): TableRule {
  const rls = table.rlsSite ?? at(table.path, table.line);
  if (!table.rlsEnabled) {
    // With no row rules, the table privileges are the whole answer: carry what the
    // migrations left each browser role, so nothing is claimed for a role that lost it.
    const held = table.privileges?.get(operation);
    const changed = held && (held.anon !== 'yes' || held.authenticated !== 'yes' || held.sites.length);
    const who = held && held.anon === 'no' && held.authenticated === 'no'
      ? 'the migrations leave row level security off, and revoke this from both browser roles'
      : held && (held.anon === 'unknown' || held.authenticated === 'unknown')
        ? "the migrations leave row level security off; couldn't tell which browser roles keep this table privilege"
        : 'the migrations leave row level security off; table grants decide who can use it';
    return {
      kind: 'no-rls', reason: who, receipt: [rls],
      ...(changed ? { privileges: { anon: held.anon, authenticated: held.authenticated }, privilegeReceipt: [...held.sites] } : {}),
    };
  }
  const policies = table.policies.filter((policy) => policy.command === 'all' || policy.command === operation);
  const receipt = [...new Map(policies.map(({ path, line }) => [`${path}:${line}`, at(path, line)])).values()];
  if (receipt.length === 0) receipt.push(rls);
  if (policies.some((policy) => policy.unread)) {
    return { kind: 'other', reason: 'App Atlas could not read one or more policy clauses', receipt };
  }
  const knownRoles = new Set(['public', 'anon', 'authenticated', 'service_role', 'postgres']);
  if (policies.some((policy) => policy.roles.some((role) => !knownRoles.has(role)))) {
    return { kind: 'other', reason: 'a policy names a database role whose membership is unknown', receipt };
  }
  if (table.revoked.has(operation)) {
    return { kind: 'other', reason: 'the migrations revoke a table permission for this operation', receipt: [table.revoked.get(operation)!, ...receipt] };
  }
  const anon = roleAccess(policies, 'anon', operation, table);
  const signedIn = roleAccess(policies, 'authenticated', operation, table);
  if (anon === 'all') {
    return { kind: operation === 'select' ? 'public-read' : 'public-write', reason: 'the policies allow the public browser role without a row condition', receipt };
  }
  if (signedIn === 'all' && anon === 'none') {
    return { kind: 'signed-in-all-rows', reason: 'the policies allow every row for signed-in users', receipt };
  }
  if (signedIn === 'owner' && anon === 'none') {
    return { kind: 'owner-only', reason: "the policies compare the signed-in user's identity to an owner column", receipt };
  }
  if (signedIn === 'staff' && anon === 'none') {
    return { kind: 'staff-only', reason: 'the rules check for a staff role set by the server', receipt };
  }
  if (signedIn === 'none' && anon === 'none') {
    return { kind: 'service-only', reason: 'row security has no policy that allows either browser role', receipt };
  }
  return { kind: 'other', reason: 'App Atlas could not establish the combined effect of the policy conditions', receipt };
}

/** Combines the surviving policies per operation. Restrictive policies narrow any grants. */
export function deriveTableRules(table: SqlTable): TableRules {
  return Object.fromEntries(TABLE_OPERATIONS.map((operation) => {
    const rule = tableRule(table, operation);
    const grants = table.grants.get(operation);
    return [operation, grants?.anon || grants?.authenticated ? { ...rule, grants } : rule];
  })) as TableRules;
}
