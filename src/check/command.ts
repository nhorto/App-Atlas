/**
 * @fileoverview `app-atlas check` and `app-atlas intend`: the report in the terminal, and
 * "this is intended" from the command line.
 *
 * `check` is the first thing anyone should run. It analyzes the app (reusing the cache,
 * never calling an AI service), builds the Report, and prints it for a person who has
 * never seen App Atlas — or as JSON, or as one fix prompt, for an agent. Its exit code
 * says whether there are problems, so CI and agents can act on it. With `--since <ref>`
 * it also analyzes that commit and says what is new, what is fixed and what it can no
 * longer tell: "what did my agent just change".
 *
 * `intend` records the owner's answer to one item in `atlas.json` (with `writeIntent`,
 * the same writer the browser and MCP use), runs the check again and says what changed,
 * so nobody has to trust that the entry took.
 *
 * The analysis itself is handed in by `main.ts` (`CheckDeps`), which owns the pipeline;
 * this file decides what to say and what exit code to give.
 */
import path from 'node:path';
import { resolveTableRead, writeIntent } from '../analyze/intent.js';
import { secretEntryWords } from '../model/access.js';
import {
  buildReport,
  buildWorkspaceReport,
  diffReports,
  findItem,
  numberedItems,
  QUESTIONS,
  type IntentAction,
  type Report,
  type ReportDiff,
  type ReportItem,
  type WorkspaceReport,
} from '../model/report.js';
import type { Atlas } from '../model/types.js';
import { protectAtlasSource } from '../model/source-disclosure.js';
import { skippedLanguagesNote } from '../model/coverage.js';
import { wrongAnswerIssue, wrongQuestionIssue } from '../model/wrong-answer.js';
import { renderDiff, renderPrompt, renderReport, renderTables, renderWorkspaceReport, renderWrongAnswer, workspaceNumbered } from './render.js';
import { checkoutSnapshot, fillReceiptCode } from './source.js';

/** One analysis, as `main.ts` hands it over: an app, or every app of a monorepo. */
export type Analyzed =
  | { kind: 'app'; root: string; atlas: Atlas }
  | {
      kind: 'workspace';
      root: string;
      name: string;
      /** Every app the workspace lists, with its atlas, or null and why when it failed. */
      apps: { id: string; name: string; dir: string; atlas: Atlas | null; reason?: string }[];
    };

/** What the commands need from the rest of the CLI. */
export interface CheckDeps {
  /** Analyzes the requested scope, including experimental readers when enabled. */
  analyze: (dir: string, scope?: string, allLanguages?: boolean) => Promise<Analyzed>;
  /** Opens the browser on this analysis (`--open`), reusing `serve`. */
  serve?: (dir: string, analyzed: Analyzed, options: CheckOptions) => Promise<void>;
  /** Where the report goes. */
  out: (text: string) => void;
  /** Where progress and errors go (stderr). */
  err: (text: string) => void;
  /** Whether stdout is a terminal: colour on, and its width. */
  tty: boolean;
  width?: number;
}

/** `check`'s flags. */
export interface CheckOptions {
  json?: boolean;
  /** Print the table rules grid with the report's usual exit code. */
  tables?: boolean;
  prompt?: string;
  wrong?: string;
  failOn?: string;
  since?: string;
  open?: boolean;
  all?: boolean;
  scope?: string;
  allLanguages?: boolean;
}

/** What `--fail-on` accepts. */
const FAIL_ON = ['problem', 'couldnt-tell', 'never'] as const;

/**
 * Exit codes, for CI and agents: 0 nothing to act on, 1 the `--fail-on` condition was
 * met, 2 App Atlas could not answer (a bad flag, an analysis that failed, an unknown item).
 */
export const EXIT = { ok: 0, failed: 1, error: 2 } as const;

/** The report for an analysis: one app's, or a monorepo's with one per app. */
export function reportFor(analyzed: Analyzed): Report | WorkspaceReport {
  if (analyzed.kind === 'app') return fillReceiptCode(buildReport(protectAtlasSource(analyzed.atlas)), analyzed.root, analyzed.atlas.meta.secretFindings);
  return buildWorkspaceReport(
    analyzed.name,
    analyzed.root,
    analyzed.apps.map((app) => ({
      id: app.id,
      name: app.name,
      dir: app.dir,
      report: app.atlas ? fillReceiptCode(buildReport(protectAtlasSource(app.atlas)), path.join(analyzed.root, app.dir), app.atlas.meta.secretFindings) : null,
      ...(app.reason ? { reason: app.reason } : {}),
    })),
  );
}

/**
 * Runs `app-atlas check`. Returns the exit code rather than exiting, so it can be tested
 * and so `--open` can keep the process alive for the browser.
 */
