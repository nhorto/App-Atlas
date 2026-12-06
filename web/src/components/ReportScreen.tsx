/**
 * @fileoverview Answers the six launch questions, with the evidence and next action
 * beside each finding. Records the owner's intent without interrupting their reading.
 */
import { skippedLanguagesNote } from '../../../src/model/coverage.js';
import { TABLE_READ_LABEL } from '../../../src/model/tables.js';
import { wrongAnswerIssue, wrongQuestionIssue, type WrongAnswerIssue } from '../../../src/model/wrong-answer.js';
import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { fetchReceiptSource, saveIntent } from '../api';
import type { QuestionStatus, ReceiptLine, Report, ReportItem, SourceSlice } from '../types';
import '../report.css';

const STATUS: Record<QuestionStatus, string> = {
  problem: 'Problem',
  'couldnt-tell': 'Couldn’t tell',
  fine: 'No issue found',
  'not-applicable': 'Doesn’t apply',
  'no-verdict': 'Not answered',
  info: 'For reference',
};

interface Props {
  report: Report;
  noDoors: boolean;
  onReport: (report: Report) => void;
  onShow: (id: string) => Promise<void>;
}

interface Recorded {
  item: ReportItem;
  featuredIndex: number;
  questionIndex: number;
  heights: Map<string, number>;
  focusSlot: string | undefined;
}

