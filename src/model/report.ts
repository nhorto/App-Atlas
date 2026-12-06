/**
 * @fileoverview The Report: the six questions someone launching an app actually asks,
 * answered from what the analyzer already found.
 *
 * App Atlas used to open on a diagram and a page of counts, and people closed it without
 * learning whether anything was wrong ("no so-what"). The council settled on a report in
 * words as the home screen, with the map as the proof behind each line (synthesis §3.6,
 * §4). This file is that report's single source: `app-atlas check` prints it, the browser
 * opens on it, the `/atlas` skill and MCP hand it to an agent. One builder, so the four
 * never disagree about what is wrong.
 *
 * The six questions are fixed, in a fixed order, because a reader learns them once and
 * then reads any app the same way (Fable's argument): strangers, other users' data,
 * secrets in the browser, the bill, webhooks, where data goes. Each gets a status and the
 * items behind it. "Couldn't tell" has its own honest home under each question and is
 * never shown as a problem.
 *
 * Nothing here decides anything new. Every item restates a verdict the analyzer reached
 * (a door's `access`, a table's rules, a secret finding), so the zero-false-red gate the
 * corpus enforces on those verdicts is also the gate on this report. If a sentence here
 * would need a fact the analyzer doesn't have, it belongs in the analyzer, not here.
 */
import { broadTableWrite, TABLE_OPERATIONS, writableEntitlementLine } from './tables.js';
import type { TableRules, WritableEntitlement } from './tables.js';
import type {
  AccessCounts,
  AccessGate,
  Atlas,
  AtlasNode,
  CodeSite,
  DoorAccess,
  EndpointMeta,
  SecretFinding,
  ServiceMeta,
  StoreMeta,
} from './types.js';

/** Bumped when the report's JSON shape changes incompatibly (the skill and the browser read it). */
export const REPORT_FORMAT = 1;

/** The six launch questions, by a stable id a script can rely on. */
export type QuestionId = 'strangers' | 'other-users' | 'secrets' | 'bill' | 'webhooks' | 'data-goes';

/**
 * How one question came out.
 *
 * - `problem`: at least one item App Atlas can prove, with the stranger sentence or a table rule.
 * - `couldnt-tell`: nothing proven, but something it couldn't read far enough to clear.
 * - `fine`: it looked, could read everything relevant, and found nothing.
 * - `not-applicable`: nothing to ask about (no webhooks, no paid services).
 * - `no-verdict`: the verdict gate is closed — App Atlas can't read how this app takes
 *   requests, so it won't answer the door questions at all (see `AccessGate`).
 * - `info`: question 6, which describes rather than judges.
 */
export type QuestionStatus = 'problem' | 'couldnt-tell' | 'fine' | 'not-applicable' | 'no-verdict' | 'info';

/** What a line under a question is: something proven, an honest gap, or a plain fact (question 6). */
export type ItemKind = 'problem' | 'couldnt-tell' | 'info';

/** One piece of evidence: where to look, and the code as written. */
export interface ReceiptLine {
  path: string;
  line: number;
  /** The expression as written, trimmed. Absent when the analyzer kept only the location. */
  code?: string;
}

/**
 * What pressing "This is intended" writes to the project's `atlas.json`. The analyzer
 * reads it on the next run (see `IntentFile`), so the item stops being raised and the
 * door shows as open on purpose, with the reason the owner gave.
 *
 * - `intended`: one door, `"POST /api/demo": "<reason>"`.
 * - `guards`: a function name that is the project's own check (for "calls requireX, which
 *   is named like a check, but App Atlas couldn't read it").
 * - `public`: a route pattern that is open on purpose.
 */
export interface IntentAction {
  key: 'intended' | 'guards' | 'public';
  /** The door (`POST /api/demo`), the function name, or the pattern. */
  value: string;
  /** A starting reason for `intended`, for the person or agent to edit. */
  reason?: string;
}

