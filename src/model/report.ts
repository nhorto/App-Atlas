/**
 * @fileoverview The Report: the six questions someone launching an app actually asks,
 * answered from what the analyzer already found.
 *
 * App Atlas used to open on a diagram and a page of counts, and people closed it without
 * learning whether anything was wrong ("no so-what"). The council settled on a report in
 * words as the home screen, with the map as the proof behind each line (synthesis §3.6,
 * §4). This file is that report's single source: `app-atlas check` prints it, the browser
 * opens on it, the `/atlas` skill and MCP hand it to an agent, and ATLAS.md leads with it.
 * One builder, so the surfaces never disagree about what is wrong.
 *
 * The six questions are fixed, in a fixed order, because a reader learns them once and
 * then reads any app the same way (Fable's argument): strangers, other users' data,
 * secrets in the browser, the bill, webhooks, where data goes. Each gets a status and the
 * items behind it. "Couldn't tell" has its own honest home under each question and is
 * never shown as a problem.
 *
 * One problem can answer more than one question, and is listed under each so that every
 * question's answer is true on its own: a door anyone can use to spend your AI credits is
 * a place a stranger gets in (question 1) *and* a way to run up your bill (question 4).
 * It is still one problem — one id, counted once, shown once under "look at this".
 *
 * Nothing here decides anything new. Every item restates a verdict the analyzer reached
 * (a door's `access` and its structured `effect`, a table's rules, a secret finding), so
 * the zero-false-red gate the corpus enforces on those verdicts is also the gate on this
 * report. If a sentence here would need a fact the analyzer doesn't have, it belongs in
 * the analyzer, not here — which is why no sentence is ever parsed for meaning.
 */
import { secretEntry } from './access.js';
import { skippedLanguagesNote } from './coverage.js';
import { redactCredentialValues } from './credentials.js';
import { TABLE_OPERATIONS, TABLE_READ_LABEL, TABLE_READ_WIDENED, tablePrivilegeAudience, tableReadAudience } from './tables.js';
import type { TableOperation, TableReadAudience, TableRuleKind, TableRules } from './tables.js';
import type {
  AccessCounts,
  AccessGate,
  Atlas,
  AtlasNode,
  CodeSite,
  DoorAccess,
  DoorEffect,
  EndpointMeta,
  SecretFinding,
  ServiceMeta,
  StoreMeta,
  TypeMeta,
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
 * reads it on the next run (see `IntentFile`), so the item stops being raised and shows
 * the reason the owner gave instead.
 *
 * - `intended`: one door, `"POST /api/demo": "<reason>"`.
 * - `guards`: a function name that is the project's own check (for "calls requireX, which
 *   is named like a check, but App Atlas couldn't read it").
 * - `public`: a route pattern that is open on purpose.
 * - `tables`: a table whose rows are shared on purpose, with a read audience and reason — the answer
 *   to "anyone can read every row in menu; couldn't tell whether that is meant".
 * - `secrets`: one credential a door sends to the browser on purpose, named by the door
 *   and the credential: `"GET /rotate#PARTNER_SECRET": "<reason>"`. Only that: the same
 *   door sending another credential is still raised, and the door's own checks and every
 *   other question about it are untouched.
 */
export interface IntentAction {
  key: 'intended' | 'guards' | 'public' | 'tables' | 'secrets';
  /** The door (`POST /api/demo`), the function name, the pattern, the table, or the door and credential (`GET /rotate#PARTNER_SECRET`). */
  value: string;
  /** A starting reason for `intended`, `tables` and `secrets`, for the person or agent to edit. */
  reason?: string;
  /** For a table or view, who the migrations currently allow to read all rows. */
  read?: TableReadAudience;
}

/** One line under a question. */
export interface ReportItem {
  /** Stable across runs while the thing it is about exists: `strangers:POST /api/notes`. */
  id: string;
  /** The question this item is mainly about; its id starts with it. */
  question: QuestionId;
  /**
   * Other questions this problem also answers, and is also listed under — an open door
   * that calls a paid API is filed under the bill and also under strangers. Absent when
   * there are none. The item is still one problem: count and show it once, by `id`.
   */
  also?: QuestionId[];
  kind: ItemKind;
  /** What it is about, short: `POST /api/notes`, `tasks table`, `STRIPE_SECRET_KEY`. */
  title: string;
  /** The finding in one or two plain sentences — the stranger sentence, a table rule, a gap. */
  sentence: string;
  /** How App Atlas knows: the lines a reader can open. Never empty for a `problem`. */
  receipt: ReceiptLine[];
  /** Text to paste into a coding agent. Present on problems and on gaps an agent can resolve. */
  fixPrompt?: string;
  /** What "This is intended" would record, when the thing can be declared intended. */
  intent?: IntentAction;
  /** The cells this table finding explains, so the grid can repeat the Report's answer. */
  tableOperations?: TableOperation[];
  /** The atlas node "Show me" opens the map on. */
  nodeId: string | null;
  /**
   * For a door: what the analyzer proved it does (writes, reads, calls a paid service, for
   * a user id the caller picks). `--since` compares it, so a door that was already open
   * and now also spends money is a new problem, not "nothing changed".
   */
  effect?: DoorEffect;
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
  /** Every item, problems first, then gaps, then info. A problem may also be under another question (`also`). */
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
  /** The operations shown in Tables, present when migrations provide table rules. */
  tables?: ReportTable[];
  coverage?: { skippedLanguages: string[] };
  /** Ids of the problems to look at first: at most five, most serious first. */
  lookAtThis: string[];
  /** How many distinct problems there are in all, so a surface can say "and 3 more". */
  problemCount: number;
  couldntTellCount: number;
  /**
   * What `atlas.json` says that matched nothing in this run, and anything wrong with the
   * file — an entry that went stale is said out loud rather than trusted.
   */
  intentWarnings: string[];
  /**
   * The doors and tables that are quiet because atlas.json says they are meant to be
   * like that (by atlas node id), and the keys sent to the browser on purpose (by item
   * id: they have no node). Lets a comparison say "marked intended" instead of "fixed"
   * when an item went away without any code changing.
   */
  markedIntended?: string[];
  /** Views whose current read audience an owner approved, named as in migrations. */
  approvedViews?: string[];
  /** Present only on `app-atlas check --since <ref>`: what changed against that commit. */
  since?: ReportDiff;
}

/** One table in the browser and terminal tables grid, with proof behind each operation. */
export interface ReportTable {
  id: string;
  name: string;
  cells: Record<TableOperation, ReportTableCell>;
}

/** An audience, its rule and the Report items that explain this cell. */
export interface ReportTableCell {
  label: 'Anyone' | 'Signed-in users' | 'Only their own rows' | 'Staff only' | 'Nobody' | "Couldn't tell";
  status: 'problem' | 'couldnt-tell' | 'fine';
  rule: string;
  receipt: ReceiptLine[];
  itemIds: string[];
  intended?: { reason: string; file: string };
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

/** How serious each question's problems are, for ordering "look at this". */
const QUESTION_WEIGHT: Record<QuestionId, number> = {
  secrets: 60,
  'other-users': 50,
  strangers: 40,
  bill: 35,
  webhooks: 30,
  'data-goes': 0,
};

/** Store clients that keep data on the visitor's own device: not a place data *goes*. */
export const ON_DEVICE = new Set(['localStorage', 'sessionStorage', 'IndexedDB', 'AsyncStorage']);

/**
 * Builds the report from an atlas. Pure: everything it says comes from `atlas`, so the
 * same atlas always gives the same report — the "same answer every run" the council
 * named as App Atlas's reason to exist (synthesis §5).
 */
export function buildReport(atlas: Atlas): Report {
  const { meta, nodes } = atlas;
  const gate: AccessGate = meta.stats.accessGate ?? { readable: true, reason: null };
  const doors = doorNodes(nodes);
  const paidServices = nodes.some((n) => n.kind === 'service' && PAID.has((n.meta as unknown as ServiceMeta).category));

  const items: ReportItem[] = [];
  // Two different doors can read the same aloud (a webhook and a route at one address, two
  // server actions with one name). Each stays its own item, told apart by its node.
  const titleCount = new Map<string, number>();
  for (const { node, meta: door } of doors) titleCount.set(doorTitle(door, node), (titleCount.get(doorTitle(door, node)) ?? 0) + 1);
  for (const { node, meta: door } of doors) items.push(...doorItems(node, door, (titleCount.get(doorTitle(door, node)) ?? 0) > 1));
  const tables: ReportTable[] = [];
  const approvedViews = new Set<string>();
  for (const node of nodes) {
    if (node.kind !== 'type' || node.meta.typeKind !== 'table') continue;
    const meta = node.meta as unknown as TypeMeta;
    const findings = tableItems(node, meta);
    items.push(...findings);
    if (meta.tableRules) tables.push(reportTable(node, meta.tableRules, findings, meta.sharedOnPurpose));
    for (const view of meta.exposedByViews ?? []) if (view.approved) approvedViews.add(view.view);
  }
  tables.sort((a, b) => a.name.localeCompare(b.name));
  items.push(...secretItems(meta.secretFindings ?? []));
  items.push(...dataGoesItems(nodes));

  const unique = dedupe(items);
  const byQuestion = new Map<QuestionId, ReportItem[]>(QUESTIONS.map(({ id }) => [id, []]));
  for (const item of unique) {
    byQuestion.get(item.question)!.push(item);
    for (const other of item.also ?? []) byQuestion.get(other)!.push(item);
  }

  const questions: ReportQuestion[] = QUESTIONS.map(({ id, question }, i) => {
    const list = sortItems(byQuestion.get(id)!);
    const status = statusFor(id, list, gate, doors, paidServices);
    return { id, number: i + 1, question, status, answer: answerFor(id, status, list, gate, doors), items: list };
  });

  if (meta.coverage?.skippedLanguages?.length) questions[0].answer += ` ${skippedLanguagesNote(meta.coverage)}`;

  const problems = unique.filter((it) => it.kind === 'problem');
  const gaps = unique.filter((it) => it.kind === 'couldnt-tell');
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
    ...(tables.length ? { tables } : {}),
    ...(approvedViews.size ? { approvedViews: [...approvedViews] } : {}),
    ...(meta.coverage?.skippedLanguages?.length ? { coverage: { skippedLanguages: meta.coverage.skippedLanguages } } : {}),
    lookAtThis,
    problemCount: problems.length,
    couldntTellCount: gaps.length,
    intentWarnings: meta.intentFile?.problems ?? [],
    markedIntended: nodes.filter((node) => {
      const access = (node.meta as unknown as EndpointMeta).access;
      if (node.kind === 'endpoint') return access?.verdict === 'intended-open' && access.source === 'intent-file';
      return node.kind === 'type' && Boolean((node.meta as { sharedOnPurpose?: unknown }).sharedOnPurpose);
    }).map((node) => node.id)
      // A key sent to the browser on purpose has no node of its own; its item id stands in.
      .concat(unique.filter((it) => isSentToBrowserItem(it) && it.kind === 'info').map((it) => it.id)),
  };
}

// ---------------------------------------------------------------------------
// Reading a report: every item once, and the numbers a reader types
// ---------------------------------------------------------------------------

/** Every item in the report once, in question order (a problem listed under two questions appears once). */
export function reportItems(report: Report): ReportItem[] {
  const seen = new Map<string, ReportItem>();
  for (const question of report.questions) {
    for (const item of question.items) if (!seen.has(item.id)) seen.set(item.id, item);
  }
  return [...seen.values()];
}

/**
 * The items a reader can ask for by number, in the order every surface numbers them:
 * "look at this" first (1–5), then the remaining problems, then the couldn't-tells in
 * question order. `app-atlas check --prompt 2` and the MCP tool both read this, so "2"
 * always means the same item.
 */
export function numberedItems(report: Report): ReportItem[] {
  const all = reportItems(report);
  const byId = new Map(all.map((item) => [item.id, item]));
  const first = report.lookAtThis.map((id) => byId.get(id)!).filter(Boolean);
  const shown = new Set(report.lookAtThis);
  const rest = all
    .filter((item) => item.kind === 'problem' && !shown.has(item.id))
    .sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id));
  const gaps = all.filter((item) => item.kind === 'couldnt-tell');
  return [...first, ...rest, ...gaps];
}