/** Shows what App Atlas found, what it couldn't tell, and what the reader can do next. */
export function ReportScreen({ report: liveReport, noDoors, onReport, onShow }: Props) {
  const screen = useRef<HTMLDivElement>(null);
  const [recorded, setRecorded] = useState<Recorded[]>([]);
  // The server also sends a live update after saving. Keep the old cards mounted
  // until the save returns so the confirmation can take their place in one render.
  const [pending, setPending] = useState<Report | null>(null);
  const report = pending ?? liveReport;
  const heading = useRef<HTMLElement>(null);
  const [headingMinimum, setHeadingMinimum] = useState(0);
  const [hadMore, setHadMore] = useState(false);
  const items = new Map(report.questions.flatMap((question) => question.items.map((item) => [item.id, item] as const)));
  const completed = recorded.filter(({ item }) => !items.has(item.id));

  const featured = report.lookAtThis.flatMap((id) => {
    const item = items.get(id);
    return item ? [item] : [];
  });
  const featuredSlots: (ReportItem | Recorded)[] = [...featured];
  for (const note of completed.filter((entry) => entry.featuredIndex >= 0).sort((a, b) => a.featuredIndex - b.featuredIndex)) {
    featuredSlots.splice(note.featuredIndex, 0, note);
  }
  const top = featuredSlots.slice(0, 5);
  const more = report.problemCount - top.filter((slot) => !('item' in slot)).length;

  async function record(item: ReportItem, reason: string) {
    if (!item.intent) return;
    const heights = new Map<string, number>();
    let focusSlot: string | undefined;
    for (const card of screen.current?.querySelectorAll<HTMLElement>('[data-report-item]') ?? []) {
      if (card.dataset.reportItem !== item.id || !card.dataset.reportSlot) continue;
      heights.set(card.dataset.reportSlot, card.getBoundingClientRect().height);
      if (card.contains(document.activeElement)) focusSlot = card.dataset.reportSlot;
    }
    const question = report.questions.find((one) => one.id === item.question);
    const note = {
      item,
      featuredIndex: top.findIndex((slot) => !('item' in slot) && slot.id === item.id),
      questionIndex: question?.items.findIndex((one) => one.id === item.id) ?? 0,
      heights,
      focusSlot,
    };
    const height = heading.current?.getBoundingClientRect().height ?? 0;
    setPending(report);
    try {
      const saved = await saveIntent({ ...item.intent, reason });
      if (!saved.applied) throw new Error(saved.warning ?? 'App Atlas couldn’t apply this entry.');
      const next = saved.report;
      setHeadingMinimum(height);
      if (more > 0) setHadMore(true);
      setRecorded((current) => [...current.filter((entry) => entry.item.id !== item.id), note]);
      onReport(next);
    } finally {
      setPending(null);
    }
  }

  function show(slot: ReportItem | Recorded, location: string, label?: string) {
    return 'item' in slot ? (
      <RecordedNotice key={slot.item.id} height={slot.heights.get(location)} focus={slot.focusSlot === location} />
    ) : (
      <ReportCard key={slot.id} item={slot} toolVersion={report.toolVersion}
        question={report.questions.find((one) => one.id === slot.question)?.question ?? ''} location={location} label={label} saving={pending !== null}
        recorded={recorded.some(({ item }) => item.id === slot.id)} onRecord={record} onShow={onShow} />
    );
  }

  const coverage = skippedLanguagesNote(report.coverage);
  const checked = new Date(report.generatedAt);
  const [headline, ...headlineDetails] = report.headline.split(' · ');
  return (
    <div className="report" ref={screen}>
      <header className="report-heading" ref={heading} style={{ minHeight: headingMinimum || undefined }}>
        <p className="report-byline">{report.app} <span aria-hidden="true">·</span> Checked{' '}
          <time dateTime={report.generatedAt}>{checked.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>
        </p>
        <h1 aria-label={report.headline}>
          {headline}
          {headlineDetails.map((part) => (
            <span key={part} className="report-headline-detail"><span className="report-headline-divider"> · </span>{part}</span>
          ))}
        </h1>
        {coverage ? <p>{coverage}</p> : null}
        {noDoors && report.questions[0]?.status !== 'not-applicable' ? <p>App Atlas didn’t find any ways into this app.</p> : null}
        {report.intentWarnings.length ? <details>
          <summary>Notes about atlas.json</summary>
          <ul>{report.intentWarnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
        </details> : null}
      </header>

      <section aria-labelledby="report-look">
        <h2 id="report-look">Look at this</h2>
        {report.problemCount === 0 && top.length === 0 ? (
          <p className="report-empty">
            Nothing to look at.{report.couldntTellCount > 0 ? ' The things App Atlas couldn’t tell are below.' : ''}
          </p>
        ) : null}
        <div className="report-cards">
          {top.map((slot) => {
            const item = 'item' in slot ? slot.item : slot;
            return show(slot, 'featured', report.questions.find((question) => question.id === item.question)?.question);
          })}
        </div>
        {more > 0 || hadMore ? (
          <p className="report-more" aria-hidden={more <= 0}>{more > 0 ? `and ${more} more in the questions below` : '\u00a0'}</p>
        ) : null}
      </section>

      <section aria-labelledby="report-questions">
        <h2 id="report-questions">The six questions</h2>
        <ol className="report-questions">
          {report.questions.map((question) => {
            const slots: (ReportItem | Recorded)[] = [...question.items];
            for (const note of completed.filter(({ item }) => item.question === question.id).sort((a, b) => a.questionIndex - b.questionIndex)) {
              slots.splice(note.questionIndex, 0, note);
            }
            const summary = (
              <>
                <span className="report-number" aria-hidden="true">{question.number}</span>
                <span className="report-question">{question.question}</span>
                <span className="report-chip" data-status={question.status}>{STATUS[question.status]}</span>
                <span className="report-answer">{question.status === 'no-verdict' ? (report.gate.reason ?? question.answer) : question.answer}</span>
              </>
            );
            return (
              <li key={question.id}>
                {slots.length === 0 ? (
                  <>
                    <div className="report-row">{summary}</div>
                    <QuestionWrong question={question} toolVersion={report.toolVersion} />
                  </>
                ) : (
                  <details>
                    <summary className="report-row">{summary}</summary>
                    {question.id === 'data-goes' ? (
                      <ul className="report-destinations">
                        {question.items.map((item) => (
                          <li key={item.id}><p>{item.sentence}</p><Receipts receipt={item.receipt} load={(index) => fetchReceiptSource(item.id, index)} /></li>
                        ))}
                      </ul>
                    ) : (
                      <div className="report-row-items">{slots.map((slot) => show(slot, question.id))}</div>
                    )}
                    <QuestionWrong question={question} toolVersion={report.toolVersion} />
                  </details>
                )}
              </li>
            );
          })}
        </ol>
      </section>
    </div>
  );
}

/**
 * The "this answer is wrong" draft, shown on the page before anything leaves the
 * machine: the exact text, a button to copy it, and the link that opens it as a GitHub
 * draft the owner can still edit.
 */
function IssueDraft({ issue }: { issue: WrongAnswerIssue }) {
  const [copied, setCopied] = useState(false);
  const text = `${issue.title}\n\n${issue.body}`;
  async function copyDraft() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }
  return (
    <div className="report-draft">
      <p>This is what a GitHub issue about it would say. Nothing has been sent, and none of your code is in it.</p>
      <pre>{text}</pre>
      <div className="report-draft-actions">
        <button type="button" onClick={() => void copyDraft()}>{copied ? 'Copied' : 'Copy draft'}</button>
        <a className="report-draft-open" href={issue.url} target="_blank" rel="noreferrer">Open this draft on GitHub</a>
        <span>You can edit it there before you submit.</span>
      </div>
    </div>
  );
}

/**
 * "Wrong answer?" for a whole question, so a "No issue found" that missed something
 * can be reported even though there is no finding to point at.
 */
function QuestionWrong({ question, toolVersion }: { question: Report['questions'][number]; toolVersion: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="report-question-wrong">
      <button type="button" className="report-wrong" aria-expanded={open} onClick={() => setOpen(!open)}>
        Wrong answer?
      </button>
      {open ? <IssueDraft issue={wrongQuestionIssue(question, toolVersion)} /> : null}
    </div>
  );
}

function RecordedNotice({ height, focus }: { height: number | undefined; focus: boolean }) {
  const notice = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focus) notice.current?.focus({ preventScroll: true });
  }, [focus]);

  return (
    <div className={height ? 'report-recorded is-settling' : 'report-recorded'}
      style={height ? { '--recorded-height': `${height}px` } as CSSProperties : undefined}>
      <div className="report-recorded-note" ref={notice} tabIndex={-1} role="status">Recorded in atlas.json</div>
    </div>
  );
}

