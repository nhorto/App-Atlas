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
 * last, `DROP VIEW` forgets it, `ALTER VIEW … SET (security_invoker = …)` is honoured, and
 * `GRANT`/`REVOKE` are replayed in order for the one privilege that matters for reading,
 * `SELECT`, per browser role — so a later `GRANT SELECT … TO anon` opens it again and a
 * `REVOKE UPDATE` changes nothing. Only views in the exposed `public` schema count.
 *
 * The view's own SQL is read with care, because a false alarm here is a red line in the
 * report: comments and quoted text are blanked first (a string that *mentions* a table
 * reads nothing), only real relations after `FROM`/`JOIN` count (not `extract(x FROM y)`,
 * not a function), a view whose result is constant or provably empty (`WHERE false`,
 * `LIMIT 0`) shows nothing, and anything App Atlas can't read confidently — a table named
 * only inside a condition or a sub-query, SQL it can't balance, a changed owner — comes
 * out as "couldn't tell", never as a problem.
 */
import type { CodeSite } from '../model/types.js';

/** Whether a browser role may `SELECT` from a view: see `SqlView.select`. */
export type ViewPrivilege = 'yes' | 'no' | 'unknown';

/** A view, as the migrations leave it. */
export interface SqlView {
  /** The name a query would use (`readings_summary`), schema dropped for `public`. */
  name: string;
  /** Where each `CREATE VIEW` for it is, oldest first: the receipt. */
  sites: CodeSite[];
  /** Created or altered with `security_invoker = true`: row rules apply to the reader. */
  invoker: boolean;
  /** Relations whose rows make up the result (`FROM` and `JOIN` of the view's own query, or a sub-query there), as table keys. */
  bases: string[];
  /** Relations named only inside a condition or a sub-query elsewhere: they may shape the result, but are not shown as rows. */
  nestedBases: string[];
  /** The result is constant or provably empty, so it shows no table's rows. */
  empty: boolean;
  /** Why the SQL could not be read confidently, or null. Turns a would-be problem into "couldn't tell". */
  unsure: string | null;
  /**
   * Whether each browser role holds `SELECT` on the view, after the migrations' grants and
   * revokes in order: `yes` by Supabase's default, `no` once revoked from it by name, back to
   * `yes` on a later grant, `unknown` when revoked only from `PUBLIC` or created after the
   * default privileges were changed.
   */
  select: { anon: ViewPrivilege; authenticated: ViewPrivilege };
  /** In a schema the Data API serves by default. */
  exposed: boolean;
}

/** A view that shows a protected table's rows past its row rules, recorded on that table. */
export interface ViewExposure {
  view: string;
  /** `anon`: anyone who opens the app. `authenticated`: any signed-in user. */
  audience: 'anon' | 'authenticated';
  receipt: CodeSite[];
  /**
   * Why App Atlas couldn't say for sure that the view shows the table's rows (it names the
   * table only inside a condition, say). Present means the report says "couldn't tell".
   */
  unsure?: string;
}

/** Changes to what views get by default, shared across the migrations: see `readViewStatement`. */
export interface ViewDefaults {
  /** Browser roles whose default privileges a migration revoked: views made after start unknown for them. */
  changed: Set<'anon' | 'authenticated'>;
}