/** One line under a question. */
export interface ReportItem {
  /** Stable across runs while the thing it is about exists: `strangers:POST /api/favorite`. */
  id: string;
  question: QuestionId;
  kind: ItemKind;
  /** What it is about, short: `POST /api/favorite`, `tasks table`, `STRIPE_SECRET_KEY`. */
  title: string;
  /** The finding in one or two plain sentences — the stranger sentence, a table rule, a gap. */
  sentence: string;
  /** How App Atlas knows: the lines a reader can open. Never empty for a `problem`. */
  receipt: ReceiptLine[];
  /** Text to paste into a coding agent. Present on problems and on gaps an agent can resolve. */
  fixPrompt?: string;
  /** What "This is intended" would record, when the thing can be declared intended. */
  intent?: IntentAction;
  /** The atlas node "Show me" opens the map on. */
  nodeId: string | null;
  /** Higher sorts first within "look at this". Problems only. */
  weight: number;
}

/** One of the six questions and everything under it. */
export interface ReportQuestion {
  id: QuestionId;
  /** 1–6, the order every surface shows them in. */
  number: number;
  /** The question as a reader would ask it. */
  question: string;
  status: QuestionStatus;
  /** The answer in one line: "2 doors let anyone change data", "No secret keys reach the browser". */
  answer: string;
  /** Every item, problems first, then gaps, then info. */
  items: ReportItem[];
}

/** The whole report. */
export interface Report {
  format: typeof REPORT_FORMAT;
  app: string;
  root: string;
  generatedAt: string;
  toolVersion: string;
  /** The commit analyzed, when the repo is under git. */
  commit: string | null;
  /** One line: "2 problems to look at · 5 things App Atlas couldn't tell". */
  headline: string;
  /** Whether door verdicts could be given at all; the reason when not. */
  gate: AccessGate;
  /** The door tally behind the door questions. */
  doors: AccessCounts | null;
  /** Always six, in order. */
  questions: ReportQuestion[];
  /** Ids of the problems to look at first: at most five, most serious first. */
  lookAtThis: string[];
  /** How many problems there are in all, so a surface can say "and 3 more". */
  problemCount: number;
  couldntTellCount: number;
}

/** The questions' words, in order. One table so the CLI, browser, skill and MCP say the same thing. */
export const QUESTIONS: { id: QuestionId; question: string }[] = [
  { id: 'strangers', question: 'Can strangers get in where they shouldn’t?' },
  { id: 'other-users', question: 'Can one user see or change another user’s data?' },
  { id: 'secrets', question: 'Does a secret key reach the browser or the repo?' },
  { id: 'bill', question: 'Can someone run up your bill?' },
  { id: 'webhooks', question: 'Do payment and webhook doors check who is calling?' },
  { id: 'data-goes', question: 'Where does your users’ data go?' },
];

/** The most problems "look at this" shows. More than five and nobody reads the sixth (GPT's restraint). */
export const LOOK_AT_THIS_MAX = 5;

/** Service categories that cost money or act in the owner's name when called. Matches `access.ts`. */
const PAID = new Set(['ai', 'payments', 'email', 'sms']);

/** How serious each question's problems are, for ordering "look at this". */
const QUESTION_WEIGHT: Record<QuestionId, number> = {
  secrets: 60,
  'other-users': 50,
  strangers: 40,
  bill: 35,
  webhooks: 30,
  'data-goes': 0,
};

/**
 * Builds the report from an atlas. Pure: everything it says comes from `atlas`, so the
 * same atlas always gives the same report — the "same answer every run" the council
 * named as App Atlas's reason to exist (synthesis §5).
 */
