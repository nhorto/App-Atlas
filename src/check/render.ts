/**
 * @fileoverview The Report as `app-atlas check` prints it in a terminal: the headline,
 * "look at this" (at most five problems, each with its receipt and how to get its fix
 * prompt), then the six questions one line each.
 *
 * Written for someone who has never seen App Atlas and wants to know, in under a minute,
 * whether anything is wrong, what exactly, how App Atlas knows, and what to do. About one
 * screen when nothing is wrong and about two with five problems: couldn't-tells are
 * collapsed to a count per question unless `--all` asks for them.
 *
 * Colour means state and nothing else — red for a problem, yellow for couldn't tell,
 * green for fine — and none at all when the output is not a terminal, so a log, a CI
 * step or an agent reading it gets plain text. Everything here is a pure function of the
 * report; reading files and running git live in the command itself.
 */
import { skippedLanguagesNote } from '../model/coverage.js';
import { TABLE_OPERATIONS, TABLE_OPERATION_LABELS, type TableOperation } from '../model/tables.js';
import pc from 'picocolors';
import type { WrongAnswerIssue } from '../model/wrong-answer.js';
import {
  QUESTIONS,
  numberedItems,
  type QuestionStatus,
  type Report,
  type ReportDiff,
  type ReportItem,
  type ReportTable,
  type WorkspaceReport,
} from '../model/report.js';

/** How to print. */
export interface RenderOptions {
  /** Colour for state. False when stdout is not a terminal. */
  color: boolean;
  /** List every couldn't-tell and every problem, not just "look at this". */
  all?: boolean;
  /** Columns to wrap at. */
  width?: number;
  /** How the reader runs App Atlas, for the hints: `app-atlas`, `npx @app-atlas/cli`. */
  command?: string;
}

/** Prints one aligned grid per app, using the same audiences and states as the browser. */
export function renderTables(report: Report | WorkspaceReport, options: RenderOptions): string {
  const p = palette(options.color);
  const clean = (text: string) => text.replace(/[\x00-\x1F\x7F]/g, ' ').trim();
  const apps = 'kind' in report ? report.apps : [{ name: report.app, report, reason: undefined }];
  return apps.map((app) => {
    const out = [`Tables · ${clean(app.name)}`, ''];
    if (!app.report) return out.concat(app.reason ?? 'App Atlas couldn’t check this app.').join('\n');
    const tables = app.report.tables ?? [];
    if (!tables.length) out.push('App Atlas found no tables with row rules.');
    else {
      const headings = ['Table', ...TABLE_OPERATIONS.map((op) => TABLE_OPERATION_LABELS[op])];
      // The status words ride beside the audience, as in the browser: without colour (a
      // pipe, a CI log) "Signed-in users" alone doesn't say whether it is a problem.
      const state = (cell: ReportTable['cells'][TableOperation]) => cell.status === 'problem' ? ' · problem'
        : cell.intended ? ' · intended'
          : cell.status === 'couldnt-tell' && cell.label !== "Couldn't tell" ? ' · check this' : '';
      const rows = tables.map((table) => [clean(table.name), ...TABLE_OPERATIONS.map((op) => `${table.cells[op].label}${state(table.cells[op])}`)]);
      const widths = headings.map((heading, col) => rows.reduce((width, row) => Math.max(width, row[col].length), heading.length));
      const line = (row: string[], paint?: Paint[]) => row.map((value, col) =>
        (paint?.[col]?.(value) ?? value) + ' '.repeat(widths[col] - value.length)).join('  ').trimEnd();
      out.push(line(headings));
      for (const [index, table] of tables.entries()) {
        out.push(line(rows[index], [p.bold, ...TABLE_OPERATIONS.map((op) => p[MARK[table.cells[op].status].paint!])]));
      }
      for (const table of tables) {
        const intended = table.cells.select.intended;
        if (intended) out.push('', `${clean(table.name)} · Read is intended (${clean(intended.file)}) — ${clean(intended.reason)}`);
      }
    }
    if (app.report.since) out.push('', ...renderDiff(app.report.since, options));
    for (const warning of app.report.intentWarnings.slice(0, 3)) out.push('', p.yellow(`! ${clean(warning)}`));
    return out.join('\n');
  }).join('\n\n') + '\n';
}