/**
 * Finds one item by what a person or agent typed: its number from `numberedItems`, its
 * exact id, or — when only one item is about it — a door or table as written
 * (`POST /api/x`, `tasks table`). Null when nothing, or more than one thing, matches.
 */
export function findItem(report: Report, wanted: string): ReportItem | null {
  const text = wanted.trim();
  const numbered = numberedItems(report);
  if (/^\d+$/.test(text)) return numbered[Number(text) - 1] ?? null;
  const all = reportItems(report);
  const exact = all.find((item) => item.id === text);
  if (exact) return exact;
  const loose = text.toLowerCase();
  const titled = all.filter((item) => item.kind !== 'info' && item.title.toLowerCase() === loose);
  return titled.length === 1 ? titled[0] : null;
}

// ---------------------------------------------------------------------------
// Doors (questions 1, 2, 4, 5)
// ---------------------------------------------------------------------------

/** Service categories that cost money or act in the owner's name when called. Matches `access.ts`. */
const PAID = new Set(['ai', 'payments', 'email', 'sms']);

interface Door {
  node: AtlasNode;
  meta: EndpointMeta;
}

/**
 * Doors with an access verdict, leaving out three that would only repeat something:
 *
 * - the ones only tests declare (as `tallyAccess` does);
 * - the table addresses Supabase publishes for every table (`/rest/v1/tasks`), which say
 *   the same thing as the table's own row rules — the report gives those once, per table;
 * - a Cloudflare Worker's catch-all entry (`/*`) when the routes behind it were read:
 *   those routes *are* its doors, each with its own verdict, and "couldn't tell" about the
 *   entry would be a second, vaguer line about the same requests.
 */
function doorNodes(nodes: AtlasNode[]): Door[] {
  const out: Door[] = [];
  const all = nodes.filter((node) => node.kind === 'endpoint').map((node) => ({ node, meta: node.meta as unknown as EndpointMeta }));
  const routed = all.some(({ meta }) => meta.endpointKind === 'http-route' && meta.framework !== 'Cloudflare Workers' && meta.route?.startsWith('/'));
  for (const { node, meta } of all) {
    if (!meta.access || node.zone === 'test' || meta.declaredInTest) continue;
    if (meta.framework === 'Supabase PostgREST') continue;
    if (routed && meta.framework === 'Cloudflare Workers' && /^\/\*?$/.test(meta.route ?? '')) continue;
    out.push({ node, meta });
  }
  return out;
}

/**
 * The `atlas.json` entry that names this door — `POST /api/demo`, or the bare address
 * when the door answers every method — or null when it has no address to name.
 */
function doorPattern(meta: EndpointMeta): string | null {
  if (!meta.route || !meta.route.startsWith('/')) return null;
  return meta.method && /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(meta.method) ? `${meta.method} ${meta.route}` : meta.route;
}

/**
 * How a door is read aloud: `POST /api/users`; a page as `/pricing page` (`home page (/)`);
 * a Supabase function by its name, `answer function`, which is how its owner knows it;
 * a server action as `updateEmail (server action)`. Also the door's part of the item id.
 */
export function doorTitle(meta: EndpointMeta, node: AtlasNode): string {
  if (meta.framework === 'Supabase Edge Function' && meta.route) {
    return `${meta.route.split('/').filter(Boolean).pop()} function`;
  }
  if (meta.method === 'PAGE' && meta.route) return meta.route === '/' ? 'home page (/)' : `${meta.route} page`;
  if (meta.method === 'ACTION' || meta.endpointKind === 'server-action') return `${node.name.replace(/\(\)$/, '')} (server action)`;
  if (meta.method && meta.route && meta.method !== 'ANY') return `${meta.method} ${meta.route}`;
  return meta.route ?? node.name;
}

/**
 * Which questions a door's verdict answers, read from the structured effect the analyzer
 * set (`DoorAccess.effect`) — never from the wording of its sentence.
 *
 * The main question is the most specific harm: a webhook is question 5, a paid service is
 * the bill (4), a user id the caller picks is another user's data (2), anything else is
 * question 1. Every door that is open *or* couldn't-tell is also a door a stranger might
 * get in by, so one filed under 2, 4 or 5 is listed under 1 as well — question 1 must
 * never answer "every door is checked" while a door is open or unknown. A webhook that
 * spends money (its proven effect is a paid service) is listed under the bill too. An
 * open door with a user id the caller picks is also question 2.
 */
export function doorQuestions(meta: EndpointMeta, access: DoorAccess): { question: QuestionId; also: QuestionId[] } {
  const effect = access.effect ?? (meta.supabaseFunction?.effects[0] ? { kind: meta.supabaseFunction.effects[0].kind, target: '' } : undefined);
  const question: QuestionId =
    meta.endpointKind === 'webhook' ? 'webhooks'
      : effect?.kind === 'paid' ? 'bill'
        : effect?.anyUserId ? 'other-users'
          : 'strangers';
  const also: QuestionId[] = [];
  if (access.verdict === 'open' || access.verdict === 'unknown') {
    if (question !== 'bill' && effect?.kind === 'paid') also.push('bill');
    if (access.verdict === 'open' && question !== 'other-users' && effect?.anyUserId) also.push('other-users');
    if (question !== 'strangers') also.push('strangers');
  }
  return { question, also };
}

/**
 * The report's lines for one door: a problem for an open door, a couldn't-tell for an
 * unknown one, nothing otherwise. `collides` says another door reads the same aloud, so
 * this one's id carries its node too and the two are never merged into one line.
 */
/**
 * A door the owner marked open on purpose in atlas.json that calls a paid service with
 * nothing in the code limiting it. "Open on purpose" answers who may come in, not how
 * often, so the bill question still raises it: as couldn't tell, not a problem, because
 * a limit can live outside the code (the host's rate limiting) where App Atlas can't see
 * it. Without this, recording intent turned a live cost risk into "No paid service can be
 * reached without a check".
 */
