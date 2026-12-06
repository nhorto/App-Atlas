/**
 * @fileoverview The Report over MCP: `check` hands an agent the same report
 * `app-atlas check` prints, and `intend` records "this is intended" in `atlas.json`.
 *
 * An agent asked to "run an atlas check and fix what's real" needs three things in one
 * answer: what is wrong (with the receipt, so it can verify before it edits), the prompt
 * that says what to change, and which items are only couldn't-tells it should ask about
 * rather than "fix". The text answer is compact enough to sit in a transcript; the
 * structured half is the whole Report, so nothing has to be parsed out of prose.
 *
 * Like every tool on this server, neither analyzes: `check` reads the last analysis, and
 * `intend` writes the file and says to run `app-atlas check` to see it take effect.
 */
import path from 'node:path';
import { resolveTableRead, writeIntent } from '../analyze/intent.js';
import { secretEntryWords } from '../model/access.js';
import { fillReceiptCode } from '../check/source.js';
import { buildReport, findItem, numberedItems, type IntentAction, type Report, type ReportItem } from '../model/report.js';
import { protectAtlasSource } from '../model/source-disclosure.js';
import type { AtlasGraph } from '../model/graph.js';
import type { AtlasApp } from './atlas.js';
import type { ToolDefinition, ToolResult } from './tools.js';

const SCOPE = {
  type: 'string',
  description: 'In a monorepo, which app — its name as `app-atlas analyze` reported it. Leave it out in an ordinary repo.',
};

/** The two tool definitions, listed first in `tools/list`: `check` is where an agent should start. */
export const REPORT_TOOLS: ToolDefinition[] = [
  {
    name: 'check',
    description:
      'Start here. The App Atlas report for this app: is anything wrong, what exactly and how App Atlas knows, and ' +
      'what to do. Six fixed questions (strangers, other users’ data, secrets, the bill, webhooks, where data goes), ' +
      'at most five problems to look at first, each with its receipt (file, line, code) and a fix prompt; ' +
      '"couldn’t tell" items are honest gaps to ask the owner about, never problems to fix. Pass "prompt" (an ' +
      'item number or id) to get one item’s fix prompt. Read from the last analysis; run `app-atlas check` in a ' +
      'terminal after editing code to refresh it.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: SCOPE,
        prompt: { type: 'string', description: 'An item number (from this report) or id: return that item’s fix prompt only.' },
        all: { type: 'boolean', description: 'List every couldn’t-tell too, not just their count per question.' },
      },
    },
  },
  {
    name: 'intend',
    description:
      'Record in the project’s atlas.json that something the report raised is intended, so it stops being raised: ' +
      'an item (number or id from `check`) or a door ("POST /api/demo") open on purpose, a table whose rows are ' +
      'shared on purpose, a function that is the project’s own check ("guard"), or a public address pattern. A ' +
      'reason is required for doors and tables, and is what a reader sees instead of the warning. Only record what ' +
      'the owner has agreed to. App Atlas checks every entry against the code on the next run; run `app-atlas check` ' +
      'to see the effect.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: SCOPE,
        item: { type: 'string', description: 'An item number or id from `check`, or a door as written ("POST /api/demo").' },
        reason: { type: 'string', description: 'Why it is intended, in the owner’s words.' },
        guard: { type: 'string', description: 'A function name that is one of this project’s checks (requireTeam).' },
        public: { type: 'string', description: 'An address pattern that is public on purpose (/api/public/*).' },
        table: { type: 'string', description: 'A table whose rows are shared on purpose.' },
      },
    },
  },
];

/** The report for the app this call resolved to, with receipts' code lines filled in from disk. */
export function reportFor(graph: AtlasGraph, app: AtlasApp): Report {
  const atlas = protectAtlasSource({ meta: graph.meta, nodes: graph.allNodes(), edges: [] });
  return fillReceiptCode(buildReport(atlas), app.dir, atlas.meta.secretFindings);
}

/**
 * The `check` tool: the report as compact text plus the Report itself, or one item's fix
 * prompt when `prompt` names one.
 */
export function checkTool(graph: AtlasGraph, app: AtlasApp, args: { prompt?: string; all?: boolean }, footer: string[], envelope: Record<string, unknown>): ToolResult {
  const report = reportFor(graph, app);
  if (args.prompt) {
    const item = findItem(report, args.prompt);
    if (!item?.fixPrompt) {
      return { content: [{ type: 'text', text: item ? `${item.title} has no fix prompt.` : `No item "${args.prompt}" in this report.` }], isError: true };
    }
    return {
      content: [{ type: 'text', text: [item.fixPrompt, '', ...footer].join('\n') }],
      structuredContent: { ...envelope, item },
    };
  }
  return {
    content: [{ type: 'text', text: [...reportText(report, Boolean(args.all)), '', ...footer].join('\n') }],
    structuredContent: { ...envelope, report },
  };
}