type Paint = (text: string) => string;

interface Palette {
  red: Paint;
  yellow: Paint;
  green: Paint;
  dim: Paint;
  bold: Paint;
}

function palette(color: boolean): Palette {
  if (!color) {
    const plain: Paint = (text) => text;
    return { red: plain, yellow: plain, green: plain, dim: plain, bold: plain };
  }
  const c = pc.createColors(true);
  return { red: c.red, yellow: c.yellow, green: c.green, dim: c.dim, bold: c.bold };
}

/** The mark in front of each question, and the colour it is painted (state only). */
const MARK: Record<QuestionStatus, { mark: string; paint: keyof Palette | null }> = {
  problem: { mark: '✗', paint: 'red' },
  'couldnt-tell': { mark: '?', paint: 'yellow' },
  'no-verdict': { mark: '?', paint: 'yellow' },
  fine: { mark: '✓', paint: 'green' },
  'not-applicable': { mark: '–', paint: 'dim' },
  info: { mark: '·', paint: null },
};

/** Words for each question, short enough to stand beside an item: "(question 4: your bill)". */
const SHORT: Record<string, string> = {
  strangers: 'strangers',
  'other-users': 'other users’ data',
  secrets: 'secrets',
  bill: 'your bill',
  webhooks: 'webhooks',
  'data-goes': 'where data goes',
};

/** Lines of the numbered items a renderer may refer to, keyed by item id. */
type Numbers = Map<string, number>;

/**
 * The whole report for one app, as text. `numbers` lets a monorepo number items across
 * its apps; on its own an app numbers them from `numberedItems`, which is what
 * `--prompt <n>` reads, so the number printed is the number that works.
 */
export function renderReport(report: Report, options: RenderOptions, numbers?: Numbers): string {
  const p = palette(options.color);
  const width = clampWidth(options.width);
  // `npx @app-atlas/cli` works whether or not App Atlas is installed; a bare
  // `app-atlas` only works after a global install, which the README's first run skips.
  const cmd = options.command ?? 'npx @app-atlas/cli';
  const ids = numbers ?? new Map(numberedItems(report).map((item, i) => [item.id, i + 1]));
  const out: string[] = [];

  const commit = report.commit ? ` · ${report.commit.slice(0, 7)}` : '';
  out.push(p.dim(`App Atlas check · ${report.app}${commit}`));
  out.push('');
  const tone = report.problemCount ? p.red : report.couldntTellCount || !report.gate.readable ? p.yellow : p.green;
  out.push(p.bold(tone(report.headline)));
  const coverage = skippedLanguagesNote(report.coverage);
  if (coverage) out.push(p.yellow(coverage));
  if (!report.gate.readable && report.gate.reason) out.push(...wrap(p.yellow(report.gate.reason), width, ''));

  if (report.since) out.push('', ...renderDiff(report.since, options, ids));

  const all = numberedItems(report);
  const byId = new Map(all.map((item) => [item.id, item]));
  const look = report.lookAtThis.map((id) => byId.get(id)).filter((item): item is ReportItem => Boolean(item));
  if (look.length) {
    out.push('', p.bold('Look at this'));
    for (const item of look) out.push(...renderProblem(item, ids.get(item.id) ?? 0, width, p, cmd));
    const more = report.problemCount - look.length;
    if (more > 0 && !options.all) {
      out.push('', p.dim(`  …and ${more} more ${more === 1 ? 'problem' : 'problems'}: ${cmd} check --all`));
    }
  }

  out.push('', p.bold('The six questions'));
  for (const question of report.questions) {
    const { mark, paint } = MARK[question.status];
    const painted = paint ? p[paint](mark) : mark;
    const head = `${question.number}. ${question.question}`;
    out.push(...wrap(`${head}  ${question.answer}`, width, '     ', `  ${painted}  `));
    if (options.all) out.push(...renderQuestionItems(question.id, question.items, report, ids, width, p, cmd));
  }

  const gaps = report.couldntTellCount;
  out.push('');
  if (!options.all && gaps) {
    out.push(p.dim(`  ${gaps} couldn’t-tell${gaps === 1 ? '' : 's'} folded away: ${cmd} check --all lists them, with what to do about each.`));
  }
  if (report.problemCount || gaps) {
    out.push(p.dim(`  Paste a fix into your agent: ${cmd} check --prompt <n>`));
    out.push(p.dim(`  Meant to be like that? ${cmd} intend <n> --reason "why"`));
  }
  for (const warning of report.intentWarnings.slice(0, 3)) out.push(...wrap(p.yellow(`! ${warning}`), width, '    ', '  '));
  return out.join('\n') + '\n';
}