function intendedPaidItems(node: AtlasNode, meta: EndpointMeta, access: DoorAccess): ReportItem[] {
  if (access.source !== 'intent-file' || access.effect?.kind !== 'paid' || meta.limits?.length) return [];
  const title = doorTitle(meta, node);
  const target = access.effect.target;
  const receipt = receiptOf(access.receipt);
  const sentence = `You marked ${title} open on purpose: ${access.reason.replace(/[.\s]+$/, '')}. Anyone can still make it call ${target} as often as they like: App Atlas found no limit in the code, and couldn't tell whether one is set elsewhere.`;
  return [
    {
      id: `bill:${title}`,
      question: 'bill',
      kind: 'couldnt-tell',
      title,
      sentence,
      receipt,
      fixPrompt: prompt([
        `App Atlas says: ${sentence}`,
        `Evidence: ${receiptText(receipt)}`,
        `Keep the door open, but put a per-visitor limit in front of the ${target} call (for example a few calls per visitor per day), and check that a caller over the limit is turned away before the paid call. If a limit is already set outside the code (your host's rate limiting), tell me where instead of changing anything.`,
        'Then run `npx @app-atlas/cli check` again.',
      ]),
      nodeId: node.id,
      effect: { ...access.effect },
      weight: 0,
    },
  ];
}

function doorItems(node: AtlasNode, meta: EndpointMeta, collides = false): ReportItem[] {
  const access = meta.access!;
  if (access.verdict === 'intended-open') return intendedPaidItems(node, meta, access);
  if (access.verdict !== 'open' && access.verdict !== 'unknown') return [];
  const { question, also } = doorQuestions(meta, access);
  const title = doorTitle(meta, node);
  const id = collides ? `${question}:${title} [${node.id}]` : `${question}:${title}`;
  const effect = access.effect ? { effect: { ...access.effect } } : {};
  const receipt = receiptOf(access.receipt);
  const sentence = sentenceOf(access.reason);
  const pattern = doorPattern(meta);
  const intended: IntentAction | undefined = pattern ? { key: 'intended', value: pattern, reason: 'open on purpose: <say why>' } : undefined;
  if (access.verdict === 'open') {
    const changes = access.effect?.kind === 'write';
    return [
      {
        id,
        question,
        ...(also.length ? { also } : {}),
        kind: 'problem',
        title,
        sentence,
        receipt,
        fixPrompt: doorFixPrompt(title, sentence, receipt, question, pattern),
        ...(intended ? { intent: intended } : {}),
        nodeId: node.id,
        ...effect,
        weight: QUESTION_WEIGHT[question] + (changes ? 5 : 0) + (access.effect?.anyUserId ? 3 : 0),
      },
    ];
  }
  // "Calls requireX, which is named like a check, but App Atlas couldn't read it" is the
  // gap an agent closes best: it reads requireX and, if it refuses, proposes the guard.
  const guard = access.unreadCheck;
  return [
    {
      id,
      question,
      ...(also.length ? { also } : {}),
      kind: 'couldnt-tell',
      title,
      sentence,
      receipt,
      fixPrompt: gapPrompt(title, sentence, receipt, guard, pattern),
      ...(guard ? { intent: { key: 'guards' as const, value: guard.split('.').pop()! } } : intended ? { intent: intended } : {}),
      nodeId: node.id,
      ...effect,
      weight: 0,
    },
  ];
}

// ---------------------------------------------------------------------------
// Tables (questions 1 and 2)
// ---------------------------------------------------------------------------

/** The name a reader knows a table by: `tasks`, not `app.tasks` — the schema is plumbing. */
export function tableName(name: string): string {
  return name.slice(name.lastIndexOf('.') + 1);
}

/**
 * Words that name payment records — a purchase, a payment, a subscription, an invoice — as
 * whole words of a table's name (`ticket_purchases`, `Payments`), never as part of another
 * word.
 */
const PAYMENT_NOUN = /^(?:purchases?|payments?|subscriptions?|invoices?|billing|checkouts?|entitlements?)$/i;

/**
 * Columns that hold a payment fact: an amount or price, a provider's id (`stripe_*`,
 * `payment_intent`), whether or when it was paid, a payment status.
 */
const PAYMENT_COLUMN = /^(?:amount\w*|\w+_amount|price(?:_\w+)?|\w+_price|total|currency|stripe_\w+|\w+_stripe_\w+|paddle_\w+|paypal_\w+|payment_\w+|paid|is_paid|paid_at|paid_until|charge_id|transaction_id|receipt_url|invoice_id)$/i;

/** The words of a table name: `ticket_purchases` → ticket, purchases; `TicketPurchases` → Ticket, Purchases. */
function nameWords(name: string): string[] {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean);
}

/**
 * Whether a table records payments, so that "anyone can add rows" means "anyone can record
 * a payment that never happened". Takes two kinds of evidence together: the name is a
 * payment noun on its own (word by word — `newsletter_subscriptions` is a subscription
 * *word*, so the columns decide), and at least one column holds a payment fact (an
 * amount, a price, a Stripe id, a paid flag). A name alone is not proof: a newsletter
 * sign-up table is not a till.
 */
export function recordsPayments(table: string, columns: string[]): boolean {
  return nameWords(table).some((word) => PAYMENT_NOUN.test(word)) && columns.some((column) => PAYMENT_COLUMN.test(column));
}

/** Who a broad rule lets in, in words. The public key ships in every copy of the app. */
const AUDIENCE: Partial<Record<TableRuleKind, string>> = {
  'public-write': 'Anyone who opens your app',
  'public-read': 'Anyone who opens your app',
  'signed-in-all-rows': 'Any signed-in user',
};

/** What each operation lets that audience do, as a verb a reader uses. */
const VERB: Record<TableOperation, string> = { select: 'read', insert: 'add rows', update: 'change', delete: 'delete' };

/**
 * A table's broad rules in one sentence per audience, said the way Fable framed them:
 * "Any signed-in user can read, change and delete every row in tasks, and add rows."
 * Each operation is named once; nothing is repeated per policy.
 */
function tableSentence(table: string, rules: TableRules, kinds: TableRuleKind[], operations = TABLE_OPERATIONS): string {
  const clauses: string[] = [];
  for (const kind of kinds) {
    const ops = operations.filter((op) => {
      const rule = rules[op].kind;
      // A public write rule also lets signed-in users in; it is said once, under "anyone".
      return rule === kind || (kind === 'public-write' && op === 'select' && rule === 'public-read');
    });
    if (!ops.length || !AUDIENCE[kind]) continue;
    const everyRow = ops.filter((op) => op !== 'insert').map((op) => VERB[op]);
    const adds = ops.includes('insert');
    const parts = [
      everyRow.length ? `${joinAnd(everyRow)} every row in ${table}` : '',
      adds ? (everyRow.length ? 'add rows' : `add rows to ${table}`) : '',
    ].filter(Boolean);
    const who = clauses.length ? AUDIENCE[kind]!.toLowerCase() : AUDIENCE[kind]!;
    clauses.push(`${who} can ${parts.join(', and ')}`);
  }
  return clauses.join('; ') + '.';
}

const TABLE_RULE_LABELS: Record<Exclude<TableRuleKind, 'no-rls'>, ReportTableCell['label']> = {
  'public-read': 'Anyone', 'public-write': 'Anyone', 'signed-in-all-rows': 'Signed-in users',
  'owner-only': 'Only their own rows', 'staff-only': 'Staff only', 'service-only': 'Nobody', other: "Couldn't tell",
};

function reportTable(node: AtlasNode, rules: TableRules, findings: ReportItem[], approval: TypeMeta['sharedOnPurpose']): ReportTable {
  const cells = {} as ReportTable['cells'];
  for (const operation of TABLE_OPERATIONS) {
    const rule = rules[operation];
    const audience = tablePrivilegeAudience(rule);
    const unsure = rule.privileges?.anon === 'unknown' || rule.privileges?.authenticated === 'unknown';
    const label = rule.kind !== 'no-rls' ? TABLE_RULE_LABELS[rule.kind]
      : audience ? TABLE_READ_LABEL[audience] : unsure ? "Couldn't tell" : 'Nobody';
    const items = findings.filter((item) => item.tableOperations?.includes(operation));
    const intended = operation === 'select' && tableReadAudience(rule) ? approval : undefined;
    // A broad read that rides along on a write problem is the write's problem, not its
    // own: alone it is a "check this" (is it meant to be shared?), so the Read cell says
    // that rather than turning red beside the write that is.
    const problem = items.some((item) => item.kind === 'problem'
      && (operation !== 'select' || !item.tableOperations?.some((op) => op !== 'select')));
    cells[operation] = {
      label,
      status: label === "Couldn't tell" ? 'couldnt-tell' : problem ? 'problem' : items.length ? 'couldnt-tell' : 'fine',
      rule: rule.kind === 'no-rls'
        ? 'Row rules are off. The table’s permissions decide who can use it.' + (unsure ? ' App Atlas could only confirm some of those permissions.' : '')
        : rule.kind === 'service-only' ? 'No row rule allows people using the app to do this.' : rule.reason,
      receipt: receiptOf([...rule.receipt, ...(rule.privilegeReceipt ?? [])]),
      itemIds: [...new Set(items.map((item) => item.id))],
      ...(intended ? { intended } : {}),
    };
  }
  return { id: node.id, name: node.name, cells };
}

