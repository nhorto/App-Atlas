/**
 * @fileoverview Finds database views that hand out rows their tables' row rules keep
 * private — the Supabase mistake its own linter calls a "security definer view".
 *
 * A Postgres view runs with the privileges of whoever created it, not of whoever asks,
 * unless it is created `WITH (security_invoker = true)`. On Supabase the creator is the
 * database owner, row security does not apply to it, and every view in the `public`
 * schema can be read through the app's public key by default. So a view over a table
 * whose policies say "owners only" quietly shows every row to anyone who opens the app.
 *
 * Read from the migrations the same way the tables are: each `CREATE VIEW` replaces the
 * last, `DROP VIEW` forgets it, `ALTER VIEW … SET (security_invoker = …)` and
 * `REVOKE … ON <view> FROM anon` are honoured. Only views in the exposed `public` schema
 * count.
 */
import type { CodeSite } from '../model/types.js';

/** A view, as the migrations leave it. */
export interface SqlView {
  /** The name a query would use (`readings_summary`), schema dropped for `public`. */
  name: string;
  /** Where each `CREATE VIEW` for it is, oldest first: the receipt. */
  sites: CodeSite[];
  /** Created or altered with `security_invoker = true`: row rules apply to the reader. */
  invoker: boolean;
  /** Tables it reads from (`FROM` and `JOIN`), as table keys. */
  bases: string[];
  /** Roles it was revoked from: `anon`, `authenticated`, `public`. */
  revoked: Set<string>;
  /** In a schema the Data API serves by default. */
  exposed: boolean;
}

/** A view that shows a protected table's rows past its row rules, recorded on that table. */
export interface ViewExposure {
  view: string;
  /** `anon`: anyone who opens the app. `authenticated`: any signed-in user. */
  audience: 'anon' | 'authenticated';
  receipt: CodeSite[];
}

const CREATE = /^create\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(?:recursive\s+)?view\s+((?:"[^"]+"|[\w]+)(?:\.(?:"[^"]+"|[\w]+))?)\s*(\([^)]*\))?\s*(with\s*\(([^)]*)\))?\s*as\s+([\s\S]+)$/i;
const DROP = /^drop\s+view\s+(?:if\s+exists\s+)?((?:"[^"]+"|[\w]+)(?:\.(?:"[^"]+"|[\w]+))?)/i;
const ALTER = /^alter\s+view\s+(?:if\s+exists\s+)?((?:"[^"]+"|[\w]+)(?:\.(?:"[^"]+"|[\w]+))?)\s+set\s*\(([^)]*)\)/i;
const REVOKE = /^revoke\s+[\s\S]*?\bon\s+(?:table\s+)?((?:"[^"]+"|[\w]+)(?:\.(?:"[^"]+"|[\w]+))?)\s+from\s+([\s\S]+)$/i;
const INVOKER_ON = /security_invoker\s*(?:=\s*(?:true|on|1|'true'|'on'))?\s*(?:,|$)/i;
const INVOKER_OFF = /security_invoker\s*=\s*(?:false|off|0|'false'|'off')/i;

/**
 * Updates the views seen so far with one migration statement. `key` turns a written name
 * into the key tables use (it drops `public.` and folds case), so a view and the table it
 * reads are compared the same way.
 */
export function readViewStatement(
  stmt: { text: string; line: number },
  file: string,
  views: Map<string, SqlView>,
  key: (raw: string) => string,
): void {
  const create = CREATE.exec(stmt.text);
  if (create) {
    const name = key(create[1]);
    const schema = create[1].includes('.') ? create[1].split('.')[0].replace(/"/g, '').toLowerCase() : 'public';
    const prior = views.get(name);
    const options = create[4] ?? '';
    const bases = [...create[5].matchAll(/\b(?:from|join)\s+((?:"[^"]+"|[\w]+)(?:\.(?:"[^"]+"|[\w]+))?)/gi)].map((m) => key(m[1]));
    views.set(name, {
      name,
      sites: [...(prior?.sites ?? []), { path: file, line: stmt.line, nodeId: null, snippet: `CREATE VIEW ${create[1]}` }],
      // `CREATE OR REPLACE` keeps nothing from before but the grants: the options are the new statement's.
      invoker: INVOKER_ON.test(options) && !INVOKER_OFF.test(options),
      bases: [...new Set(bases)],
      revoked: prior?.revoked ?? new Set(),
      exposed: schema === 'public',
    });
    return;
  }
  const drop = DROP.exec(stmt.text);
  if (drop) {
    views.delete(key(drop[1]));
    return;
  }
  const alter = ALTER.exec(stmt.text);
  if (alter) {
    const view = views.get(key(alter[1]));
    if (view && /security_invoker/i.test(alter[2])) view.invoker = !INVOKER_OFF.test(alter[2]);
    return;
  }
  const revoke = REVOKE.exec(stmt.text);
  if (revoke) {
    const view = views.get(key(revoke[1]));
    if (!view) return;
    for (const role of revoke[2].split(',').map((r) => r.trim().toLowerCase().replace(/\s+cascade$/, ''))) view.revoked.add(role);
  }
}

/**
 * Who can read rows through a view past its tables' row rules: anyone, signed-in users
 * only, or nobody (null) — `security_invoker` on, a schema the Data API does not serve, or
 * revoked from both browser roles.
 */
export function viewAudience(view: SqlView): ViewExposure['audience'] | null {
  if (view.invoker || !view.exposed) return null;
  // Supabase grants anon and authenticated by name, so revoking from PUBLIC leaves them in.
  const off = (role: string) => view.revoked.has(role);
  if (!off('anon')) return 'anon';
  if (!off('authenticated')) return 'authenticated';
  return null;
}