const NAME = '((?:"[^"]+"|[\\w]+)(?:\\.(?:"[^"]+"|[\\w]+))?)';
const CREATE = new RegExp(`^create\\s+(?:or\\s+replace\\s+)?(?:temp(?:orary)?\\s+)?(?:recursive\\s+)?view\\s+${NAME}\\s*(\\([^)]*\\))?\\s*(with\\s*\\(([^)]*)\\))?\\s*as\\s+([\\s\\S]+)$`, 'i');
const DROP = new RegExp(`^drop\\s+view\\s+(?:if\\s+exists\\s+)?${NAME}`, 'i');
const ALTER = new RegExp(`^alter\\s+view\\s+(?:if\\s+exists\\s+)?${NAME}\\s+set\\s*\\(([^)]*)\\)`, 'i');
const OWNER = new RegExp(`^alter\\s+view\\s+(?:if\\s+exists\\s+)?${NAME}\\s+owner\\s+to\\s+("?[\\w]+"?)`, 'i');
const PRIVILEGE = /^(grant|revoke)\s+([\s\S]+?)\s+on\s+(?:table\s+)?([\s\S]+?)\s+(?:to|from)\s+([\s\S]+?)(?:\s+(?:cascade|restrict|with\s+grant\s+option|granted\s+by\s+\S+))?$/i;
const DEFAULTS = /^alter\s+default\s+privileges\b[\s\S]*?\brevoke\b[\s\S]*?\bfrom\s+([\s\S]+)$/i;
const INVOKER_ON = /security_invoker\s*(?:=\s*(?:true|on|1|'true'|'on'))?\s*(?:,|$)/i;
const INVOKER_OFF = /security_invoker\s*=\s*(?:false|off|0|'false'|'off')/i;
/** Roles that own what migrations create on Supabase, and so read past row rules. */
const OWNERS = new Set(['postgres', 'supabase_admin']);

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
  defaults: ViewDefaults = { changed: new Set() },
): void {
  const create = CREATE.exec(stmt.text);
  if (create) {
    const name = key(create[1]);
    const schema = create[1].includes('.') ? create[1].split('.')[0].replace(/"/g, '').toLowerCase() : 'public';
    const prior = views.get(name);
    const options = create[4] ?? '';
    const query = readViewQuery(create[5], key);
    const fresh = (role: 'anon' | 'authenticated'): ViewPrivilege => (defaults.changed.has(role) ? 'unknown' : 'yes');
    views.set(name, {
      name,
      sites: [...(prior?.sites ?? []), { path: file, line: stmt.line, nodeId: null, snippet: `CREATE VIEW ${create[1]}` }],
      // `CREATE OR REPLACE` keeps nothing from before but the grants: the options are the new statement's.
      invoker: INVOKER_ON.test(options) && !INVOKER_OFF.test(options),
      ...query,
      select: prior ? { ...prior.select } : { anon: fresh('anon'), authenticated: fresh('authenticated') },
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
  const owner = OWNER.exec(stmt.text);
  if (owner) {
    const view = views.get(key(owner[1]));
    if (view && !OWNERS.has(owner[2].replace(/"/g, '').toLowerCase())) {
      view.unsure ??= `its owner was changed to ${owner[2].replace(/"/g, '')}, and App Atlas doesn't know whether that role reads past row rules`;
    }
    return;
  }
  const changed = DEFAULTS.exec(stmt.text);
  if (changed) {
    for (const role of ['anon', 'authenticated'] as const) {
      if (new RegExp(`\\b(?:${role}|public)\\b`, 'i').test(changed[1])) defaults.changed.add(role);
    }
    return;
  }
  const privilege = PRIVILEGE.exec(stmt.text);
  if (privilege) {
    // Only reading matters here: `REVOKE UPDATE` leaves a view as readable as it was.
    if (!/\b(?:all|select)\b/i.test(privilege[2])) return;
    const revoke = privilege[1].toLowerCase() === 'revoke';
    const roles = new Set(privilege[4].split(',').map((r) => r.trim().replace(/"/g, '').toLowerCase()));
    const schemaWide = /^all\s+tables\s+in\s+schema\s+([\s\S]+)$/i.exec(privilege[3].trim());
    const targets = schemaWide
      ? [...views.values()].filter((view) => schemaWide[1].split(',').some((s) => s.trim().replace(/"/g, '').toLowerCase() === 'public') && view.exposed)
      : privilege[3].split(',').map((n) => views.get(key(n.trim()))).filter((v): v is SqlView => Boolean(v));
    for (const view of targets) {
      for (const role of ['anon', 'authenticated'] as const) {
        const named = roles.has(role);
        if (!named && !roles.has('public')) continue;
        if (!revoke) view.select[role] = 'yes';
        // Supabase grants the browser roles by name, so a revoke from PUBLIC alone may leave
        // them in or not: couldn't tell, unless it was already gone.
        else view.select[role] = named || view.select[role] === 'no' ? 'no' : 'unknown';
      }
    }
  }
}

/**
 * Who can read rows through a view past its tables' row rules: anyone, signed-in users
 * only, or nobody (null) — `security_invoker` on, a schema the Data API does not serve,
 * `SELECT` revoked from both browser roles, or a result that shows no rows. `unsure` is
 * set when the audience rests on a privilege App Atlas couldn't establish.
 */
export function viewAudience(view: SqlView): { audience: ViewExposure['audience']; unsure?: string } | null {
  if (view.invoker || !view.exposed || view.empty) return null;
  const { anon, authenticated } = view.select;
  if (anon === 'yes') return { audience: 'anon' };
  if (anon === 'unknown') {
    return { audience: 'anon', unsure: 'a migration takes back who may read it in a way App Atlas couldn’t follow' };
  }
  if (authenticated === 'yes') return { audience: 'authenticated' };
  if (authenticated === 'unknown') {
    return { audience: 'authenticated', unsure: 'a migration takes back who may read it in a way App Atlas couldn’t follow' };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Reading the view's query
// ---------------------------------------------------------------------------

/** Words that end a relation's alias: whatever follows is the next clause. */
const CLAUSE = new Set([
  'where', 'join', 'inner', 'left', 'right', 'full', 'cross', 'natural', 'on', 'using', 'group', 'order', 'limit',
  'offset', 'fetch', 'having', 'window', 'union', 'except', 'intersect', 'for', 'lateral', 'tablesample', 'returning',
]);

/** Blanks comments, quoted text and dollar-quoted bodies to spaces, keeping offsets. Quoted names stay. */
export function blankSqlText(sql: string): string {
  const out = sql.split('');
  const blank = (from: number, to: number) => {
    for (let k = from; k < to && k < out.length; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? sql.length : end;
      blank(i, stop);
      i = stop;
    } else if (ch === '/' && sql[i + 1] === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < sql.length && depth > 0) {
        if (sql[j] === '/' && sql[j + 1] === '*') { depth++; j += 2; }
        else if (sql[j] === '*' && sql[j + 1] === '/') { depth--; j += 2; }
        else j++;
      }
      blank(i, j);
      i = j;
    } else if (ch === "'") {
      // A string literal, `''` escaping a quote (and `\'` in an E'' string).
      const escapes = i > 0 && /[eE]/.test(sql[i - 1]) && !/\w/.test(sql[i - 2] ?? '');
      let j = i + 1;
      while (j < sql.length) {
        if (escapes && sql[j] === '\\') { j += 2; continue; }
        if (sql[j] === "'" && sql[j + 1] === "'") { j += 2; continue; }
        if (sql[j] === "'") break;
        j++;
      }
      // Keep the quotes, so the literal still reads as a value: `'…'` → `'   '`.
      blank(i + 1, j);
      i = j + 1;
    } else if (ch === '"') {
      const end = sql.indexOf('"', i + 1);
      i = end === -1 ? sql.length : end + 1;
    } else if (ch === '$') {
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
      if (!tag) { i++; continue; }
      const end = sql.indexOf(tag[0], i + tag[0].length);
      const stop = end === -1 ? sql.length : end + tag[0].length;
      blank(i, stop);
      i = stop;
    } else i++;
  }
  return out.join('');
}

/** What kind of bracket an opening `(` starts, from what follows and what came before it. */
type Paren = 'derived' | 'nested' | 'call';

/**
 * Reads the relations a view's query takes rows from, and whether its result can show any.
 *
 * Walks the SQL (comments and quoted text blanked) keeping a stack of brackets: a bracket
 * that opens a query right after `FROM`/`JOIN` or as a `WITH x AS (…)` body is a derived
 * table whose rows flow into the result; one that opens a query anywhere else (`EXISTS`,
 * `IN`, a scalar sub-query) only shapes it; any other bracket is a call, where `FROM` is
 * part of the call (`extract(epoch FROM t)`), not a relation.
 */
export function readViewQuery(raw: string, key: (raw: string) => string): Pick<SqlView, 'bases' | 'nestedBases' | 'empty' | 'unsure'> {
  const sql = blankSqlText(raw);
  const bases = new Set<string>();
  const nested = new Set<string>();
  const ctes = new Set<string>();
  const stack: Paren[] = [];
  let unsure: string | null = null;
  let previous = '';
  const word = /[A-Za-z_][\w$]*|"[^"]+"/y;
  const relation = /\s*(?:only\s+)?((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][\w$]*))?)/iy;

  /** Reads `name [AS] alias [(cols)]` after FROM/JOIN, then more after commas. Returns where it stopped. */
  const readRelations = (start: number, list: boolean): number => {
    let at = start;
    for (;;) {
      relation.lastIndex = at;
      const m = relation.exec(sql);
      if (!m) return at;
      const after = m.index + m[0].length;
      const rest = sql.slice(after);
      // `FROM some_function(…)` is a function, not a relation: its rows are its own business.
      if (/^\s*\(/.test(rest) || /^(?:lateral|select|values)$/i.test(m[1])) return at;
      const name = m[1].replace(/\s+/g, '');
      const shown = stack.every((p) => p === 'derived');
      if (!ctes.has(name.toLowerCase())) (shown ? bases : nested).add(key(name));
      at = after;
      // An alias, with or without AS, and its column list.
      const alias = /^\s*(?:as\s+)?("[^"]+"|[A-Za-z_][\w$]*)/i.exec(sql.slice(at));
      if (alias && !CLAUSE.has(alias[1].toLowerCase())) at += alias[0].length;
      if (!list) return at;
      const comma = /^\s*,/.exec(sql.slice(at));
      if (!comma) return at;
      // `, (SELECT …)` or `, fn(…)` after a comma: left to the bracket walk.
      if (/^\s*,\s*\(/.test(sql.slice(at))) return at;
      at += comma[0].length;
    }
  };

  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === '(') {
      const next = /^\s*(select|with|values|table)\b/i.test(sql.slice(i + 1));
      const kind: Paren = !next ? 'call' : /^(from|join|as|lateral)$/i.test(previous) || previous === ',' && stack.every((p) => p === 'derived') ? 'derived' : 'nested';
      stack.push(kind);
      previous = '(';
      i++;
      continue;
    }
    if (ch === ')') {
      if (!stack.length) {
        unsure ??= 'App Atlas couldn’t read its SQL (its brackets don’t balance)';
        break;
      }
      stack.pop();
      previous = ')';
      i++;
      continue;
    }
    if (ch === ',') {
      previous = ',';
      i++;
      continue;
    }
    word.lastIndex = i;
    const w = /[A-Za-z_"]/.test(ch) && !/[\w$]/.test(sql[i - 1] ?? '') ? word.exec(sql) : null;
    if (!w) {
      i++;
      continue;
    }
    const lower = w[0].toLowerCase();
    i = w.index + w[0].length;
    // `WITH name AS (…)`: the name is not a relation of its own.
    if (/^\s+as\s*\(/i.test(sql.slice(i)) && (previous === 'with' || previous === 'recursive' || previous === ',')) {
      ctes.add(w[0].replace(/"/g, '').toLowerCase());
    }
    if ((lower === 'from' || lower === 'join') && stack[stack.length - 1] !== 'call') {
      i = readRelations(i, lower === 'from');
      previous = lower;
      continue;
    }
    previous = lower;
  }
  if (stack.length) unsure ??= 'App Atlas couldn’t read its SQL (its brackets don’t balance)';

  return {
    bases: [...bases],
    nestedBases: [...nested].filter((name) => !bases.has(name)),
    empty: showsNothing(sql),
    unsure,
  };
}

/**
 * Whether a view's query, read at its own level (brackets' insides set aside), returns no
 * rows or nothing from any table: a `WHERE false`, `WHERE 1 = 0`, `LIMIT 0`, or a select
 * list of constants only. A query joined to another by `UNION` is never judged empty.
 */
function showsNothing(sql: string): boolean {
  let depth = 0;
  const flat = sql.split('').map((ch) => {
    if (ch === '(') return depth++ === 0 ? '(' : ' ';
    if (ch === ')') return --depth === 0 ? ')' : ' ';
    return depth > 0 ? ' ' : ch;
  }).join('').replace(/\s+/g, ' ').trim().toLowerCase();
  if (/\b(?:union|except|intersect)\b/.test(flat)) return false;
  if (/\blimit 0\b/.test(flat)) return true;
  if (/\bwhere (?:false|null|1 ?= ?0|0 ?= ?1|not true)(?: and\b.*)?(?: (?:group|order|limit|offset|window|fetch)\b.*)?$/.test(flat)) return true;
  const list = /^select (?:distinct )?(.*?)(?: from\b.*)?$/.exec(flat)?.[1];
  if (list === undefined) return false;
  const literal = /^(?:'\s*'|-?\d+(?:\.\d+)?|true|false|null)(?:\s*::\s*\w+)?(?: as \S+| "[^"]+"| [a-z_]\w*)?$/;
  return list.split(',').every((item) => literal.test(item.trim()));
}