function tableIntent(value: string, read: TableReadAudience | undefined): IntentAction | undefined {
  return read ? { key: 'tables', value, reason: 'shared on purpose: <say why>', read } : undefined;
}

/**
 * A table's row rules, said the way Fable framed them: one line per table, "tasks: any
 * signed-in user can change every row". A broad write is a problem — question 1 when
 * anyone who opens the app is enough (and 2 as well: those rows are other users' too),
 * question 2 when signing in is. A broad read is couldn't tell (a product list is meant to
 * be read; a read alone is not red, as with doors). A column a user can change that the
 * database trusts for access is question 2. A table the owner says is shared on purpose
 * (`atlas.json` "tables") no longer raises that everyone can read it — that is what the
 * owner approved — but a broad write on it, row security turned off with writes still
 * allowed, a view over it, or a column users can change is still raised: an approval to
 * read never hides a way to change. A view the migrations make that App Atlas couldn't
 * read confidently is a couldn't-tell, never a problem. With row security off, what the
 * table's privileges leave each browser role decides it (`noRlsItem`).
 */
function tableItems(node: AtlasNode, meta: TypeMeta): ReportItem[] {
  // What the table holds, so a reader can judge "meant to be shared?" without opening it.
  const columns = (meta.fields ?? []).map((f) => f.name);
  const holds = columns.length
    ? ` It holds ${columns.slice(0, 6).join(', ')}${columns.length > 6 ? ` and ${columns.length - 6} more` : ''}.`
    : '';
  const out: ReportItem[] = [];
  const rules = meta.tableRules;
  const short = tableName(node.name);
  const title = `${short} table`;
  // "Shared on purpose" in atlas.json answers one question: may everyone *read* these rows?
  // It never approves writing to them — a broad insert, change or delete stays a problem.
  const shared = Boolean(meta.sharedOnPurpose);
  const intent = shared ? undefined : tableIntent(node.name, tableReadAudience(rules?.select));
  const widened = meta.readWidened && intent;
  if (rules) {
    const writes = TABLE_OPERATIONS.filter((op) => op !== 'select' && (rules[op].kind === 'public-write' || rules[op].kind === 'signed-in-all-rows'));
    const noRls = rules.select.kind === 'no-rls';
    if (writes.length) {
      const strangers = writes.some((op) => rules[op].kind === 'public-write');
      const question: QuestionId = strangers ? 'strangers' : 'other-users';
      const kinds: TableRuleKind[] = ['public-write', 'signed-in-all-rows'];
      // The read rule rides along when it is as broad: it makes the write worse, not different.
      const shown = TABLE_OPERATIONS.filter((op) => writes.includes(op) || op === 'select' && Boolean(intent) && !widened);
      // A table of payment records anyone can add to is a payment nobody checked: someone can
      // record a purchase they never made. That is question 5's worry as much as 1's — but
      // only with evidence the table records payments (`recordsPayments`), not from its name.
      const payments = writes.includes('insert') && recordsPayments(short, columns);
      const sentence = tableSentence(short, rules, kinds, shown) + (payments ? ' That includes recording a payment that never happened.' : '');
      const receipt = receiptOf(shown.flatMap((op) => rules[op].receipt));
      const also: QuestionId[] = [...(strangers ? ['other-users' as const] : []), ...(payments ? ['webhooks' as const] : [])];
      out.push({
        id: `${question}:table ${node.name}`,
        question,
        ...(also.length ? { also } : {}),
        kind: 'problem',
        title,
        sentence,
        receipt,
        fixPrompt: tableFixPrompt(short, sentence, receipt),
        ...(intent && !widened ? { intent } : {}),
        tableOperations: shown,
        nodeId: node.id,
        weight: QUESTION_WEIGHT[question] + 8,
      });
    } else if (noRls) {
      const item = noRlsItem(node, short, rules, holds, widened ? undefined : intent, shared || Boolean(widened));
      if (item) out.push(item);
    } else if (!shared && !widened && (rules.select.kind === 'public-read' || rules.select.kind === 'signed-in-all-rows')) {
      const question: QuestionId = rules.select.kind === 'public-read' ? 'strangers' : 'other-users';
      const receipt = receiptOf(rules.select.receipt);
      const readLine = tableSentence(short, rules, [rules.select.kind]);
      out.push({
        id: `${question}:table ${node.name}`,
        question,
        kind: 'couldnt-tell',
        title,
        sentence: `${readLine}${holds} Couldn't tell whether that is meant to be shared.`,
        receipt,
        fixPrompt: tableGapPrompt(short, readLine, receipt, intent),
        ...(intent ? { intent } : {}),
        tableOperations: ['select'],
        nodeId: node.id,
        weight: 0,
      });
    }
    // Keep a widened read visible in --since even if a write finding on the same
    // table already existed. It has its own approval and the lines that changed it.
    if (widened) {
      const receipt = receiptOf([...rules.select.receipt, ...(rules.select.privilegeReceipt ?? [])]);
      out.push({
        id: `strangers:read audience for table ${node.name}`, question: 'strangers', kind: 'couldnt-tell',
        title: out.length ? `Read access to ${short}` : title,
        sentence: TABLE_READ_WIDENED + holds,
        receipt, fixPrompt: tableGapPrompt(short, TABLE_READ_WIDENED, receipt, widened), intent: widened,
        tableOperations: ['select'], nodeId: node.id, weight: 0,
      });
    }
  }
  // A view that shows this table's rows past its row rules: the rules the owner wrote say
  // "not everyone", and the view says "everyone" without anyone deciding so.
  for (const exposure of meta.exposedByViews ?? []) {
    if (exposure.approved) continue;
    const view = tableName(exposure.view);
    const anyone = exposure.audience === 'anon';
    const question: QuestionId = anyone ? 'strangers' : 'other-users';
    if (exposure.unsure) {
      // The view names the table, but App Atlas couldn't read the view well enough to say it
      // hands out the table's rows: an honest gap, never a problem.
      const receipt = receiptOf(exposure.receipt);
      const sentence = `The ${view} view reads ${short} and runs as the database owner, so ${short}’s row rules may not apply to it, ` +
        `but ${exposure.unsure} — couldn't tell whether ${anyone ? 'anyone who opens your app' : 'any signed-in user'} can see ${short}’s rows through it.`;
      out.push({
        id: `${question}:view ${exposure.view}`,
        question,
        kind: 'couldnt-tell',
        title: `${view} view`,
        sentence,
        receipt,
        fixPrompt: prompt([
          `App Atlas couldn’t tell whether the ${view} view shows ${short}’s rows to people who shouldn’t see them: ${sentence}`,
          `Evidence: ${receiptText(receipt)}`,
          `Read the view’s definition and tell me what it shows and who can read it. If it shows rows from ${short} that should stay private, ` +
            'propose a new migration that recreates it `WITH (security_invoker = true)`.',
          'Don’t change anything until I agree. Then run `npx @app-atlas/cli check` again.',
        ]),
        tableOperations: ['select'],
        nodeId: node.id,
        weight: 0,
      });
      continue;
    }
    const sentence =
      `The ${view} view shows rows from ${short} without the row rules on ${short} — a view runs as the database owner unless ` +
      `it is made with security_invoker — so ${anyone ? 'anyone who opens your app' : 'any signed-in user'} can read every row it shows.` +
      (exposure.readWidened ? ` ${TABLE_READ_WIDENED}` : '');
    const receipt = receiptOf(exposure.receipt);
    out.push({
      id: `${question}:view ${exposure.view}`,
      question,
      ...(anyone ? { also: ['other-users' as const] } : {}),
      kind: 'problem',
      title: `${view} view`,
      sentence,
      receipt,
      fixPrompt: prompt([
        `App Atlas found a problem with the ${view} view: ${sentence}`,
        `Evidence: ${receiptText(receipt)}`,
        `Write a new migration that recreates the view with \`WITH (security_invoker = true)\` so ${short}’s row rules apply to whoever reads it ` +
          '(or revoke select on it from anon and authenticated if only the server reads it). Don’t edit old migrations.',
        `If this audience is meant to see what the view shows, ask for my approval before running \`npx @app-atlas/cli intend --table "${exposure.view}" --reason "<why>"\`.`,
        'Then run `npx @app-atlas/cli check` and confirm this item is gone.',
      ]),
      intent: tableIntent(exposure.view, anyone ? 'anyone' : 'signed-in'),
      tableOperations: ['select'],
      nodeId: node.id,
      weight: QUESTION_WEIGHT[question] + 7,
    });
  }
  for (const finding of meta.writableEntitlements ?? []) {
    const sentence =
      `Signed-in users can change their own ${finding.column} in ${short}, and the database trusts that column to decide ` +
      `who may see or change other data (${finding.check}), so a user can give themselves more access.`;
    const receipt = receiptOf(finding.receipt);
    out.push({
      id: `other-users:column ${node.name}.${finding.column}`,
      question: 'other-users',
      kind: 'problem',
      title: `${finding.column} in the ${short} table`,
      tableOperations: ['update'],
      sentence,
      receipt,
      fixPrompt: prompt([
        `App Atlas found a problem with the ${short} table: ${sentence}`,
        `Evidence: ${receiptText(receipt)}`,
        `Write a new migration so users can no longer change ${finding.column} on their own rows (limit the update policy's columns, ` +
          'or move the column somewhere only the server can write). Don’t edit old migrations.',
        'Then run `npx @app-atlas/cli check` and confirm this item is gone.',
      ]),
      nodeId: node.id,
      weight: QUESTION_WEIGHT['other-users'] + 10,
    });
  }
  return out;
}