export async function runCheck(dir: string, options: CheckOptions, deps: CheckDeps): Promise<number> {
  try {
    return await check(dir, options, deps);
  } catch (err) {
    // Anything that stops the answer — a ref git doesn't know, an analysis that failed — is
    // exit 2, so CI never reads "couldn't run" as "found a problem".
    deps.err(`App Atlas could not check this: ${(err as Error).message}`);
    return EXIT.error;
  }
}

async function check(dir: string, options: CheckOptions, deps: CheckDeps): Promise<number> {
  const failOn = (options.failOn ?? 'problem') as (typeof FAIL_ON)[number];
  if (!FAIL_ON.includes(failOn)) {
    deps.err(`--fail-on takes ${FAIL_ON.join(', ')} (got "${options.failOn}")`);
    return EXIT.error;
  }
  const analyzed = await deps.analyze(dir, options.scope, options.allLanguages);
  const report = reportFor(analyzed);
  let incomplete = failedApps(report).length > 0;

  if (options.since) {
    const snapshot = await checkoutSnapshot(dir, options.since, deps.err);
    try {
      const before = reportFor(await deps.analyze(snapshot.dir, options.scope, options.allLanguages));
      const failed = failedApps(before);
      if (failed.length) {
        deps.err(`App Atlas couldn’t compare with ${options.since}. It couldn’t read ${failed.join(', ')} at that commit.`);
        incomplete = true;
      }
      if (!incomplete) attachDiff(report, before, options.since, snapshot.commit);
    } finally {
      if (!snapshot.dispose()) incomplete = true;
    }
  }

  if (options.prompt !== undefined) {
    if (incomplete) {
      deps.err('App Atlas couldn’t finish checking every requested app.');
      return EXIT.error;
    }
    const item = pick(report, options.prompt);
    if (!item?.fixPrompt) {
      deps.err(item ? `${item.title} has no fix prompt.` : `No item "${options.prompt}". Run check (with --all) to see the numbers.`);
      return EXIT.error;
    }
    deps.out(renderPrompt(item));
    return EXIT.ok;
  }

  if (options.wrong !== undefined) {
    if (incomplete) {
      deps.err('App Atlas couldn’t finish checking every requested app.');
      return EXIT.error;
    }
    // `q2` is the whole of question 2: how an owner reports a "No issue found" that
    // missed something, which has no numbered finding to point at.
    const asked = /^q([1-6])$/i.exec(options.wrong.trim());
    if (asked) {
      if ('kind' in report) {
        deps.err('In a repo with several apps, add --scope <app> to say which app’s answer is wrong.');
        return EXIT.error;
      }
      const question = report.questions.find((one) => one.number === Number(asked[1]))!;
      deps.out(renderWrongAnswer(wrongQuestionIssue(question, report.toolVersion)));
      return EXIT.ok;
    }
    const item = pick(report, options.wrong);
    if (!item) {
      deps.err(`No item "${options.wrong}". Run check (with --all) to see the numbers, or use q1–q6 for a whole question.`);
      return EXIT.error;
    }
    const question = QUESTIONS.find((one) => one.id === item.question)?.question ?? item.question;
    deps.out(renderWrongAnswer(wrongAnswerIssue(item, { toolVersion: toolVersionOf(report), question })));
    return EXIT.ok;
  }

  if (options.json) deps.out(JSON.stringify(report, null, 2) + '\n');
  else {
    const render = { color: deps.tty, all: options.all, width: deps.width };
    deps.out(options.tables ? renderTables(report, render)
      : 'kind' in report ? renderWorkspaceReport(report, render) : renderReport(report, render));
  }

  if (incomplete) return EXIT.error;
  if (options.open && deps.serve) await deps.serve(dir, analyzed, options);
  return tripped(report, failOn, Boolean(options.since)) ? EXIT.failed : EXIT.ok;
}

/** The version that gave the answer: one report's, or the first app's in a monorepo. */
function toolVersionOf(report: Report | WorkspaceReport): string {
  if (!('kind' in report)) return report.toolVersion;
  return report.apps.find((app) => app.report)?.report?.toolVersion ?? 'unknown';
}

function failedApps(report: Report | WorkspaceReport): string[] {
  return 'kind' in report ? report.apps.filter((app) => !app.report).map((app) => app.name) : [];
}

/**
 * Whether `--fail-on` is met. With `--since`, only what is *new* counts: an agent that
 * runs `check --since HEAD` at the end of a task is asking whether it made anything worse,
 * and a problem that was there before it started is not its answer.
 */