/** One problem under "look at this": number and title, the sentence, the receipt, the prompt hint. */
function renderProblem(item: ReportItem, n: number, width: number, p: Palette, cmd: string): string[] {
  const out: string[] = [''];
  const questions = [item.question, ...(item.also ?? [])].map((q) => SHORT[q]);
  out.push(`  ${p.red(String(n).padStart(2))}  ${p.bold(item.title)}  ${p.dim(`(${questions.join(', ')})`)}`);
  out.push(...wrap(item.sentence, width, '      '));
  out.push(...renderReceipt(item, width, p, 2));
  out.push(p.dim(`      Fix prompt: ${cmd} check --prompt ${n}`));
  return out;
}

/** Up to `max` receipt lines: `path:line  code`, the code cut to fit. */
function renderReceipt(item: ReportItem, width: number, p: Palette, max: number): string[] {
  const out: string[] = [];
  for (const line of item.receipt.slice(0, max)) {
    const where = `${line.path}:${line.line}`;
    const code = line.code?.replace(/\s+/g, ' ').trim();
    const room = width - 6 - where.length - 2;
    if (!code) out.push(`      ${p.dim(where)}`);
    // A long path (a migration's timestamped name) leaves no room beside it: the code goes underneath.
    else if (room >= 32 || code.length <= room) out.push(`      ${p.dim(where)}  ${truncate(code, Math.max(10, room))}`);
    else out.push(`      ${p.dim(where)}`, `        ${truncate(code, width - 8)}`);
  }
  if (item.receipt.length > max) out.push(p.dim(`      …and ${item.receipt.length - max} more ${item.receipt.length - max === 1 ? 'place' : 'places'}`));
  return out;
}