/**
 * A table whose row security is off, said from what the table privileges leave each
 * browser role able to do (Postgres checks privileges first, so with no row rules they are
 * the whole answer).
 *
 * - Some browser role keeps a write: a problem, worded for the broadest audience that keeps
 *   it — question 1 when anyone who opens the app is enough, 2 when signing in is.
 * - Only reading is left: couldn't tell, as for any table everyone can read (a menu is
 *   meant to be read) — or nothing, when the owner said it is shared on purpose.
 * - Every privilege revoked from both browser roles: nothing to say.
 * - The privileges can't be established (revoked from PUBLIC only, default privileges
 *   changed): "row rules are off; couldn't tell who can reach it". Never red without
 *   evidence that a browser role keeps the privilege.
 */
function noRlsItem(node: AtlasNode, short: string, rules: TableRules, holds: string, intent: IntentAction | undefined, omitRead: boolean): ReportItem | null {
  const title = `${short} table`;
  const shown = TABLE_OPERATIONS.filter((op) => !omitRead || op !== 'select');
  const anyone = shown.filter((op) => tablePrivilegeAudience(rules[op]) === 'anyone');
  const signedIn = shown.filter((op) => tablePrivilegeAudience(rules[op]) === 'signed-in');
  const unsure = TABLE_OPERATIONS.filter((op) => rules[op].privileges?.anon === 'unknown' || rules[op].privileges?.authenticated === 'unknown');
  const receipt = receiptOf([...rules.select.receipt, ...TABLE_OPERATIONS.flatMap((op) => rules[op].privilegeReceipt ?? [])]);
  const reachable = [...anyone, ...signedIn];
  const writes = reachable.filter((op) => op !== 'select');
  if (!reachable.length) {
    if (!unsure.length || omitRead && tablePrivilegeAudience(rules.select)) return null;
    const sentence = `Row rules are off on ${short}, and the migrations change who may use it in a way App Atlas couldn’t follow — couldn’t tell who can reach it.${holds}`;
    return {
      id: `strangers:table ${node.name}`, question: 'strangers', kind: 'couldnt-tell', title, sentence, receipt,
      fixPrompt: tableGapPrompt(short, sentence, receipt), tableOperations: unsure, nodeId: node.id, weight: 0,
    };
  }
  if (anyone.length === TABLE_OPERATIONS.length) {
    const sentence = `Row security is off on ${short}, so anyone who opens your app can read and change every row.`;
    return {
      id: `strangers:table ${node.name}`, question: 'strangers', also: ['other-users'], kind: 'problem', title, sentence, receipt,
      fixPrompt: tableFixPrompt(short, sentence, receipt), ...(intent ? { intent } : {}), tableOperations: anyone, nodeId: node.id, weight: QUESTION_WEIGHT.strangers + 8,
    };
  }
  const verbs = (ops: TableOperation[]) => {
    const everyRow = ops.filter((op) => op !== 'insert').map((op) => VERB[op]);
    return [everyRow.length ? `${joinAnd(everyRow)} every row in ${short}` : '', ops.includes('insert') ? (everyRow.length ? 'add rows' : `add rows to ${short}`) : '']
      .filter(Boolean).join(', and ');
  };
  const clauses = [
    anyone.length ? `anyone who opens your app can ${verbs(anyone)}` : '',
    signedIn.length ? `${anyone.length ? 'any signed-in user can also' : 'any signed-in user can'} ${verbs(signedIn)}` : '',
  ].filter(Boolean);
  const line = `Row security is off on ${short}, and the table’s permissions still let people in: ${clauses.join('; ')}.`;
  if (!writes.length) {
    const question: QuestionId = anyone.length ? 'strangers' : 'other-users';
    return {
      id: `${question}:table ${node.name}`, question, kind: 'couldnt-tell', title,
      sentence: `${line}${holds} Couldn't tell whether that is meant to be shared.`, receipt,
      fixPrompt: tableGapPrompt(short, line, receipt, intent), ...(intent ? { intent } : {}), tableOperations: ['select'], nodeId: node.id, weight: 0,
    };
  }
  const strangers = writes.some((op) => anyone.includes(op));
  const question: QuestionId = strangers ? 'strangers' : 'other-users';
  return {
    id: `${question}:table ${node.name}`, question, ...(strangers ? { also: ['other-users' as const] } : {}), kind: 'problem', title,
    sentence: line, receipt, fixPrompt: tableFixPrompt(short, line, receipt), ...(intent ? { intent } : {}),
    tableOperations: reachable, nodeId: node.id, weight: QUESTION_WEIGHT[question] + 8,
  };
}

// ---------------------------------------------------------------------------
// Secrets (question 3)
// ---------------------------------------------------------------------------

