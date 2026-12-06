/**
 * @fileoverview "This answer is wrong": a bug report about one report item that an owner
 * can file without sending us their code.
 *
 * The analyzer is judged on two numbers: false reds (it says something is wrong and it
 * isn't) and false greens (it says something is fine and it isn't). The corpus measures
 * them on apps we chose. Real owners will find the cases the corpus doesn't have, and the
 * cheapest moment to hear about one is the moment they read it. Their code is usually
 * private, so the report carries only what App Atlas itself said: the question, the kind
 * of answer, the item's title and sentence, and the tool version. Receipts (the code
 * lines) are deliberately left out; the sentence can still name a file, so the footer
 * says so. The owner reads the text before anything is
 * sent, because the issue opens in their browser as a draft they submit themselves.
 *
 * Pure, with no imports beyond the credential masker, so the CLI (`check --wrong`) and the browser's "Wrong
 * answer?" link build exactly the same issue without pulling the report builder into the
 * browser bundle.
 */
import { redactCredentialValues } from './credentials.js';
import type { ItemKind, QuestionStatus, ReportItem, ReportQuestion } from './report.js';

/** Where issues are filed. */
export const ISSUES_URL = 'https://github.com/nhorto/App-Atlas/issues/new';

const KIND_TEXT: Record<ItemKind, string> = {
  problem: 'a problem',
  'couldnt-tell': 'couldn’t tell',
  info: 'for your information',
};

/** What the issue needs from the report around the item. */
export interface WrongAnswerContext {
  /** The version that gave the answer, so a fix can be checked against it. */
  toolVersion: string;
  /** The question as the report worded it, so the issue reads like what the owner saw. */
  question: string;
}

/** A drafted issue: what it says, and the link that opens it pre-filled. */
export interface WrongAnswerIssue {
  title: string;
  body: string;
  url: string;
}

/** GitHub answers 414 above about 8 KB of URL; stay well under it. */
const MAX_URL = 6000;

/**
 * Masks anything in the report's own words that could be a key before it leaves the
 * machine: detected credential values, and any long opaque token (letters and digits
 * mixed, 20 characters or more), such as a shared secret baked into a webhook path.
 * Door names, table names and file names stay readable.
 */
export function scrubForIssue(text: string): string {
  return redactCredentialValues(text).replace(/[A-Za-z0-9_-]{20,}/g, (token) =>
    /[A-Za-z]/.test(token) && /\d/.test(token) ? '•••' : token);
}

/**
 * Drafts the issue for one item, from what the report said about it and nothing else.
 * Anything key-shaped is masked first, and a long sentence is shortened so the link
 * still opens.
 */
export function wrongAnswerIssue(item: Pick<ReportItem, 'kind' | 'title' | 'sentence'>, context: WrongAnswerContext): WrongAnswerIssue {
  const said = KIND_TEXT[item.kind] ?? item.kind;
  return draftIssue(`Wrong answer for ${item.title} (App Atlas said: ${said})`, item.sentence, said, context);
}

const STATUS_TEXT: Record<QuestionStatus, string> = {
  problem: 'a problem',
  'couldnt-tell': 'couldn’t tell',
  fine: 'no issue found',
  'not-applicable': 'doesn’t apply',
  'no-verdict': 'not answered',
  info: 'for reference',
};

/**
 * Drafts the issue for a whole question, for the answer an owner disagrees with that has
 * no numbered finding to point at, above all a "No issue found" that missed a real
 * problem. A missed problem is the worst thing App Atlas can do, and the one owners
 * are best placed to see.
 */
export function wrongQuestionIssue(question: Pick<ReportQuestion, 'number' | 'question' | 'answer' | 'status'>, toolVersion: string): WrongAnswerIssue {
  const said = STATUS_TEXT[question.status] ?? question.status;
  return draftIssue(`Wrong answer to question ${question.number} (App Atlas said: ${said})`, question.answer, said,
    { toolVersion, question: question.question });
}

function draftIssue(heading: string, text: string, said: string, context: WrongAnswerContext): WrongAnswerIssue {
  const title = scrubForIssue(heading);
  const sentence = scrubForIssue(text.replace(/\n+/g, ' '));
  const draft = (quoted: string) => [
    `**What App Atlas said** (question: ${context.question})`,
    '',
    `> ${quoted}`,
    '',
    `- Answer: ${said}`,
    `- App Atlas: v${context.toolVersion}`,
    '',
    '**What’s actually true?**',
    '',
    '<!-- e.g. "This door is checked: requireTeam() throws a 401 before the handler runs." -->',
    '',
    '**What kind of app is it?** (framework, where it runs, how sign-in works)',
    '',
    '',
    '**Optional:** a few lines of code you’re happy to share that show the check or the data flow.',
    '',
    '---',
    '_No code from the project was included. The text above can name doors, tables, settings or file names from the app; edit it before submitting if you’d rather not share them._',
  ].join('\n');
  const link = (body: string) => `${ISSUES_URL}?${new URLSearchParams({ title, body, labels: 'wrong-answer' }).toString()}`;
  let body = draft(sentence);
  let url = link(body);
  for (let keep = sentence.length; url.length > MAX_URL && keep > 40; keep = Math.floor(keep * 0.8)) {
    body = draft(`${sentence.slice(0, keep).trimEnd()}… (shortened)`);
    url = link(body);
  }
  return { title, body, url };
}