export function buildReport(atlas: Atlas): Report {
  const { meta, nodes } = atlas;
  const gate: AccessGate = meta.stats.accessGate ?? { readable: true, reason: null };
  const doors = doorNodes(nodes);
  const paidServices = new Set(
    nodes
      .filter((n) => n.kind === 'service' && PAID.has((n.meta as unknown as ServiceMeta).category))
      .map((n) => n.name.toLowerCase()),
  );

  const items: ReportItem[] = [];
  for (const { node, meta: door } of doors) items.push(...doorItems(node, door, paidServices));
  for (const node of nodes) items.push(...tableItems(node));
  items.push(...secretItems(meta.secretFindings ?? []));
  items.push(...dataGoesItems(nodes));

  const byQuestion = new Map<QuestionId, ReportItem[]>(QUESTIONS.map(({ id }) => [id, []]));
  for (const item of dedupe(items)) byQuestion.get(item.question)!.push(item);

  const questions: ReportQuestion[] = QUESTIONS.map(({ id, question }, i) => {
    const list = sortItems(byQuestion.get(id)!);
    const status = statusFor(id, list, gate, doors, paidServices);
    return { id, number: i + 1, question, status, answer: answerFor(id, status, list, gate), items: list };
  });

  const problems = questions.flatMap((q) => q.items.filter((it) => it.kind === 'problem'));
  const gaps = questions.flatMap((q) => q.items.filter((it) => it.kind === 'couldnt-tell'));
  const lookAtThis = [...problems]
    .sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id))
    .slice(0, LOOK_AT_THIS_MAX)
    .map((it) => it.id);

  return {
    format: REPORT_FORMAT,
    app: meta.name,
    root: meta.root,
    generatedAt: meta.generatedAt,
    toolVersion: meta.toolVersion,
    commit: meta.vcs?.commit ?? null,
    headline: headlineFor(problems.length, gaps.length, gate),
    gate,
    doors: meta.stats.access ?? null,
    questions,
    lookAtThis,
    problemCount: problems.length,
    couldntTellCount: gaps.length,
  };
}

// ---------------------------------------------------------------------------
// Doors (questions 1, 2, 4, 5)
// ---------------------------------------------------------------------------

interface Door {
  node: AtlasNode;
  meta: EndpointMeta;
}

/** Doors with an access verdict, leaving out the ones only tests declare (as `tallyAccess` does). */
function doorNodes(nodes: AtlasNode[]): Door[] {
  const out: Door[] = [];
  for (const node of nodes) {
    if (node.kind !== 'endpoint') continue;
    const meta = node.meta as unknown as EndpointMeta;
    if (!meta.access || node.zone === 'test') continue;
    out.push({ node, meta });
  }
  return out;
}

/** How a door is read aloud: `POST /api/users`, or its route or name when it has no method. */
export function doorTitle(meta: EndpointMeta, node: AtlasNode): string {
  if (meta.method && meta.route && meta.method !== 'PAGE' && meta.method !== 'ACTION') return `${meta.method} ${meta.route}`;
  return meta.route ?? node.name;
}

/**
 * Which question a door's verdict answers. The reason text is the analyzer's stranger
 * sentence, so the shape it names decides: a user id the caller chooses is another
 * user's data (2); a paid service is the bill (4); a webhook is question 5; anything
 * else a stranger can do is question 1.
 */