/** The report in plain lines for a transcript: headline, look at this, the six questions. */
export function reportText(report: Report, all: boolean): string[] {
  const numbered = numberedItems(report);
  const number = new Map(numbered.map((item, i) => [item.id, i + 1]));
  const lines = [report.headline];
  if (!report.gate.readable && report.gate.reason) lines.push(report.gate.reason);
  const byId = new Map(numbered.map((item) => [item.id, item]));
  const look = report.lookAtThis.map((id) => byId.get(id)).filter((item): item is ReportItem => Boolean(item));
  if (look.length) {
    lines.push('', 'Look at this:');
    for (const item of look) {
      lines.push(`${number.get(item.id)}. ${item.title} — ${item.sentence}`);
      for (const r of item.receipt.slice(0, 3)) lines.push(`   ${r.path}:${r.line}${r.code ? `  ${r.code}` : ''}`);
    }
    const more = report.problemCount - look.length;
    if (more > 0) lines.push(`…and ${more} more ${more === 1 ? 'problem' : 'problems'} (numbers ${look.length + 1}–${report.problemCount}).`);
  }
  lines.push('', 'The six questions:');
  const mark = { problem: 'PROBLEM', 'couldnt-tell': "COULDN'T TELL", 'no-verdict': 'NOT ANSWERED', fine: 'FINE', 'not-applicable': 'N/A', info: 'INFO' } as const;
  for (const question of report.questions) {
    lines.push(`${question.number}. ${question.question} [${mark[question.status]}] ${question.answer}`);
    if (!all) continue;
    for (const item of question.items.filter((it) => it.kind === 'couldnt-tell')) {
      lines.push(`   ${number.get(item.id)}. ${item.title} — ${item.sentence}`);
    }
  }
  lines.push(
    '',
    'Call `check` with "prompt": <number> for that item’s fix prompt. Problems are proven with a receipt; ' +
      'couldn’t-tells are questions for the owner, not things to fix unasked. Record an owner’s "this is intended" with `intend`.',
  );
  for (const warning of report.intentWarnings) lines.push(`! ${warning}`);
  return lines;
}

/**
 * The `intend` tool: works out the entry (from an item, a door, or `guard` / `public` /
 * `table`) and writes it with `writeIntent`. Never analyzes; says how to see the effect.
 */
export function intendTool(
  graph: AtlasGraph,
  app: AtlasApp,
  repoRoot: string,
  args: { item?: string; reason?: string; guard?: string; public?: string; table?: string },
  footer: string[],
  envelope: Record<string, unknown>,
): ToolResult {
  const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });
  const reason = args.reason?.trim() && !/<say why>|<why>/.test(args.reason) ? args.reason.trim() : undefined;
  let action: IntentAction | null = null;
  if (args.guard) action = { key: 'guards', value: args.guard };
  else if (args.public) action = { key: 'public', value: args.public };
  else if (args.table) action = { key: 'tables', value: args.table.trim().replace(/ table$/i, '') };
  else if (args.item) {
    const item = findItem(reportFor(graph, app), args.item);
    if (item?.intent) action = item.intent;
    else if (item) return fail(`${item.title} can't be marked intended.`);
    else if (/^([A-Za-z]+ )?\//.test(args.item.trim())) action = { key: 'intended', value: args.item.trim() };
    else return fail(`No item "${args.item}" in this report, and it isn't a door ("POST /api/x").`);
  } else return fail('Say what is intended: "item", "guard", "public" or "table".');
  if (action.key === 'intended' || action.key === 'tables' || action.key === 'secrets') {
    if (!reason) return fail('A reason is required: it is what a reader of the report sees instead of the warning.');
    action = { ...action, reason };
  }
  let written;
  try {
    if (action.key === 'tables') {
      const table = resolveTableRead(graph.allNodes(), action.value);
      if (!table) return fail(`App Atlas found no table or view named ${action.value}.`);
      action = { ...action, value: table.name, read: table.read };
    }
    written = writeIntent(app.dir, action, path.resolve(repoRoot) === path.resolve(app.dir) ? null : repoRoot);
  } catch (err) {
    return fail((err as Error).message);
  }
  const text = [
    `${written.changed ? 'Recorded' : 'Already recorded'} in ${written.file}: ${action.key === 'secrets' ? `${secretEntryWords(action.value)} on purpose` : `${action.key} ${action.value}`}${action.reason ? ` — ${action.reason}` : ''}.`,
    'Run `app-atlas check` in a terminal to see what changed; App Atlas checks the entry against the code on that run.',
    '',
    ...footer,
  ].join('\n');
  return { content: [{ type: 'text', text }], structuredContent: { ...envelope, file: written.file, changed: written.changed, entry: action } };
}