/** With `--all`: every item under a question, problems first, a problem already shown pointing back to its number. */
function renderQuestionItems(
  question: string,
  items: ReportItem[],
  report: Report,
  ids: Numbers,
  width: number,
  p: Palette,
  cmd: string,
): string[] {
  const out: string[] = [];
  const shown = new Set(report.lookAtThis);
  // Many doors with the same couldn't-tell ("didn't see it change data…") are one finding
  // about many doors: the sentence once, then the doors, one line each.
  const sameSentence = new Map<string, ReportItem[]>();
  for (const item of items) {
    if (item.kind !== 'couldnt-tell') continue;
    const list = sameSentence.get(item.sentence) ?? [];
    list.push(item);
    sameSentence.set(item.sentence, list);
  }
  const grouped = new Set<string>();
  for (const item of items) {
    const n = ids.get(item.id);
    const group = item.kind === 'couldnt-tell' ? sameSentence.get(item.sentence)! : [];
    if (group.length >= 3) {
      if (grouped.has(item.sentence)) continue;
      grouped.add(item.sentence);
      out.push(...wrap(`${p.yellow('?')} ${group.length} like this: ${item.sentence}`, width, '           ', '       '));
      for (const member of group) {
        const at = member.receipt[0] ? `  ${p.dim(`${member.receipt[0].path}:${member.receipt[0].line}`)}` : '';
        out.push(`           ${ids.get(member.id) ?? ''}. ${member.title}${at}`);
      }
      continue;
    }
    if (item.kind === 'info') {
      out.push(...wrap(p.dim(`· ${item.sentence}`), width, '         ', '       '));
      continue;
    }
    if (item.kind === 'problem' && (shown.has(item.id) || item.question !== question)) {
      out.push(p.dim(`       ${p.red('✗')} ${item.title} — see ${n}`));
      continue;
    }
    const mark = item.kind === 'problem' ? p.red('✗') : p.yellow('?');
    out.push(`       ${mark} ${n ? `${n}. ` : ''}${p.bold(item.title)}`);
    out.push(...wrap(item.sentence, width, '           '));
    out.push(...renderReceipt(item, width, p, 1).map((line) => `     ${line}`));
    if (item.kind === 'problem') shown.add(item.id);
  }
  if (items.some((item) => item.kind === 'couldnt-tell')) {
    out.push(p.dim(`         Ask your agent about one: ${cmd} check --prompt <n>`));
  }
  return out;
}

/**
 * What changed since a commit, for `check --since`: new problems, fixed ones, problems
 * App Atlas can no longer prove (open before, couldn't tell now — said apart from
 * "fixed", because nobody showed they were), and new couldn't-tells, each by name. This
 * is the block an agent reads at the end of a task.
 */
export function renderDiff(diff: ReportDiff, options: RenderOptions, ids: Numbers = new Map()): string[] {
  const p = palette(options.color);
  const width = clampWidth(options.width);
  const at = diff.commit ? ` (${diff.commit.slice(0, 7)})` : '';
  const out = [p.bold(`Since ${diff.ref}${at}`)];
  const lost = diff.lostEvidence ?? [];
  const intended = diff.markedIntended ?? [];
  const none = !diff.newProblems.length && !diff.fixed.length && !intended.length && !lost.length && !diff.newCouldntTell.length && !diff.clearedCouldntTell.length;
  if (none) {
    out.push(p.dim('  Nothing in the report changed.'));
    return out;
  }
  const section = (label: string, items: ReportItem[], mark: string, paint: Paint, numbered: boolean) => {
    if (!items.length) return;
    out.push(`  ${label} (${items.length})`);
    for (const item of items) {
      const n = numbered ? ids.get(item.id) : undefined;
      out.push(...wrap(`${paint(mark)} ${n ? `${n}. ` : ''}${item.title} — ${item.sentence}`, width, '      ', '    '));
    }
  };
  section('New problems', diff.newProblems, '+', p.red, true);
  section('Fixed', diff.fixed, '−', p.green, false);
  section('Marked intended in atlas.json (no code changed)', intended, '·', p.dim, false);
  section('No longer proven — a problem before, couldn’t tell now (not a fix)', lost, '?', p.yellow, true);
  section('New things App Atlas couldn’t tell', diff.newCouldntTell, '?', p.yellow, true);
  if (diff.clearedCouldntTell.length) {
    out.push(p.dim(`  ${diff.clearedCouldntTell.length} couldn’t-tell${diff.clearedCouldntTell.length === 1 ? '' : 's'} cleared`));
  }
  return out;
}

/**
 * The items of a monorepo numbered across its apps: every app's "look at this" first, then
 * the remaining problems, then the couldn't-tells, so the low numbers are always the
 * things to look at. `--prompt <n>` at a monorepo root reads the same order.
 */