function doorQuestion(meta: EndpointMeta, access: DoorAccess, paid: Set<string>): QuestionId {
  if (meta.endpointKind === 'webhook') return 'webhooks';
  const reason = access.reason;
  if (/for any user id they choose|takes a user id from the request/.test(reason)) return 'other-users';
  if (meta.supabaseFunction?.effects.some((e) => e.kind === 'paid')) return 'bill';
  const called = /(?:will|make it) call ([^.(,]+?)(?:[.(,]| —|$)/.exec(reason)?.[1]?.trim().toLowerCase();
  if (called && (paid.has(called) || [...paid].some((p) => called.includes(p)))) return 'bill';
  return 'strangers';
}

function doorItems(node: AtlasNode, meta: EndpointMeta, paid: Set<string>): ReportItem[] {
  const access = meta.access!;
  if (access.verdict !== 'open' && access.verdict !== 'unknown') return [];
  const question = doorQuestion(meta, access, paid);
  const title = doorTitle(meta, node);
  const receipt = receiptOf(access.receipt);
  const sentence = capitalize(access.reason) + (access.reason.endsWith('.') ? '' : '.');
  if (access.verdict === 'open') {
    return [
      {
        id: `${question}:${title}`,
        question,
        kind: 'problem',
        title,
        sentence,
        receipt,
        fixPrompt: doorFixPrompt(title, sentence, receipt, question),
        intent: { key: 'intended', value: title, reason: 'open on purpose: <say why>' },
        nodeId: node.id,
        weight: QUESTION_WEIGHT[question] + (/write|change|delete/.test(access.reason) ? 5 : 0),
      },
    ];
  }
  // "Calls requireX, which is named like a check, but App Atlas couldn't read it" is the
  // gap an agent closes best: it reads requireX and, if it refuses, proposes the guard.
  const named = /calls (\w[\w.]*), which is named like a check|calls (\w[\w.]*) first/.exec(access.reason);
  const guard = named?.[1] ?? named?.[2];
  return [
    {
      id: `${question}:${title}`,
      question,
      kind: 'couldnt-tell',
      title,
      sentence,
      receipt,
      fixPrompt: gapPrompt(title, sentence, receipt, guard),
      intent: guard
        ? { key: 'guards', value: guard.split('.').pop()! }
        : { key: 'intended', value: title, reason: 'open on purpose: <say why>' },
      nodeId: node.id,
      weight: 0,
    },
  ];
}

// ---------------------------------------------------------------------------
// Tables (questions 1 and 2)
// ---------------------------------------------------------------------------

/**
 * A table's row rules, said the way Fable framed them: one line per table, "tasks: any
 * signed-in user can change every row". A broad write is a problem — strangers when the
 * public key is enough, other users when signing in is. A broad read is couldn't tell
 * (a product list is meant to be read; a read alone is not red, as with doors). A column
 * a user can change that the database trusts for access is question 2.
 */
function tableItems(node: AtlasNode): ReportItem[] {
  if (node.kind !== 'type') return [];
  const meta = node.meta as { typeKind?: string; tableRules?: TableRules; writableEntitlements?: WritableEntitlement[] };
  if (meta.typeKind !== 'table') return [];
  const out: ReportItem[] = [];
  const rules = meta.tableRules;
  if (rules) {
    const writes = TABLE_OPERATIONS.flatMap((op) => {
      const line = broadTableWrite(node.name, op, rules[op].kind);
      return line ? [{ op, line, rule: rules[op] }] : [];
    });
    if (writes.length) {
      const strangers = writes.some((w) => w.rule.kind === 'public-write');
      const question: QuestionId = strangers ? 'strangers' : 'other-users';
      const sentence = capitalize(joinAnd(writes.map((w) => w.line))) + '.';
      const receipt = receiptOf(writes.flatMap((w) => w.rule.receipt));
      out.push({
        id: `${question}:table ${node.name}`,
        question,
        kind: 'problem',
        title: `${node.name} table`,
        sentence,
        receipt,
        fixPrompt: tableFixPrompt(node.name, sentence, receipt),
        nodeId: node.id,
        weight: QUESTION_WEIGHT[question] + 8,
      });
    } else if (rules.select.kind === 'no-rls') {
      const receipt = receiptOf(rules.select.receipt);
      const sentence = `Row security is off on ${node.name}, so anyone with your app's public key can read and change every row.`;
      out.push({
        id: `strangers:table ${node.name}`,
        question: 'strangers',
        kind: 'problem',
        title: `${node.name} table`,
        sentence,
        receipt,
        fixPrompt: tableFixPrompt(node.name, sentence, receipt),
        nodeId: node.id,
        weight: QUESTION_WEIGHT.strangers + 8,
      });
    } else if (rules.select.kind === 'public-read' || rules.select.kind === 'signed-in-all-rows') {
      const question: QuestionId = rules.select.kind === 'public-read' ? 'strangers' : 'other-users';
      const receipt = receiptOf(rules.select.receipt);
      const who = rules.select.kind === 'public-read' ? "Anyone with your app's public key" : 'Any signed-in user';
      const readLine = `${who} can read every row in ${node.name}.`;
      out.push({
        id: `${question}:table ${node.name}`,
        question,
        kind: 'couldnt-tell',
        title: `${node.name} table`,
        sentence: `${readLine} Couldn't tell whether that data is meant to be shared.`,
        receipt,
        fixPrompt: tableFixPrompt(node.name, readLine, receipt),
        nodeId: node.id,
        weight: 0,
      });
    }
  }
  for (const finding of meta.writableEntitlements ?? []) {
    const sentence = writableEntitlementLine(node.name, finding) + ', so a user can give themselves more access.';
    const receipt = receiptOf(finding.receipt);
    out.push({
      id: `other-users:column ${node.name}.${finding.column}`,
      question: 'other-users',
      kind: 'problem',
      title: `${node.name}.${finding.column}`,
      sentence,
      receipt,
      fixPrompt: tableFixPrompt(node.name, sentence, receipt),
      nodeId: node.id,
      weight: QUESTION_WEIGHT['other-users'] + 10,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Secrets (question 3)
// ---------------------------------------------------------------------------

/** Each place a secret is exposed. The value is never in the report, only where it is. */
function secretItems(findings: SecretFinding[]): ReportItem[] {
  return findings.map((f) => {
    const sentence =
      f.kind === 'browser-secret-reference'
        ? `${f.name} is used in code that ships to the browser, so anyone who opens your site can copy it.`
        : `A ${f.name.replace(/ literal$/, '')} is written into ${f.path} and committed, so anyone who can see the code has it.`;
    const receipt = [{ path: f.path, line: f.line }];
    return {
      id: `secrets:${f.name}@${f.path}:${f.line}`,
      question: 'secrets' as const,
      kind: 'problem' as const,
      title: f.kind === 'browser-secret-reference' ? f.name : `${f.path}:${f.line}`,
      sentence,
      receipt,
      fixPrompt: prompt([
        `App Atlas found a secret exposed: ${sentence}`,
        `Where: ${receiptText(receipt)}`,
        'Move it to server-only code or an environment variable that is never sent to the browser, and remove it from the repo. ' +
          'Then tell me to rotate the key with the provider, because anyone who saw it may still have it. Do not print the key’s value.',
      ]),
      nodeId: null,
      weight: QUESTION_WEIGHT.secrets,
    };
  });
}

// ---------------------------------------------------------------------------
// Where data goes (question 6)
// ---------------------------------------------------------------------------

/** The outside services and stores the app talks to: a description, never a judgement. */
function dataGoesItems(nodes: AtlasNode[]): ReportItem[] {
  const out: ReportItem[] = [];
  for (const node of nodes) {
    if (node.kind === 'service') {
      const meta = node.meta as unknown as ServiceMeta;
      if (!meta.external) continue;
      out.push(info(node, `${node.name} (${meta.category})`, `Your app sends data to ${node.name}.`, meta.sites));
    } else if (node.kind === 'store') {
      const meta = node.meta as unknown as StoreMeta;
      const tables = meta.tables.length ? `: ${meta.tables.slice(0, 6).join(', ')}${meta.tables.length > 6 ? '…' : ''}` : '';
      out.push(info(node, node.name, `Your app keeps data in ${node.name}${tables}.`, meta.sites));
    }
  }
  return out;
}

function info(node: AtlasNode, title: string, sentence: string, sites: CodeSite[]): ReportItem {
  return {
    id: `data-goes:${node.id}`,
    question: 'data-goes',
    kind: 'info',
    title,
    sentence,
    receipt: receiptOf(sites.slice(0, 1)),
    nodeId: node.id,
    weight: 0,
  };
}

// ---------------------------------------------------------------------------
// Status, answers, headline
// ---------------------------------------------------------------------------

function statusFor(
  id: QuestionId,
  items: ReportItem[],
  gate: AccessGate,
  doors: Door[],
  paid: Set<string>,
): QuestionStatus {
  if (id === 'data-goes') return 'info';
  if (items.some((it) => it.kind === 'problem')) return 'problem';
  const doorQuestion = id === 'strangers' || id === 'other-users' || id === 'bill' || id === 'webhooks';
  if (doorQuestion && !gate.readable) return 'no-verdict';
  if (items.some((it) => it.kind === 'couldnt-tell')) return 'couldnt-tell';
  if (id === 'webhooks' && !doors.some((d) => d.meta.endpointKind === 'webhook')) return 'not-applicable';
  if (id === 'bill' && paid.size === 0) return 'not-applicable';
  if (id === 'strangers' && doors.length === 0) return 'not-applicable';
  return 'fine';
}

const NOUNS: Record<QuestionId, [string, string]> = {
  strangers: ['place a stranger can get in', 'places a stranger can get in'],
  'other-users': ['way one user can reach another’s data', 'ways one user can reach another’s data'],
  secrets: ['secret exposed', 'secrets exposed'],
  bill: ['door anyone can use to spend your money', 'doors anyone can use to spend your money'],
  webhooks: ['webhook that doesn’t check its sender', 'webhooks that don’t check their sender'],
  'data-goes': ['place', 'places'],
};

const FINE: Record<QuestionId, string> = {
  strangers: 'No — every door App Atlas found is checked or open on purpose.',
  'other-users': 'Nothing found that lets one user reach another’s data.',
  secrets: 'No secret keys found in browser code or committed files.',
  bill: 'No paid service can be reached without a check.',
  webhooks: 'Every webhook checks who sent it.',
  'data-goes': '',
};

const NOT_APPLICABLE: Record<QuestionId, string> = {
  strangers: 'App Atlas found no doors into this app.',
  'other-users': '',
  secrets: '',
  bill: 'App Atlas found no paid services (AI, payments, email, SMS).',
  webhooks: 'App Atlas found no webhooks.',
  'data-goes': '',
};

function answerFor(id: QuestionId, status: QuestionStatus, items: ReportItem[], gate: AccessGate): string {
  const problems = items.filter((it) => it.kind === 'problem').length;
  const gaps = items.filter((it) => it.kind === 'couldnt-tell').length;
  const gapNote = gaps ? ` (and ${gaps} App Atlas couldn’t tell about)` : '';
  switch (status) {
    case 'problem':
      return `${problems} ${NOUNS[id][problems === 1 ? 0 : 1]}${gapNote}.`;
    case 'couldnt-tell':
      return `Nothing proven, but App Atlas couldn’t tell about ${gaps} ${gaps === 1 ? 'thing' : 'things'}.`;
    case 'no-verdict':
      return gate.reason ?? 'App Atlas can’t read how this app takes requests, so it won’t guess.';
    case 'not-applicable':
      return NOT_APPLICABLE[id];
    case 'info':
      return items.length
        ? `${items.length} ${items.length === 1 ? 'place' : 'places'}: ${items.map((it) => it.title.replace(/ \(.*\)$/, '')).slice(0, 5).join(', ')}${items.length > 5 ? '…' : ''}.`
        : 'App Atlas found no outside services or stores.';
    default:
      return FINE[id];
  }
}

function headlineFor(problems: number, gaps: number, gate: AccessGate): string {
  const parts: string[] = [];
  parts.push(problems ? `${problems} ${problems === 1 ? 'problem' : 'problems'} to look at` : 'No problems found');
  if (gaps) parts.push(`${gaps} ${gaps === 1 ? 'thing' : 'things'} App Atlas couldn’t tell`);
  if (!gate.readable) parts.push('door questions not answered (see why)');
  return parts.join(' · ');
}

// ---------------------------------------------------------------------------
// Fix prompts — written to be pasted into a coding agent as they are
// ---------------------------------------------------------------------------

function doorFixPrompt(title: string, sentence: string, receipt: ReceiptLine[], question: QuestionId): string {
  const goal: Record<QuestionId, string> = {
    strangers: 'Make this door turn away callers who are not signed in (or not allowed), before it does any work, using the check the rest of the app already uses.',
    'other-users': 'Make this door use the signed-in caller’s own id (from the session), not an id sent in the request, or refuse when they differ.',
    bill: 'Make this door require a signed-in caller before it calls the paid service, or put a strict per-user limit in front of it.',
    webhooks: 'Verify the sender’s signature with the provider’s SDK and the signing secret before doing anything with the request.',
    secrets: '',
    'data-goes': '',
  };
  return prompt([
    `App Atlas found a problem at ${title}: ${sentence}`,
    `Evidence: ${receiptText(receipt)}`,
    goal[question],
    'If this door is meant to be open to everyone, don’t change the code: tell me, and add it to atlas.json under "intended" with the reason.',
    'Then run `npx @app-atlas/cli check` and confirm this item is gone.',
  ]);
}

function gapPrompt(title: string, sentence: string, receipt: ReceiptLine[], guard: string | undefined): string {
  return prompt([
    `App Atlas couldn’t tell whether ${title} is protected: ${sentence}`,
    `Evidence: ${receiptText(receipt)}`,
    guard
      ? `Read ${guard}. If it really turns away callers who aren’t allowed (throws, returns 401/403, or redirects to sign-in), propose adding "${guard.split('.').pop()}" to "guards" in atlas.json. If it doesn’t, tell me what it does.`
      : 'Read the code behind this door and tell me who can use it. If it should be protected and isn’t, propose a fix. If it is open on purpose, propose an "intended" entry in atlas.json with the reason.',
    'Don’t change anything until I agree. Then run `npx @app-atlas/cli check` again.',
  ]);
}

function tableFixPrompt(table: string, sentence: string, receipt: ReceiptLine[]): string {
  return prompt([
    `App Atlas found a problem with the ${table} table’s row rules: ${sentence}`,
    `Evidence: ${receiptText(receipt)}`,
    'Write a new migration that limits these policies to the rows the signed-in user owns (for example `auth.uid() = user_id`), keeping anything that must stay public read-only. Don’t edit old migrations.',
    'Then run `npx @app-atlas/cli check` and confirm this item is gone.',
  ]);
}

function prompt(lines: string[]): string {
  return lines.filter(Boolean).join('\n\n');
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function receiptOf(sites: CodeSite[]): ReceiptLine[] {
  const seen = new Set<string>();
  const out: ReceiptLine[] = [];
  for (const site of sites) {
    const key = `${site.path}:${site.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(site.snippet ? { path: site.path, line: site.line, code: site.snippet } : { path: site.path, line: site.line });
  }
  return out;
}

function receiptText(receipt: ReceiptLine[]): string {
  return receipt.map((r) => `${r.path}:${r.line}${r.code ? ` (\`${r.code}\`)` : ''}`).join(', ') || 'none recorded';
}

/** Two doors with the same title (a route declared twice) are one line to a reader. */
function dedupe(items: ReportItem[]): ReportItem[] {
  const byId = new Map<string, ReportItem>();
  for (const item of items) {
    const prev = byId.get(item.id);
    if (!prev || (prev.kind !== 'problem' && item.kind === 'problem')) byId.set(item.id, item);
  }
  return [...byId.values()];
}

const KIND_ORDER: Record<ItemKind, number> = { problem: 0, 'couldnt-tell': 1, info: 2 };

function sortItems(items: ReportItem[]): ReportItem[] {
  return [...items].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || b.weight - a.weight || a.title.localeCompare(b.title));
}

function capitalize(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}

function joinAnd(parts: string[]): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}