/** Shows a finding and its available actions wherever the reader opens it. */
export function ReportCard({ item, toolVersion, question, label, location, saving, recorded, onRecord, onShow, hideEvidence, allowIntent = true }: {
  item: ReportItem;
  /** The version that gave this answer, for the "Wrong answer?" issue (no link without it). */
  toolVersion?: string;
  /** The question this item sits under, as the report words it. */
  question?: string;
  label?: string;
  location: string;
  saving: boolean;
  recorded: boolean;
  onRecord: (item: ReportItem, reason: string) => Promise<void>;
  onShow: (id: string) => Promise<void>;
  hideEvidence?: boolean;
  allowIntent?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const issue = toolVersion && question ? wrongAnswerIssue(item, { toolVersion, question }) : null;
  const [reason, setReason] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const intentButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (editing) input.current?.focus();
  }, [editing]);

  async function copy() {
    if (!item.fixPrompt) return;
    setError('');
    try {
      await navigator.clipboard.writeText(item.fixPrompt);
      setMessage('Copied — paste it into your agent');
    } catch {
      setError('Couldn’t copy the prompt. Allow clipboard access and try again.');
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    if (!reason.trim()) {
      setError('Enter a reason before saving.');
      input.current?.focus();
      return;
    }
    try {
      await onRecord(item, reason.trim());
      setEditing(false);
      setReason('');
      intentButton.current?.focus();
    } catch (problem) {
      setError((problem as Error).message);
    }
  }

  async function showOnMap() {
    if (!item.nodeId) return;
    setError('');
    try {
      await onShow(item.nodeId);
    } catch {
      setError('App Atlas couldn’t find this on the map. Try checking the app again.');
    }
  }

  return (
    <article className="report-card" data-report-item={item.id} data-report-slot={location}>
      {label ? <p className="report-card-label">{label}</p> : null}
      <p className="report-sentence">{item.sentence}</p>
      {hideEvidence ? null : <Receipts receipt={item.receipt} load={(index) => fetchReceiptSource(item.id, index)} hidePreview={item.question === 'secrets'} />}
      <div className="report-actions">
        {item.fixPrompt ? (
          <button type="button" className="report-primary" onClick={() => void copy()}>
            {item.kind === 'problem' ? 'Copy fix prompt' : 'Copy prompt'}
          </button>
        ) : null}
        {item.intent && allowIntent ? (
          <button type="button" ref={intentButton} aria-expanded={editing} onClick={() => { setError(''); setEditing(!editing); }}>
            {/* A table approval covers reading only; saying so keeps it from sounding like it covers the writes too. */}
            {item.intent.key === 'tables' ? 'Approve read access' : 'This is intended'}
          </button>
        ) : null}
        {item.nodeId ? <button type="button" onClick={() => void showOnMap()}>Show me</button> : null}
        {issue ? (
          <button type="button" className="report-wrong" aria-expanded={drafting} onClick={() => setDrafting(!drafting)}>
            Wrong answer?
          </button>
        ) : null}
      </div>
      {issue && drafting ? <IssueDraft issue={issue} /> : null}
      {editing ? (
        <form className="report-intent" onSubmit={(event) => void save(event)}>
          <label>{item.intent?.read ? `Why should ${TABLE_READ_LABEL[item.intent.read].toLowerCase()} be able to read these rows?` : 'Why is this intended?'}
            <input ref={input} required value={reason} onChange={(event) => setReason(event.target.value)} />
          </label>
          <button type="submit" className="report-primary" disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
        </form>
      ) : null}
      {/* A key sent to the browser on purpose stays listed, now as the owner's reason ("info"). */}
      <div className="report-feedback" role="status">{message || (recorded
        ? item.kind === 'info' ? 'Recorded in atlas.json.' : 'Recorded in atlas.json. App Atlas still finds this after checking again.'
        : '')}</div>
      {error ? <p className="report-error" role="alert">{error}</p> : null}
    </article>
  );
}