export function tripped(report: Report | WorkspaceReport, failOn: string, sinceOnly: boolean): boolean {
  if (failOn === 'never') return false;
  const diffs: ReportDiff[] = 'kind' in report
    ? Object.values(report.since?.apps ?? {})
    : report.since ? [report.since] : [];
  const problems = sinceOnly ? diffs.reduce((n, d) => n + d.newProblems.length, 0) : report.problemCount;
  const gaps = sinceOnly ? diffs.reduce((n, d) => n + d.newCouldntTell.length + (d.lostEvidence?.length ?? 0), 0) : report.couldntTellCount;
  return problems > 0 || (failOn === 'couldnt-tell' && gaps > 0);
}

function attachDiff(report: Report | WorkspaceReport, before: Report | WorkspaceReport, ref: string, commit: string): void {
  if (!('kind' in report)) {
    report.since = diffReports('kind' in before ? null : before, report, ref, commit);
    return;
  }
  const then = 'kind' in before ? new Map(before.apps.map((app) => [app.id, app.report])) : new Map<string, Report | null>();
  const apps: Record<string, ReportDiff> = {};
  for (const app of report.apps) {
    if (!app.report) continue;
    apps[app.id] = diffReports(then.get(app.id) ?? null, app.report, ref, commit);
    app.report.since = apps[app.id];
  }
  report.since = { ref, commit, apps };
}

/** One item by number, id or title, in an app or across a monorepo's apps. */
function pick(report: Report | WorkspaceReport, wanted: string): ReportItem | null {
  if (!('kind' in report)) return findItem(report, wanted);
  const numbered = workspaceNumbered(report);
  if (/^\d+$/.test(wanted.trim())) return numbered[Number(wanted) - 1]?.item ?? null;
  for (const app of report.apps) {
    const found = app.report ? findItem(app.report, wanted) : null;
    if (found) return found;
  }
  return null;
}

// ---------------------------------------------------------------------------
// intend
// ---------------------------------------------------------------------------

/** `intend`'s flags. */
export interface IntendOptions {
  reason?: string;
  guard?: string;
  public?: string;
  table?: string;
  scope?: string;
  allLanguages?: boolean;
}

/** A reason left as the template ("open on purpose: <say why>") is no reason. */
function realReason(reason: string | undefined): string | null {
  const text = reason?.trim() ?? '';
  return text && !/<say why>|<why>/.test(text) ? text : null;
}

/**
 * Runs `app-atlas intend`: works out what to record (from an item's number or id, a door
 * as written, a table, or `--guard` / `--public` / `--table`), writes it with
 * `writeIntent`, analyzes again and says what changed. Returns the exit code.
 */
export async function runIntend(dir: string, target: string | undefined, options: IntendOptions, deps: CheckDeps): Promise<number> {
  try {
    return await intend(dir, target, options, deps);
  } catch (err) {
    deps.err(`App Atlas could not record this: ${(err as Error).message}`);
    return EXIT.error;
  }
}

async function intend(dir: string, target: string | undefined, options: IntendOptions, deps: CheckDeps): Promise<number> {
  const root = path.resolve(dir);
  const reason = realReason(options.reason);
  const before = await deps.analyze(dir, options.scope, options.allLanguages);
  const beforeReport = reportFor(before);

  let action: IntentAction | null = null;
  let app: string | null = null;
  if (options.guard) action = { key: 'guards', value: options.guard };
  else if (options.public) action = { key: 'public', value: options.public };
  else if (options.table) action = { key: 'tables', value: options.table.trim().replace(/ table$/i, '') };
  else if (target) {
    const found = locate(beforeReport, target);
    if (found) {
      action = found.item.intent ?? null;
      if (!action) {
        deps.err(`${found.item.title} isn't something that can be marked intended.`);
        return EXIT.error;
      }
      app = found.appDir;
    } else if (/^([A-Za-z]+ )?\//.test(target.trim())) {
      action = { key: 'intended', value: target.trim() };
    } else if (/ table$/i.test(target.trim())) {
      action = { key: 'tables', value: target.trim().replace(/ table$/i, '') };
    } else {
      deps.err(`No item, door or table "${target}". Give a number from \`check\`, an item id, a door ("POST /api/x") or "<name> table".`);
      return EXIT.error;
    }
  } else {
    deps.err('Say what is intended: an item number or id, a door ("POST /api/x"), or --guard / --public / --table.');
    return EXIT.error;
  }

  if (action.key === 'intended' || action.key === 'tables' || action.key === 'secrets') {
    if (!reason) {
      deps.err(`Say why with --reason "…": it is what a reader of the report sees instead of the warning.`);
      return EXIT.error;
    }
    action = { ...action, reason };
  }

  if (action.key === 'tables') {
    const scopes = before.kind === 'app' ? [{ dir: null, atlas: before.atlas }] : before.apps.filter((scope) => !app || scope.dir === app);
    const matches = scopes.flatMap(({ dir, atlas }) => {
      const match = atlas && resolveTableRead(atlas.nodes, action!.value);
      return match ? [{ dir, ...match }] : [];
    });
    if (matches.length > 1) throw new Error(`${action.value} matches more than one app. Pick one with --scope.`);
    const match = matches[0];
    if (!match) throw new Error(`App Atlas found no table or view named ${action.value}.`);
    app = match.dir;
    action = { ...action, value: match.name, read: match.read };
  }

  // In a monorepo the entry goes in the app's own folder (the analysis reads that first).
  const where = before.kind === 'app' ? before.root : app ? path.join(before.root, app) : before.root;
  const written = writeIntent(where, action, root);
  const shown = path.relative(root, written.file) || written.file;
  const what =
    action.key === 'guards' ? `${action.value} is one of this project's checks`
      : action.key === 'public' ? `${action.value} is public on purpose`
        : action.key === 'tables' ? `${action.value} can be read by ${action.read === 'anyone' ? 'anyone' : 'signed-in users'} on purpose: ${action.reason}`
          : action.key === 'secrets' ? `${secretEntryWords(action.value)} on purpose: ${action.reason}`
            : `${action.value} is open on purpose: ${action.reason}`;
  deps.out(`${written.changed ? 'Recorded' : 'Already recorded'} in ${shown}: ${what}\n`);

  const after = reportFor(await deps.analyze(dir, options.scope, options.allLanguages));
  deps.out(describeIntentEffect(beforeReport, after, { color: deps.tty, width: deps.width }));
  return EXIT.ok;
}