/** Each place a secret is exposed. The value is never in the report, only where it is. */
function secretItems(all: SecretFinding[]): ReportItem[] {
  const findings = all.filter((f) => f.kind !== 'sent-to-browser');
  // A key named in browser code and also written out on the same line is one problem, not
  // two: said once, as the browser problem, with the fact that its value is in the code.
  const literalAt = new Set(findings.filter((f) => f.kind === 'source-literal').map((f) => `${f.path}:${f.line}`));
  const browserAt = new Set(findings.filter((f) => f.kind === 'browser-secret-reference').map((f) => `${f.path}:${f.line}`));
  return [...findings.filter((f) => f.kind === 'browser-secret-reference' || !browserAt.has(`${f.path}:${f.line}`)).map((f) => {
    const browser = f.kind === 'browser-secret-reference';
    const what = f.name.replace(/ literal$/, '');
    // "Signing secret" is a description, "jwtSecret" is a name from the code.
    const described = /^[A-Z][a-z]+(?: [a-z]+)*$/.test(what) ? `A ${what.toLowerCase()}` : `A secret (${what})`;
    const file = f.path.split('/').slice(-2).join('/');
    const sentence = browser
      ? literalAt.has(`${f.path}:${f.line}`)
        ? `${f.name} is written into ${f.path}, which ships to the browser, so anyone who opens your site or reads the code can copy it.`
        : `${f.name} is used in code that ships to the browser, so anyone who opens your site can copy it.`
      : `${described} is written into ${f.path} and committed, so anyone who can see the code has it.`;
    const receipt = [{ path: f.path, line: f.line }];
    return {
      id: `secrets:${f.name}@${f.path}:${f.line}`,
      question: 'secrets' as const,
      kind: 'problem' as const,
      title: browser ? f.name : `Secret written into ${file}`,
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
  }), ...all.filter((f) => f.kind === 'sent-to-browser').map(sentItem)];
}

/** Every id of a credential-sent-to-the-browser item starts with this, so other code can tell them apart. */
const SENT_PREFIX = 'secrets:sent@';

/**
 * Whether a report item is about a credential the server sends to the browser at runtime.
 * Its receipt lines show code that reads and returns the value, never the value, so they
 * may be shown — unlike other secret receipts, which are hidden whole. Text written beside
 * the key on those lines (a fallback value, text glued onto it) was hidden when the
 * receipt was saved, and is hidden again when the live file is opened.
 */
export function isSentToBrowserItem(item: Pick<ReportItem, 'id'>): boolean {
  return item.id.startsWith(SENT_PREFIX);
}

/** What was sent, in a reader's words: the subject of the sentence and a short title. */
function sentWords(f: SecretFinding): { what: string; short: string; plural: boolean; key: boolean; noun: string } {
  const credential = f.credential ?? { kind: 'stored-key' as const };
  const many = Boolean(credential.many);
  switch (credential.kind) {
    case 'session-token':
      return { what: 'your users’ session tokens', short: 'Session tokens', plural: true, key: false, noun: 'them' };
    case 'provider-token':
      return many
        ? { what: 'the sign-in tokens your app keeps for another service', short: 'Service tokens', plural: true, key: true, noun: 'them' }
        : { what: 'a sign-in token your app keeps for another service', short: 'Service token', plural: false, key: true, noun: 'the token' };
    case 'env-key':
      return { what: credential.envName ?? f.name, short: credential.envName ?? f.name, plural: false, key: true, noun: 'the key' };
    default: {
      const secret = credential.secret ?? (/secret/i.test(f.name) && !/key/i.test(f.name));
      return many
        ? { what: secret ? 'stored secrets' : 'stored API keys', short: secret ? 'Stored secrets' : 'Stored API keys', plural: true, key: true, noun: 'them' }
        : { what: secret ? 'a stored secret' : 'a stored API key', short: secret ? 'Stored secret' : 'Stored API key', plural: false, key: true, noun: secret ? 'the secret' : 'the key' };
    }
  }
}

/**
 * One credential the server hands to the browser while the app runs: a door's response,
 * a client component's props, a server action's return value. A problem when App Atlas
 * traced it to a door; a couldn't-tell when it could not say which door sends it. Each
 * credential a door sends is its own item, and its approval names the door and the
 * credential (`"GET /rotate#PARTNER_SECRET"`), so approving one never quiets another.
 * When the owner says in `atlas.json` that it is meant to happen, it stays on the report
 * as a plain line with their reason — it still happens, so it is never shown as fixed.
 */
function sentItem(f: SecretFinding): ReportItem {
  const { what, short, plural, key, noun } = sentWords(f);
  const where = f.door ?? `${f.path}:${f.line}`;
  // One item, and one approval, per credential per door: approving one never covers another.
  const entry = secretEntry(where, f.name);
  const id = `${SENT_PREFIX}${entry}`;
  const receipt: ReceiptLine[] = (f.trace?.length ? f.trace : [{ path: f.path, line: f.line }])
    .map((site) => (site.code ? { path: site.path, line: site.line, code: redactSecrets(site.code) } : { path: site.path, line: site.line }));
  const copy = key
    ? `can copy ${noun} out of the browser and use ${plural ? 'them' : 'it'} outside your app`
    : 'can copy them, and each one signs someone in';
  const component = f.component ? ` (as props of ${f.component}, a client component)` : '';
  let sentence: string;
  let title: string;
  if (f.via === 'client-props') {
    title = `${short} in ${f.door ?? f.component ?? f.path}`;
    sentence = f.door
      ? `The ${f.door} puts ${what} into the page it sends to the browser${component}. ` +
        (key ? `Anyone who can open that page ${copy}.` : 'Any script running on that page can read them, and each one signs someone in.')
      : `${f.component ?? 'A client component'} gets ${what} as props in ${f.path}, which would put ${plural ? 'them' : 'it'} into a page sent to the browser — ` +
        'couldn’t tell which page renders it, or who can open that page.';
  } else if (f.via === 'server-action') {
    title = `${short} sent by ${f.door ?? f.path}`;
    sentence = f.door
      ? `${f.door} sends ${what} back to the browser that calls it. Anyone who can use this action ${copy}.`
      : `A server action in ${f.path} sends ${what} back to the browser that calls it — couldn’t tell which action it is, or who can use it.`;
  } else {
    title = `${short} sent by ${f.door ?? f.path}`;
    sentence = f.door
      ? `${f.door} sends ${what} back to whoever calls it. Anyone who can call this door ${copy}.`
      : `A response in ${f.path} sends ${what} back to the browser — couldn’t tell which door sends it, or who can call it.`;
  }
  const intent: IntentAction = { key: 'secrets', value: entry, reason: 'sent to the browser on purpose: <say why>' };
  const base = { id, question: 'secrets' as const, title, receipt, nodeId: null };
  if (f.intended) {
    // No "This is intended" button: it already is, and offering it again would read as
    // if the save hadn't worked.
    return {
      ...base,
      kind: 'info',
      sentence: `${sentence} Marked intended in ${f.intended.file}: “${f.intended.reason}” It still happens; App Atlas no longer raises it.`,
      weight: 0,
    };
  }
  if (!f.door) {
    return {
      ...base,
      intent,
      kind: 'couldnt-tell',
      sentence,
      fixPrompt: prompt([
        `App Atlas couldn’t tell where this goes: ${sentence}`,
        `Evidence: ${receiptText(receipt)}`,
        'Read this code and tell me which door or page it belongs to and who can reach it. If it really sends the value to the browser, propose a fix: ' +
          sentFix(key) + ' If it is meant to be like that, propose ' +
          `\`npx @app-atlas/cli intend "${id}" --reason "<why>"\`.`,
        'Don’t change anything until I agree. Then run `npx @app-atlas/cli check` again. Do not print the value.',
      ]),
      weight: 0,
    };
  }
  return {
    ...base,
    intent,
    kind: 'problem',
    sentence,
    fixPrompt: prompt([
      `App Atlas found a secret exposed: ${sentence}`,
      `Evidence: ${receiptText(receipt)}`,
      sentFix(key),
      key ? 'If this has been live, tell me to rotate the key with the provider afterwards, because anyone who called it may still have it. Do not print the key’s value.' : 'Do not print any token’s value.',
      `If I say it is meant to work like this, don’t change the code; with my OK, run \`npx @app-atlas/cli intend "${id}" --reason "<my reason>"\`. ` +
        `That approves only ${f.name} sent by ${where}; any other key that door sends is still raised.`,
      'After a fix, check the feature still works, then run `npx @app-atlas/cli check` and confirm this item is gone.',
    ]),
    weight: QUESTION_WEIGHT.secrets,
  };
}

/** What to change, for a key or for session tokens. */
function sentFix(key: boolean): string {
  return key
    ? 'Keep the key on the server: have the server make the call to the provider itself and send back only the result, ' +
      'or hand the browser a short-lived token scoped to the one thing it needs. Don’t send the stored key.'
    : 'Pass only ids or masked values (the last few characters) to client components and responses: show and revoke each session by its id, ' +
      'and look the token up on the server when someone revokes one. Don’t send the tokens themselves.';
}

// ---------------------------------------------------------------------------
// Where data goes (question 6)
// ---------------------------------------------------------------------------

/**
 * The outside services and stores the app sends data to: a description, never a
 * judgement. Storage on the visitor's own device (browser storage, IndexedDB) is left
 * out — the question is where users' data *goes*, and that data stays with them.
 */
function dataGoesItems(nodes: AtlasNode[]): ReportItem[] {
  const out: ReportItem[] = [];
  for (const node of nodes) {
    if (node.kind === 'service') {
      const meta = node.meta as unknown as ServiceMeta;
      if (!meta.external) continue;
      const what = CATEGORY_WORDS[meta.category];
      out.push(info(node, node.name, `Your app sends data to ${node.name}${what ? ` (${what})` : ''}.`, meta.sites));
    } else if (node.kind === 'store') {
      const meta = node.meta as unknown as StoreMeta;
      if (ON_DEVICE.has(meta.client)) continue;
      const tables = meta.tables.length
        ? `: ${meta.tables.slice(0, 6).map(tableName).join(', ')}${meta.tables.length > 6 ? ` and ${meta.tables.length - 6} more` : ''}`
        : '';
      out.push(info(node, node.name, `Your app keeps data in ${node.name}${tables}.`, meta.sites));
    }
  }
  return out;
}

/** Service categories in a reader's words. */
const CATEGORY_WORDS: Record<string, string> = {
  ai: 'an AI service',
  payments: 'payments',
  email: 'email',
  sms: 'text messages',
  auth: 'sign-in',
  analytics: 'analytics',
  monitoring: 'error tracking',
  storage: 'file storage',
};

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

/**
 * How a question came out, from its items — and, for question 1, from every door's
 * verdict as well: it may only come out fine when no door at all is open or couldn't-tell
 * (each such door is listed under it, through `also`, so this is a second lock on it).
 */
function statusFor(id: QuestionId, items: ReportItem[], gate: AccessGate, doors: Door[], paid: boolean): QuestionStatus {
  if (id === 'data-goes') return 'info';
  if (items.some((it) => it.kind === 'problem')) return 'problem';
  const doorQuestion = id === 'strangers' || id === 'other-users' || id === 'bill' || id === 'webhooks';
  if (doorQuestion && !gate.readable) return 'no-verdict';
  if (items.some((it) => it.kind === 'couldnt-tell')) return 'couldnt-tell';
  if (id === 'strangers' && !everyDoorClosed(doors)) return 'couldnt-tell';
  if (id === 'webhooks' && !doors.some((d) => d.meta.endpointKind === 'webhook')) return 'not-applicable';
  if (id === 'bill' && !paid) return 'not-applicable';
  if (id === 'strangers' && doors.length === 0) return 'not-applicable';
  return 'fine';
}

const NOUNS: Record<QuestionId, [string, string]> = {
  strangers: ['place a stranger can get in', 'places a stranger can get in'],
  'other-users': ['way one user can reach another’s data', 'ways one user can reach another’s data'],
  secrets: ['secret exposed', 'secrets exposed'],
  bill: ['door anyone can use to spend your money', 'doors anyone can use to spend your money'],
  webhooks: ['place a payment or webhook isn’t checked', 'places payments or webhooks aren’t checked'],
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
  bill: 'App Atlas found no paid services (AI, payments, email, text messages).',
  webhooks: 'App Atlas found no webhooks.',
  'data-goes': '',
};

function answerFor(id: QuestionId, status: QuestionStatus, items: ReportItem[], gate: AccessGate, doors: Door[]): string {
  const problems = items.filter((it) => it.kind === 'problem');
  const gaps = items.filter((it) => it.kind === 'couldnt-tell').length;
  const gapNote = gaps ? `, and ${gaps} App Atlas couldn’t tell about` : '';
  switch (status) {
    case 'problem': {
      // A problem filed mainly under another question is named there; say where, so the
      // same door counted here and there reads as one thing seen twice, not two things.
      const elsewhere = [...new Set(problems.filter((it) => it.question !== id).map((it) => it.question))]
        .map((q) => QUESTIONS.findIndex((x) => x.id === q) + 1)
        .sort();
      const shared = problems.filter((it) => it.question !== id).length;
      const see = shared
        ? ` (${shared === problems.length ? (shared === 1 ? 'it is' : 'all are') : `${shared} ${shared === 1 ? 'is' : 'are'}`} also under ${elsewhere.length === 1 ? 'question' : 'questions'} ${joinAnd(elsewhere.map(String))})`
        : '';
      return `${problems.length} ${NOUNS[id][problems.length === 1 ? 0 : 1]}${see}${gapNote}.`;
    }
    case 'couldnt-tell': {
      if (!gaps) return 'Nothing proven, but App Atlas couldn’t tell about every door.';
      // A couldn't-tell filed mainly under another question is the same item there.
      const elsewhere = [...new Set(items.filter((it) => it.kind === 'couldnt-tell' && it.question !== id).map((it) => QUESTIONS.findIndex((x) => x.id === it.question) + 1))].sort();
      const see = elsewhere.length ? ` (${elsewhere.length === 1 ? 'question' : 'questions'} ${joinAnd(elsewhere.map(String))} ${elsewhere.length === 1 ? 'has' : 'have'} the details)` : '';
      return `Nothing proven, but App Atlas couldn’t tell about ${gaps} ${gaps === 1 ? 'thing' : 'things'}${see}.`;
    }
    case 'no-verdict':
      // The reason is said once, under the headline; four copies of it would bury the rest.
      return 'Not answered: App Atlas can’t read how this app takes requests, so it won’t guess.';
    case 'not-applicable':
      return NOT_APPLICABLE[id];
    case 'info': {
      if (!items.length) return 'App Atlas found no outside services or stores.';
      const names = items.map((it) => it.title);
      return `${items.length} ${items.length === 1 ? 'place' : 'places'}: ${names.slice(0, 5).join(', ')}${items.length > 5 ? ` and ${items.length - 5} more` : ''}.`;
    }
    default:
      if (id === 'secrets' && items.some((it) => it.kind === 'info')) {
        // Keys sent on purpose are still sent: say so, rather than "no secret keys found".
        const n = items.filter((it) => it.kind === 'info').length;
        return `Nothing to fix: ${n} ${n === 1 ? 'key reaches' : 'keys reach'} the browser on purpose (atlas.json says why), and nothing else was found.`;
      }
      if (id === 'strangers' && doors.length && everyDoorClosed(doors)) {
        const n = doors.length;
        return `No — all ${n} ${n === 1 ? 'door' : 'doors'} App Atlas found ${n === 1 ? 'is' : 'are'} checked or open on purpose.`;
      }
      return FINE[id];
  }
}

/** Whether every door's verdict is checked or open on purpose — the only time question 1 may say "no". */
function everyDoorClosed(doors: Door[]): boolean {
  return doors.every(({ meta }) => meta.access?.verdict === 'checked' || meta.access?.verdict === 'intended-open');
}

/**
 * The one line every surface leads with. When the door questions could not be answered,
 * it never says "No problems found" — that would round "didn't look" up to "fine".
 */
function headlineFor(problems: number, gaps: number, gate: AccessGate): string {
  const parts: string[] = [];
  if (problems) parts.push(`${problems} ${problems === 1 ? 'problem' : 'problems'} to look at`);
  else parts.push(gate.readable ? 'No problems found' : 'No problems found in what App Atlas could read');
  if (gaps) parts.push(`${gaps} ${gaps === 1 ? 'thing' : 'things'} App Atlas couldn’t tell`);
  if (!gate.readable) parts.push('the door questions are not answered');
  return parts.join(' · ');
}

// ---------------------------------------------------------------------------
// Fix prompts — written to be pasted into a coding agent as they are
// ---------------------------------------------------------------------------

function doorFixPrompt(title: string, sentence: string, receipt: ReceiptLine[], question: QuestionId, pattern: string | null): string {
  const goal: Record<QuestionId, string> = {
    strangers: 'Make this door turn away callers who are not signed in (or not allowed), before it does any work, using the check the rest of the app already uses.',
    'other-users': 'Make this door use the signed-in caller’s own id (from the session), not an id sent in the request, or refuse when they differ. If it has no sign-in check at all, add one first, using the check the rest of the app already uses.',
    bill: 'Make this door require a signed-in caller before it calls the paid service, and put a per-user limit in front of it (signed-in callers can run up the bill too). Check that a caller over the limit is turned away before the paid call.',
    webhooks: 'Verify the sender’s signature with the provider’s SDK and the signing secret before doing anything with the request.',
    secrets: '',
    'data-goes': '',
  };
  return prompt([
    `App Atlas found a problem at ${title}: ${sentence}`,
    `Evidence: ${receiptText(receipt)}`,
    goal[question],
    'If you can’t tell from the code whether this door is meant to be open to everyone, ask me before changing anything. Don’t decide that for me.',
    pattern
      ? `If I say it is meant to be open, don’t change the code; with my OK, run \`npx @app-atlas/cli intend "${pattern}" --reason "<my reason>"\`.`
      : 'If I say it is meant to be open, don’t change the code.',
    'After a code fix, check it does what it should: a caller who isn’t allowed is turned away before the work, and an allowed caller still gets through. Then run `npx @app-atlas/cli check` and confirm this item is gone.',
  ]);
}

function gapPrompt(title: string, sentence: string, receipt: ReceiptLine[], guard: string | undefined, pattern: string | null): string {
  const name = guard?.split('.').pop();
  return prompt([
    `App Atlas couldn’t tell whether ${title} is protected: ${sentence}`,
    `Evidence: ${receiptText(receipt)}`,
    guard
      ? `Read ${guard}. If it really turns away callers who aren’t allowed (throws, returns 401/403, or redirects to sign-in), propose recording it with \`npx @app-atlas/cli intend --guard ${name} --reason "<what it checks>"\`. If it doesn’t, tell me what it does.`
      : `Read the code behind this door and tell me who can use it. If it should be protected and isn’t, propose a fix.${pattern ? ` If it is open on purpose, propose \`npx @app-atlas/cli intend "${pattern}" --reason "<why>"\`.` : ''}`,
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

function tableGapPrompt(table: string, sentence: string, receipt: ReceiptLine[], intent?: IntentAction): string {
  return prompt([
    `App Atlas couldn’t tell whether the ${table} table is meant to be shared: ${sentence}`,
    `Evidence: ${receiptText(receipt)}`,
    `Look at what ${table} holds and tell me whether every visitor (or every signed-in user) should be able to read all of it. ` +
      'If it holds anything personal or private, propose a new migration that limits reading to the rows a user owns.' +
      (intent ? ` If this audience is meant to read the rows, propose \`npx @app-atlas/cli intend --table "${intent.value}" --reason "<why>"\`.` : ''),
    'Don’t change anything until I agree. Then run `npx @app-atlas/cli check` again.',
  ]);
}

