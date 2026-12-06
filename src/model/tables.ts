/** @fileoverview Explains who can read or change each table according to its row policies. */
import type { CodeSite, DoorAccess } from './types.js';

/** The four operations PostgreSQL policies can allow separately. */
export type TableOperation = 'select' | 'insert' | 'update' | 'delete';

/** The broadest audience and row access the migrations establish for one operation. */
export type TableRuleKind =
  | 'owner-only' | 'signed-in-all-rows' | 'public-read' | 'public-write'
  | 'no-rls' | 'service-only' | 'other';

/** A policy conclusion, with the migrations a reader can open to verify it. */
export interface TableRule {
  kind: TableRuleKind;
  reason: string;
  receipt: CodeSite[];
  /** Explicit permission to use this operation through the Data API. */
  grants?: { anon?: CodeSite; authenticated?: CodeSite };
  /**
   * With row security off (`no-rls`): whether each browser role still holds this table
   * privilege after the migrations' grants and revokes — `yes` (Supabase's default, or
   * granted again), `no` (revoked from it by name), `unknown`. Absent means nothing
   * changed the default, which is `yes` for both. The report claims access only for a
   * role that says `yes`.
   */
  privileges?: { anon: 'yes' | 'no' | 'unknown'; authenticated: 'yes' | 'no' | 'unknown' };
  /** The grants and revokes that set `privileges`, oldest first. */
  privilegeReceipt?: CodeSite[];
}

/** One conclusion per operation, even when a single policy applies to all four. */
export type TableRules = Record<TableOperation, TableRule>;

/** The order in which to show the four operations to a reader. */
export const TABLE_OPERATIONS: TableOperation[] = ['select', 'insert', 'update', 'delete'];

/** A mutation the row policies let a broad audience perform, ready to show with its receipt. */
export function broadTableWrite(table: string, operation: TableOperation, kind: TableRuleKind): string | null {
  if (operation === 'select' || (kind !== 'public-write' && kind !== 'signed-in-all-rows')) return null;
  const who = kind === 'public-write' ? "anyone with the app's public key" : 'any signed-in user';
  return operation === 'insert'
    ? `${who} can insert rows into ${table}`
    : `${who} can ${operation} every row in ${table}`;
}

/** A column a signed-in user can edit even though a database access check trusts it. */
export interface WritableEntitlement {
  column: string;
  check: string;
  receipt: CodeSite[];
}

/** Names the mutable entitlement and the database check that uses it. */
export function writableEntitlementLine(table: string, finding: WritableEntitlement): string {
  const locations = finding.receipt.map(({ path, line }) => `${path}:${line}`).join(', ');
  return `Signed-in users can change their own ${table}.${finding.column}, and the database uses it in ${finding.check} (${locations})`;
}

/** Converts row policies into the verdict for the HTTP operation PostgREST publishes. */
export function postgrestAccess(table: string, method: string | null, rules: TableRules | undefined): DoorAccess {
  const operation = ({ GET: 'select', POST: 'insert', PATCH: 'update', DELETE: 'delete' } as const)[
    method as 'GET' | 'POST' | 'PATCH' | 'DELETE'
  ];
  const rule = operation && rules?.[operation];
  if (!rule) return { verdict: 'unknown', reason: 'the row policies were unavailable', receipt: [], source: 'code' };
  const { kind, reason, receipt } = rule;
  if (kind === 'owner-only' || kind === 'service-only') {
    return {
      verdict: 'checked', reason, receipt, source: 'code',
      check: kind === 'owner-only' ? 'row policy checks ownership' : 'row security denies browser roles',
    };
  }
  const audience = kind === 'public-write' || (kind === 'no-rls' && rule.grants?.anon)
    ? 'anon' : 'authenticated';
  const writable = kind === 'no-rls'
    ? audience === 'anon' ? 'public-write' : 'signed-in-all-rows'
    : kind;
  const sentence = broadTableWrite(table, operation, writable);
  const grant = rule.grants?.[audience];
  const select = rules.select;
  // PostgREST can need SELECT for a mutation that reads existing columns. A
  // narrower SELECT policy means the write policy alone cannot prove access to every row.
  const readsEveryRow = !!select.grants?.[audience] && (select.kind === 'no-rls' || select.kind === 'public-read' ||
    (select.kind === 'signed-in-all-rows' && audience === 'authenticated'));
  if (sentence && grant && (operation === 'insert' || readsEveryRow)) {
    const evidence = operation === 'insert' ? [...receipt, grant] : [...receipt, ...select.receipt, grant, select.grants![audience]!];
    return {
      verdict: 'open', reason: sentence, source: 'code',
      receipt: [...new Map(evidence.map((site) => [`${site.path}:${site.line}`, site])).values()],
    };
  }

  return {
    verdict: 'unknown', source: 'code', receipt,
    reason: sentence
      ? `${reason}. ${grant ? 'The read policy or grant may limit the rows this request can reach'
        : 'The migrations do not establish a Data API grant for this operation'}`
      : reason,
  };
}

/** Formats one row policy with the same wording and receipts in Markdown and MCP. */
export function tableRuleLine(table: string, operation: TableOperation, rule: TableRule): string {
  const sentence = broadTableWrite(table, operation, rule.kind) ?? rule.reason;
  const locations = rule.receipt.map(({ path, line }) => `${path}:${line}`).join(', ');
  return `${operation.toUpperCase()} · ${rule.kind} · ${sentence}${locations ? ` (${locations})` : ''}`;
}