/** An item by number, id or title, and the monorepo folder of the app it is in. */
function locate(report: Report | WorkspaceReport, wanted: string): { item: ReportItem; appDir: string | null } | null {
  if (!('kind' in report)) {
    const item = findItem(report, wanted);
    return item ? { item, appDir: null } : null;
  }
  const numbered = workspaceNumbered(report);
  if (/^\d+$/.test(wanted.trim())) {
    const hit = numbered[Number(wanted) - 1];
    const dir = hit ? report.apps.find((a) => a.id === hit.appId)?.dir ?? null : null;
    return hit ? { item: hit.item, appDir: dir } : null;
  }
  for (const app of report.apps) {
    const item = app.report ? findItem(app.report, wanted) : null;
    if (item) return { item, appDir: app.dir };
  }
  return null;
}

/** "What changed" after an `intend`: the items that went away or appeared, and the new headline. */
export function describeIntentEffect(
  before: Report | WorkspaceReport,
  after: Report | WorkspaceReport,
  render: { color: boolean; width?: number },
): string {
  const pairs: [Report | null, Report][] = 'kind' in after
    ? after.apps.filter((a) => a.report).map((a) => [('kind' in before ? before.apps.find((b) => b.id === a.id)?.report : null) ?? null, a.report!])
    : [['kind' in before ? null : before, after]];
  const lines: string[] = [];
  const tableApprovals: string[] = [];
  for (const [then, now] of pairs) {
    const beforeReads = new Map(then?.tables?.map((table) => [table.id, table.cells.select.intended?.reason]));
    for (const table of now.tables ?? []) {
      const reason = table.cells.select.intended?.reason;
      if (reason !== undefined && reason !== beforeReads.get(table.id)) tableApprovals.push(table.name);
    }
    const diff = diffReports(then, now, 'before', null);
    const changed = diff.newProblems.length + diff.fixed.length + diff.markedIntended.length + diff.lostEvidence.length + diff.newCouldntTell.length + diff.clearedCouldntTell.length;
    if (!changed) continue;
    const ids = new Map(numberedItems(now).map((item, i) => [item.id, i + 1]));
    lines.push(...renderDiff(diff, render, ids).slice(1));
  }
  if (!lines.length) lines.push(tableApprovals.length ? `  Read approval shown in Tables for ${tableApprovals.join(', ')}.`
    : '  The report is the same as before — the entry matched nothing App Atlas raised.');
  const warnings = 'kind' in after ? after.apps.flatMap((a) => a.report?.intentWarnings ?? []) : after.intentWarnings;
  for (const warning of warnings) lines.push(`  ! ${warning}`);
  lines.push('', `Now: ${after.headline}`);
  const coverage = skippedLanguagesNote({
    skippedLanguages: [...new Set(pairs.flatMap(([, report]) => report.coverage?.skippedLanguages ?? []))],
  });
  if (coverage) lines.push(coverage);
  return lines.join('\n') + '\n';
}

