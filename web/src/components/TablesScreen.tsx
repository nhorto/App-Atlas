/** @fileoverview Shows who can use each table and opens the migrations and Report findings behind a cell. */
import { Fragment, useEffect, useRef, useState } from 'react';
import { TABLE_OPERATIONS, TABLE_OPERATION_LABELS } from '../../../src/model/tables.js';
import { fetchTableReceiptSource, saveIntent } from '../api';
import type { Report, ReportItem, TableOperation } from '../types';
import { Receipts, ReportCard } from './ReportScreen';

interface Props {
  report: Report;
  onReport: (report: Report) => void;
  onShow: (id: string) => Promise<void>;
}

/** Opens a table's rule in place and offers the same actions as its Report finding. */
export function TablesScreen({ report, onReport, onShow }: Props) {
  const [selected, setSelected] = useState<{ table: string; operation: TableOperation } | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const noticeRef = useRef<HTMLParagraphElement>(null);
  const tables = report.tables ?? [];
  const items = new Map(report.questions.flatMap(({ items }) => items.map((item) => [item.id, item] as const)));

  useEffect(() => {
    if (notice) noticeRef.current?.focus({ preventScroll: true });
  }, [notice]);

  async function record(item: ReportItem, reason: string) {
    if (!item.intent) return;
    setSaving(true);
    try {
      const saved = await saveIntent({ ...item.intent, reason });
      if (!saved.applied) throw new Error(saved.warning ?? 'App Atlas couldn’t apply this entry.');
      onReport(saved.report);
      setNotice('Read approval recorded in atlas.json.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="report tables-screen" aria-labelledby="tables-title">
      <header className="report-heading">
        <h1 id="tables-title">Tables</h1>
        {tables.length ? <p>Choose a cell to see the row rule and the migration behind it.</p> : null}
      </header>
      {tables.length ? (
        <div className="tables-scroll">
          <table className="tables-grid" aria-labelledby="tables-title">
            <thead>
              <tr><th scope="col">Table</th>{TABLE_OPERATIONS.map((op) => <th key={op} scope="col">{TABLE_OPERATION_LABELS[op]}</th>)}</tr>
            </thead>
            <tbody>
              {tables.map((table) => {
                const operation = selected?.table === table.id ? selected.operation : null;
                const cell = operation ? table.cells[operation] : null;
                return (
                  <Fragment key={table.id}>
                    <tr>
                      <th scope="row">{table.name}</th>
                      {TABLE_OPERATIONS.map((op) => {
                        const entry = table.cells[op];
                        const state = entry.status === 'problem' ? 'Problem'
                          : entry.status === 'couldnt-tell' && entry.label !== "Couldn't tell" ? 'Check this' : undefined;
                        return (
                          <td key={op}>
                            <button type="button" className="tables-cell report-chip" data-status={entry.status}
                              aria-label={`${table.name}, ${TABLE_OPERATION_LABELS[op]}, ${entry.label}${state ? `, ${state}` : ''}${entry.intended ? ', intended' : ''}`}
                              aria-expanded={operation === op} onClick={() => {
                                setSelected(operation === op ? null : { table: table.id, operation: op });
                                setNotice('');
                              }}>
                              <em className="tables-op" aria-hidden="true">{TABLE_OPERATION_LABELS[op]}</em>
                              {entry.label}
                              {state || entry.intended ? <span>{[state, entry.intended && 'Intended'].filter(Boolean).join(' · ')}</span> : null}
                            </button>
                          </td>
                        );
                      })}
                    </tr>
                    {operation && cell ? (
                      <tr className="tables-detail">
                        <td colSpan={5}>
                          <div className="tables-proof" key={operation}>
                            <h2>{table.name} · {TABLE_OPERATION_LABELS[operation]}</h2>
                            <p>{cell.rule}</p>
                            {cell.intended ? <p><strong>Intended</strong> · {cell.intended.reason} ({cell.intended.file})</p> : null}
                            {notice && cell.intended ? <p ref={noticeRef} tabIndex={-1} role="status">{notice}</p> : null}
                            <Receipts receipt={cell.receipt} load={(index) => fetchTableReceiptSource(table.id, operation, index)} />
                            {cell.itemIds.map((id) => {
                              const item = items.get(id);
                              if (!item) return null;
                              const sameEvidence = item.receipt.every(({ path, line }) => cell.receipt.some((entry) => entry.path === path && entry.line === line));
                              return <ReportCard key={id} item={item} toolVersion={report.toolVersion}
                                question={report.questions.find((one) => one.id === item.question)?.question} location="tables" saving={saving} recorded={false}
                                onRecord={record} onShow={onShow} hideEvidence={sameEvidence} allowIntent={operation === 'select'} />;
                            })}
                          </div>
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : <p>App Atlas found no tables with row rules.</p>}
    </section>
  );
}