function prompt(lines: string[]): string {
  return lines.filter(Boolean).join('\n\n');
}

// ---------------------------------------------------------------------------
// Monorepos: one report per app, one headline over them
// ---------------------------------------------------------------------------

/** One app of a monorepo in a workspace report: its report, or why there isn't one. */
export interface WorkspaceReportApp {
  /** The scope id `--scope` takes. */
  id: string;
  name: string;
  /** The app's folder, relative to the repo root. */
  dir: string;
  report: Report | null;
  /** Why the app has no report (it could not be analyzed). */
  reason?: string;
}

/**
 * The report for a monorepo root: each app's own report, and one headline over all of
 * them. `analyze --json` at a monorepo root writes a workspace of per-app atlases, and a
 * report of "the repo" would mix one app's doors with another's tables — so each app is
 * reported on its own and only the headline adds them up.
 */
export interface WorkspaceReport {
  format: typeof REPORT_FORMAT;
  kind: 'workspace';
  name: string;
  root: string;
  headline: string;
  problemCount: number;
  couldntTellCount: number;
  apps: WorkspaceReportApp[];
  /** Present only on `check --since`: the change, app by app (by app id). */
  since?: { ref: string; commit: string | null; apps: Record<string, ReportDiff> };
}

/** Puts per-app reports under one headline: "3 problems to look at in 2 of 4 apps · …". */
export function buildWorkspaceReport(name: string, root: string, apps: WorkspaceReportApp[]): WorkspaceReport {
  const reports = apps.map((app) => app.report).filter((r): r is Report => r !== null);
  const problems = reports.reduce((n, r) => n + r.problemCount, 0);
  const gaps = reports.reduce((n, r) => n + r.couldntTellCount, 0);
  const withProblems = reports.filter((r) => r.problemCount > 0).length;
  const parts = [
    problems
      ? `${problems} ${problems === 1 ? 'problem' : 'problems'} to look at in ${withProblems} of ${apps.length} apps`
      : `No problems found in ${apps.length} ${apps.length === 1 ? 'app' : 'apps'}`,
  ];
  if (gaps) parts.push(`${gaps} ${gaps === 1 ? 'thing' : 'things'} App Atlas couldn’t tell`);
  const unread = reports.filter((r) => !r.gate.readable).length;
  if (unread) parts.push(`door questions not answered in ${unread} ${unread === 1 ? 'app' : 'apps'}`);
  const failed = apps.filter((app) => !app.report).length;
  if (failed) parts.push(`${failed} ${failed === 1 ? 'app' : 'apps'} could not be read`);
  return { format: REPORT_FORMAT, kind: 'workspace', name, root, headline: parts.join(' · '), problemCount: problems, couldntTellCount: gaps, apps };
}