/** Receipts shown before "more lines": the door and the line it reaches tell the story. */
const RECEIPTS_SHOWN = 2;

/**
 * The lines behind a finding. A table's rule can rest on four policies in one migration,
 * and four identical-looking boxes push the buttons off the card, so after the first two
 * the rest wait behind a toggle.
 */
export function Receipts({ receipt, load, hidePreview }: { receipt: ReceiptLine[]; load: (index: number) => Promise<SourceSlice>; hidePreview?: boolean }) {
  const [all, setAll] = useState(false);
  if (receipt.length === 0) return <p className="report-unavailable">App Atlas didn’t record a line of code for this.</p>;
  const hidden = receipt.length - RECEIPTS_SHOWN;
  const shown = all || hidden <= 0 ? receipt : receipt.slice(0, RECEIPTS_SHOWN);
  return (
    <div className="report-receipts">
      {shown.map((line, index) => <Receipt key={`${line.path}:${line.line}`} receipt={line} load={() => load(index)} hidePreview={hidePreview} />)}
      {hidden > 0 ? (
        <button type="button" className="report-more-lines" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Show fewer lines' : `Show ${hidden} more ${hidden === 1 ? 'line' : 'lines'}`}
        </button>
      ) : null}
    </div>
  );
}

function Receipt({ receipt, load, hidePreview }: { receipt: ReceiptLine; load: () => Promise<SourceSlice>; hidePreview?: boolean }) {
  const [source, setSource] = useState<SourceSlice | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);

  async function toggle() {
    setOpen(!open);
    if (open || source) return;
    setError('');
    try {
      setSource(await load());
    } catch {
      setError('App Atlas couldn’t open this line of code.');
    }
  }

  return (
    <div className="report-receipt">
      <button type="button" aria-expanded={open} onClick={() => void toggle()}>
        <span className="report-receipt-path">{receipt.path}:{receipt.line}</span>
        <span className="report-receipt-toggle">{open ? 'Hide code' : 'Show code'}</span>
        {!hidePreview && receipt.code ? <code>{receipt.code}</code> : null}
      </button>
      {open ? (
        source ? <pre><code>{source.code}{source.truncated ? '…' : ''}</code></pre>
          : <p className="report-unavailable" role="status">{error || 'Opening source…'}</p>
      ) : null}
    </div>
  );
}

