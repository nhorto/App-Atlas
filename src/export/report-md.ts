/**
 * @fileoverview The Report as the opening section of ATLAS.md: the headline, the problems
 * to look at first with their receipts, and the six questions with their answers.
 *
 * Built from the same `buildReport` as `app-atlas check`, the browser and MCP, so the map
 * an agent reads at the start of a session says exactly what the person saw.
 */
import { numberedItems, type QuestionStatus, type Report, type ReportItem } from '../model/report.js';

const STATUS_MARK: Record<QuestionStatus, string> = {
  problem: '✗ problem',
  'couldnt-tell': '? couldn’t tell',
  'no-verdict': '? not answered',
  fine: '✓ fine',
  'not-applicable': '– n/a',
  info: '·',
};

const TICK = '`';

/** A title as Markdown: an address or door in backticks, so `/api/auth/*` is not read as emphasis. */
function titleMd(item: ReportItem): string {
  return /[/*]/.test(item.title) ? TICK + item.title + TICK : item.title;
}

/** Code inside backticks, with any backtick in it softened so the span stays closed. */
function codeMd(code: string): string {
  return TICK + code.split(TICK).join("'") + TICK;
}

/**
 * Appends the "Is anything wrong?" section.
 *
 * In a file that is committed (`shared`), only the headline and the six answers are
 * written. A committed ATLAS.md is read by anyone who can see the repository, and a list
 * of open doors with the line to aim at is not something to publish on the owner's
 * behalf; `app-atlas check` prints the details to whoever runs it.
 */
export function appendReport(out: string[], report: Report, shared: boolean): void {
  out.push('## Is anything wrong?');
  out.push('');
  out.push(`**${report.headline}**`);
  if (!report.gate.readable && report.gate.reason) out.push('', report.gate.reason);
  out.push('');
  const numbered = numberedItems(report);
  const number = new Map(numbered.map((item, i) => [item.id, i + 1]));
  if (!shared) {
    const byId = new Map(numbered.map((item) => [item.id, item]));
    const look = report.lookAtThis.map((id) => byId.get(id)).filter((item): item is ReportItem => Boolean(item));
    if (look.length) {
      out.push('### Look at this');
      out.push('');
      for (const item of look) {
        out.push(`${number.get(item.id)}. **${titleMd(item)}** — ${item.sentence}`);
        for (const r of item.receipt.slice(0, 3)) out.push(`   - ${codeMd(`${r.path}:${r.line}`)}${r.code ? ` ${codeMd(r.code)}` : ''}`);
      }
      const more = report.problemCount - look.length;
      if (more > 0) out.push('', `…and ${more} more ${more === 1 ? 'problem' : 'problems'}.`);
      out.push('');
    }
  }
  out.push('### The six questions');
  out.push('');
  out.push('| | Question | Answer |');
  out.push('|---|---|---|');
  for (const question of report.questions) {
    out.push(`| ${STATUS_MARK[question.status]} | ${question.number}. ${question.question} | ${question.answer.split('|').join('\\|')} |`);
  }
  out.push('');
  if (report.tables?.length) {
    out.push('Run `app-atlas check --tables` to see who can read, add, change or delete rows. To approve the current read audience, run `app-atlas intend --table <name> --reason "…"`.');
    out.push('New table approvals in `atlas.json` include `"read": "anyone"` or `"read": "signed-in"` and a `"reason"`. They cover reading only.');
    out.push('');
  }
  if (shared) {
    out.push('Run `npx @app-atlas/cli check` for the problems, their receipts and fix prompts — left out of a committed file on purpose.');
    out.push('');
    return;
  }
  const gaps = numbered.filter((item) => item.kind === 'couldnt-tell');
  if (gaps.length) {
    out.push(`Couldn’t tell (${gaps.length}) — questions for the owner, not things to fix unasked:`);
    out.push('');
    for (const item of gaps.slice(0, 12)) out.push(`- ${number.get(item.id)}. ${titleMd(item)} — ${item.sentence}`);
    if (gaps.length > 12) out.push(`- …and ${gaps.length - 12} more`);
    out.push('');
  }
  out.push('Get any item’s fix prompt with `app-atlas check --prompt <n>`; record "this is intended" with `app-atlas intend <n> --reason "…"`.');
  out.push('');
}