export function workspaceNumbered(workspace: WorkspaceReport): { appId: string; item: ReportItem }[] {
  const lists = workspace.apps.map((app) => ({ app, items: app.report ? numberedItems(app.report) : [] }));
  const look = lists.flatMap(({ app, items }) => items.filter((it) => app.report!.lookAtThis.includes(it.id)).map((item) => ({ appId: app.id, item })));
  const problems = lists.flatMap(({ app, items }) =>
    items.filter((it) => it.kind === 'problem' && !app.report!.lookAtThis.includes(it.id)).map((item) => ({ appId: app.id, item })));
  const gaps = lists.flatMap(({ app, items }) => items.filter((it) => it.kind === 'couldnt-tell').map((item) => ({ appId: app.id, item })));
  return [...look, ...problems, ...gaps];
}

/** A monorepo root: the combined headline, then each app's own report, numbered across all of them. */
export function renderWorkspaceReport(workspace: WorkspaceReport, options: RenderOptions): string {
  const p = palette(options.color);
  const out: string[] = [];
  out.push(p.dim(`App Atlas check · ${workspace.name} · ${workspace.apps.length} apps`));
  out.push('');
  const tone = workspace.problemCount ? p.red : workspace.couldntTellCount ? p.yellow : p.green;
  out.push(p.bold(tone(workspace.headline)));
  const numbered = workspaceNumbered(workspace);
  for (const app of workspace.apps) {
    out.push('', p.bold(`━━ ${app.name}${app.dir && app.dir !== '.' ? `  ${p.dim(app.dir)}` : ''}`));
    if (!app.report) {
      out.push(p.yellow(`  Could not be read: ${app.reason ?? 'the analysis failed'}`));
      continue;
    }
    const ids: Numbers = new Map(numbered.filter((x) => x.appId === app.id).map((x) => [x.item.id, numbered.indexOf(x) + 1]));
    const text = renderReport(app.report, options, ids)
      .split('\n')
      .slice(2) // the app's own "App Atlas check · name" line and the blank under it
      .join('\n')
      .trimEnd();
    out.push(text);
  }
  return out.join('\n') + '\n';
}

/**
 * The "this answer is wrong" draft for `check --wrong`: the text first, so the owner sees
 * exactly what would be shared, then the link that opens it as a GitHub issue they
 * submit themselves. Nothing is sent from here.
 */
export function renderWrongAnswer(issue: WrongAnswerIssue): string {
  return [
    'This is what the issue would say. Nothing has been sent.',
    '',
    issue.title,
    '',
    issue.body,
    '',
    'To file it, open this link. GitHub shows it as a draft first, and you can edit it before you submit:',
    issue.url,
    '',
  ].join('\n');
}

/** One item's fix prompt, ready to paste, for `check --prompt`. */
export function renderPrompt(item: ReportItem): string {
  return (item.fixPrompt ?? '').trim() + '\n';
}

// ---------------------------------------------------------------------------

function clampWidth(width: number | undefined): number {
  return Math.max(60, Math.min(110, width ?? 100));
}

/** Visible length, ignoring colour codes. */
function visible(text: string): number {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, '').length;
}

function truncate(text: string, room: number): string {
  return text.length <= room ? text : `${text.slice(0, Math.max(1, room - 1))}…`;
}

/**
 * Wraps text to the width, the first line after `first` (default: `indent`), the rest
 * after `indent`. Words are never split; a word longer than the line gets a line of its own.
 */
function wrap(text: string, width: number, indent: string, first = indent): string[] {
  const words = text.split(/ +/);
  const lines: string[] = [];
  let line = first;
  let empty = true;
  for (const word of words) {
    const lead = lines.length === 0 ? first : indent;
    if (!empty && visible(line) + 1 + visible(word) > width) {
      lines.push(line);
      line = indent + word;
      continue;
    }
    line = empty ? lead + word : `${line} ${word}`;
    empty = false;
  }
  lines.push(line);
  return lines;
}
