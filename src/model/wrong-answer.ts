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
 * Pure, with type-only imports, so the CLI (`check --wrong`) and the browser's "Wrong
 * answer?" link build exactly the same issue without pulling the report builder into the
 * browser bundle.
 */
import type { ItemKind, ReportItem } from './report.js';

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

/**
 * Drafts the issue for one item, from what the report said about it and nothing else.
 */
export function wrongAnswerIssue(item: Pick<ReportItem, 'kind' | 'title' | 'sentence'>, context: WrongAnswerContext): WrongAnswerIssue {
  const said = KIND_TEXT[item.kind] ?? item.kind;
  const title = `Wrong answer for ${item.title} (App Atlas said: ${said})`;
  const body = [
    `**What App Atlas said** (question: ${context.question})`,
    '',
    `> ${item.sentence.replace(/\n+/g, ' ')}`,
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
  const url = `${ISSUES_URL}?${new URLSearchParams({ title, body, labels: 'wrong-answer' }).toString()}`;
  return { title, body, url };
}