// ---------------------------------------------------------------------------
// What changed: two reports compared by item id
// ---------------------------------------------------------------------------

/**
 * What changed between two reports of the same app — "what did my agent just change".
 *
 * Compared by what each item is *about*, not by its wording: a door by its node (stable
 * while the door exists, whatever its sentence or main question says), anything else by
 * its id. On top of that identity it compares what was proven: the questions a problem
 * answers and the door's effect. So a door that was already open and now also calls a
 * paid service is a new problem, and a door that went from open to couldn't-tell is "no
 * longer proven" — App Atlas lost the evidence; nobody showed it was fixed.
 */
export interface ReportDiff {
  /** The ref the comparison was made against, as typed (`HEAD~1`, `main`). */
  ref: string;
  /** The commit that ref named, when it could be read. */
  commit: string | null;
  /**
   * Problems now that were not problems then — including one that was a problem before
   * and now answers a new question or does something new (an open door that started
   * spending money), and a couldn't-tell that became a problem.
   */
  newProblems: ReportItem[];
  /** Problems then that are gone now: fixed in the code, or the door was removed. */
  fixed: ReportItem[];
  /**
   * Problems and couldn't-tells then that are quiet now only because atlas.json says
   * they are meant to be like that. Not a fix: nothing in the code changed for them.
   */
  markedIntended: ReportItem[];
  /**
   * Problems then that are couldn't-tells now: App Atlas can no longer prove them, and
   * can't show they were fixed either. Never counted as fixed. (The items as they are now.)
   */
  lostEvidence: ReportItem[];
  /** Couldn't-tells now about things that were not in the report then. */
  newCouldntTell: ReportItem[];
  /** Couldn't-tells then that are gone now. */
  clearedCouldntTell: ReportItem[];
}

/**
 * What an item is about, stable across runs: a door's node, or the item's id without its
 * question (a table or view that moved question is the same table or view).
 */
function itemIdentity(item: ReportItem): string {
  if (item.nodeId?.startsWith('endpoint:')) return `door|${item.nodeId}`;
  return `item|${item.id.slice(item.id.indexOf(':') + 1)}`;
}

/** Whether `now` claims more than `then` did: a question it didn't answer, or a different proven effect. */
function claimsMore(then: ReportItem, now: ReportItem): boolean {
  const before = new Set([then.question, ...(then.also ?? [])]);
  if ([now.question, ...(now.also ?? [])].some((q) => !before.has(q))) return true;
  // A table that already let everyone insert and now also lets them delete is a new
  // problem, even though the item (one per table) was there before.
  if (now.tableOperations?.some((op) => !then.tableOperations?.includes(op))) return true;
  if (!now.effect) return false;
  if (!then.effect) return true;
  return now.effect.kind !== then.effect.kind || (Boolean(now.effect.anyUserId) && !then.effect.anyUserId);
}

/**
 * Compares a report from an earlier commit with the current one. Pure; the caller
 * analyzes both. See `ReportDiff` for what lands where: a couldn't-tell that became a
 * problem is a new problem (it got worse), a problem that became a couldn't-tell is lost
 * evidence (not a fix), and a problem gone entirely is fixed.
 */
export function diffReports(before: Report | null, after: Report, ref: string, commit: string | null): ReportDiff {
  const index = (report: Report | null) => {
    const out = new Map<string, ReportItem>();
    for (const item of report ? reportItems(report) : []) {
      if (item.kind === 'info') continue;
      const key = itemIdentity(item);
      const held = out.get(key);
      if (!held || (held.kind !== 'problem' && item.kind === 'problem')) out.set(key, item);
    }
    return out;
  };
  const then = index(before);
  const now = index(after);
  const diff: ReportDiff = { ref, commit, newProblems: [], fixed: [], markedIntended: [], lostEvidence: [], newCouldntTell: [], clearedCouldntTell: [] };
  const intended = new Set(after.markedIntended ?? []);
  const approvedViews = new Set(after.approvedViews ?? []);
  const wasApproved = (item: ReportItem) => {
    if (item.tableOperations?.some((op) => op !== 'select')) return false;
    const subject = item.id.slice(item.id.indexOf(':') + 1);
    if (item.tableOperations && subject.startsWith('view ')) return approvedViews.has(subject.slice(5));
    // A key sent to the browser on purpose has no map node; it is marked by its item id.
    return Boolean(item.nodeId && intended.has(item.nodeId)) || intended.has(item.id);
  };
  for (const [key, item] of now) {
    const old = then.get(key);
    if (item.kind === 'problem') {
      if (!old || old.kind !== 'problem' || claimsMore(old, item)) diff.newProblems.push(item);
    } else if (!old) diff.newCouldntTell.push(item);
    // A paid door marked open on purpose stays as a couldn't-tell about the bill; that
    // is the owner's decision recorded, not evidence lost.
    else if (old.kind === 'problem' && wasApproved(old)) diff.markedIntended.push(old);
    else if (old.kind === 'problem') diff.lostEvidence.push(item);
  }
  for (const [key, item] of then) {
    if (now.has(key)) continue;
    if (wasApproved(item)) diff.markedIntended.push(item);
    else if (item.kind === 'problem') diff.fixed.push(item);
    else diff.clearedCouldntTell.push(item);
  }
  return diff;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function receiptOf(sites: CodeSite[]): ReceiptLine[] {
  const seen = new Set<string>();
  const out: ReceiptLine[] = [];
  for (const site of sites) {
    if (!site?.path) continue;
    const key = `${site.path}:${site.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(site.snippet ? { path: site.path, line: site.line, code: redactSecrets(site.snippet) } : { path: site.path, line: site.line });
  }
  return out;
}

/** Things that look like a key's value: known prefixes, a JWT, or a long run of key-like characters. */
const SECRET_LOOKING = /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|\bsk-[A-Za-z0-9_-]{12,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}|\b(?:AKIA|ghp_|gho_|xox[bp]-|AIza)[A-Za-z0-9_-]{10,}|(?<![\w/.])[A-Za-z0-9+/_-]{32,}={0,2}(?![\w/.])/g;

/**
 * A line of code with anything that looks like a key's value blanked out. Receipts show
 * the line a reader should open, and the report must never print a secret, so every code
 * line it carries goes through this — even ones about doors, because a door's line can
 * hold a hard-coded token too. Names of keys (`OPENAI_API_KEY`) are kept: they say where,
 * not what.
 */
export function redactSecrets(code: string): string {
  return redactCredentialValues(code).replace(SECRET_LOOKING, (match) => (keyLike(match) ? '•••' : match));
}

/**
 * Whether a run of characters is a key's value rather than a name: a known prefix, or a
 * long run that mixes upper case, lower case and digits the way generated keys do (a
 * kebab-case path or an UPPER_SNAKE name does not).
 */
function keyLike(match: string): boolean {
  if (/^(?:sk|pk|rk)_|^sk-|^eyJ|^(?:AKIA|ghp_|gho_|xox[bp]-|AIza)/.test(match)) return true;
  return /[A-Z]/.test(match) && /[a-z]/.test(match) && /\d/.test(match);
}

function receiptText(receipt: ReceiptLine[]): string {
  return receipt.map((r) => `${r.path}:${r.line}${r.code ? ` (\`${r.code}\`)` : ''}`).join(', ') || 'none recorded';
}

/** The analyzer's reason as a sentence: capitalised, one full stop. */
function sentenceOf(reason: string): string {
  const text = capitalize(reason.trim());
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/**
 * Items with the same id are one line to a reader: a view over two protected tables is
 * one view. (Two different doors never share an id — see `doorItems`.) A problem wins
 * over a couldn't-tell.
 */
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
