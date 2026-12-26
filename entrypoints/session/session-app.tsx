import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import type { Command, Report } from '@/lib/core/contracts';
import { reportSchema } from '@/lib/core/contracts';
import { serializeHtml, serializeJson } from '@/lib/core/report-export';
import {
  captureScope,
  coverageFields,
  eventKinds,
  eventRow,
  imageFields,
  noCoverageGaps,
  reportFields,
  timelineColumns,
  timestamp,
  words,
} from '@/lib/core/report-view';
import type { SessionStatus } from '@/lib/storage/repository';

type Status = {
  active?: Omit<SessionStatus, 'state' | 'endReason'>;
  last?: SessionStatus;
  error?: string;
};
type Summary = Omit<Report, 'events' | 'image'>;

async function send<T>(command: Command): Promise<T> {
  const result: unknown = await chrome.runtime.sendMessage(command);
  if (
    result &&
    typeof result === 'object' &&
    'error' in result &&
    typeof result.error === 'string'
  )
    throw new Error(result.error);
  return result as T;
}

function Fields({ entries }: { entries: [string, string][] }) {
  return (
    <dl className="fields">
      {entries.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Coverage({ coverage }: { coverage: Report['coverage'] }) {
  const gaps = coverageFields(coverage);
  return gaps.length ? <Fields entries={gaps} /> : <p>{noCoverageGaps}</p>;
}

function download(report: Report, format: 'html' | 'json') {
  const html = format === 'html';
  const content = html ? serializeHtml(report) : serializeJson(report);
  const blob = new Blob([content], {
    type: html ? 'text/html;charset=utf-8' : 'application/json;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = `bugtrace-${report.sessionId}.${format}`;
    link.click();
  } finally {
    // Let Chrome begin reading the download before releasing its object URL.
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function Viewer({
  id,
  revision,
  busy,
  onDelete,
  deleteError,
}: {
  id: string;
  revision: number;
  busy: boolean;
  onDelete: () => void;
  deleteError?: string;
}) {
  const [report, setReport] = useState<Report>();
  const [error, setError] = useState('');
  const [exportError, setExportError] = useState('');
  const [exportNotice, setExportNotice] = useState('');
  const [kind, setKind] = useState('all');

  useEffect(() => {
    let cancelled = false;
    void send<Report | null>({ type: 'report', sessionId: id }).then(
      (value) => {
        if (cancelled) return;
        if (value == null) {
          setError('This report is no longer in local history.');
          return;
        }
        const parsed = reportSchema.safeParse(value);
        if (parsed.success) {
          setReport(parsed.data);
          setError('');
        } else
          setError(
            'The saved report does not match the BugTrace report format.',
          );
      },
      () => {
        if (!cancelled)
          setError(
            'Could not load this report. Refresh BugTrace to try again.',
          );
      },
    );
    return () => {
      cancelled = true;
    };
  }, [id, revision]);

  function exportReport(format: 'html' | 'json') {
    if (!report) return;
    setExportError('');
    setExportNotice('');
    try {
      download(report, format);
      setExportNotice(`${format.toUpperCase()} download started.`);
    } catch {
      setExportError(
        'Could not prepare the export. Refresh the report and try again.',
      );
    }
  }

  if (!report)
    return (
      <section className="report" aria-labelledby="report-heading">
        <h2 id="report-heading">Report</h2>
        {error ? (
          <p className="feedback" role="alert">
            {error}
          </p>
        ) : (
          <p className="muted" role="status">
            Loading report…
          </p>
        )}
      </section>
    );
  const events =
    kind === 'all'
      ? report.events
      : report.events.filter((event) => event.kind === kind);

  return (
    <section className="report" aria-labelledby="report-heading">
      <div className="section-head report-header">
        <div>
          <h2 id="report-heading">Report</h2>
          <p className="report-date muted">{timestamp(report.startedAt)}</p>
        </div>
        <div className="actions">
          <Button disabled={busy} onClick={() => exportReport('html')}>
            Export HTML
          </Button>
          <Button disabled={busy} onClick={() => exportReport('json')}>
            Export JSON
          </Button>
          <Button
            className="quiet-action"
            variant="danger"
            disabled={busy}
            onClick={onDelete}
          >
            Delete report
          </Button>
        </div>
      </div>
      {deleteError && (
        <p className="feedback" role="alert">
          {deleteError}
        </p>
      )}
      {exportError && (
        <p className="feedback" role="alert">
          {exportError}
        </p>
      )}
      {exportNotice && (
        <p className="feedback" role="status">
          {exportNotice}
        </p>
      )}
      <details className="report-details">
        <summary>
          Recording details and coverage
          {coverageFields(report.coverage).length > 0 && (
            <span className="coverage-note"> · Capture gaps recorded</span>
          )}
        </summary>
        <div className="report-details-body">
          <Fields entries={reportFields(report)} />
          <h3>Coverage</h3>
          <Coverage coverage={report.coverage} />
        </div>
      </details>
      <section className="timeline" aria-labelledby="timeline-heading">
        <div className="section-head">
          <div>
            <h3 id="timeline-heading">Timeline</h3>
            <p role="status" className="muted timeline-count">
              {events.length} of {report.events.length} saved events
            </p>
          </div>
          <label className="event-filter">
            Event kind
            <select
              value={kind}
              onChange={(event) => setKind(event.target.value)}
            >
              <option value="all">All events</option>
              {Object.entries(eventKinds).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        </div>
        {events.length ? (
          <div
            className="table-wrap"
            tabIndex={0}
            role="region"
            aria-label="Timeline rows"
          >
            <table aria-label="Timeline">
              <thead>
                <tr>
                  {timelineColumns.map((column) => (
                    <th key={column} scope="col">
                      {column}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {events.map((event) => {
                  const row = eventRow(event);
                  return (
                    <tr key={event.seq}>
                      <td>{row.sequence}</td>
                      <td>{row.offset}</td>
                      <td>{row.kind}</td>
                      <td>{row.page}</td>
                      <td>{row.source}</td>
                      <td>
                        <Fields entries={row.details} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="empty-state">
            {report.events.length
              ? 'No events match this filter.'
              : 'No events were saved.'}
          </p>
        )}
      </section>
      {report.image && (
        <section className="attachment">
          <h3>{report.image.png ? 'Screenshot' : 'Attachment metadata'}</h3>
          {report.image.png && (
            <img
              className="report-screenshot"
              src={report.image.png}
              alt="Approved fixture screenshot"
            />
          )}
          <Fields entries={imageFields(report.image)} />
        </section>
      )}
    </section>
  );
}

function recordingLabel(status: Status) {
  if (status.active)
    return `Recording · ${status.active.eventCount} saved events`;
  if (status.last?.endReason)
    return `Recording ended (${words(status.last.endReason)}) · ${status.last.eventCount} saved events`;
  return 'No recording is active.';
}

export function SessionApp() {
  const [status, setStatus] = useState<Status>();
  const [history, setHistory] = useState<Summary[]>();
  const [historyError, setHistoryError] = useState('');
  const [selected, setSelected] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<{
    action: 'stop' | 'delete' | 'delete-all';
    message: string;
  }>();
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);
  const lastId = status?.last?.id;
  const historyHeading = useRef<HTMLHeadingElement>(null);
  const reportRegion = useRef<HTMLDivElement>(null);
  const focusReportOnSelect = useRef(false);

  useEffect(() => {
    if (selected && focusReportOnSelect.current) {
      focusReportOnSelect.current = false;
      reportRegion.current?.focus();
    }
  }, [selected]);

  useEffect(() => {
    let cancelled = false;
    let timer: number;
    async function refresh() {
      if (!document.hidden) {
        try {
          const next: Status = await chrome.runtime.sendMessage({
            type: 'status',
          } satisfies Command);
          if (!cancelled) setStatus(next);
        } catch {
          if (!cancelled)
            setStatus({
              error:
                'Could not check recording status. Refresh BugTrace to try again.',
            });
        }
      }
      if (!cancelled) timer = window.setTimeout(() => void refresh(), 1500);
    }
    void refresh();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [revision]);

  useEffect(() => {
    const onVisible = () => {
      if (!document.hidden) setRevision((previous) => previous + 1);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void send<Summary[]>({ type: 'history' }).then(
      (rows) => {
        if (!cancelled) {
          setHistoryError('');
          setHistory(rows);
          setSelected((id) =>
            rows.some((row) => row.sessionId === id) ? id : rows[0]?.sessionId,
          );
        }
      },
      () => {
        if (!cancelled)
          setHistoryError(
            'Could not read local history. Refresh BugTrace to try again.',
          );
      },
    );
    return () => {
      cancelled = true;
    };
  }, [lastId, revision]);

  async function change(
    command: Extract<Command, { type: 'stop' | 'delete' | 'delete-all' }>,
  ) {
    setBusy(true);
    setActionError(undefined);
    setNotice('');
    try {
      if (command.type === 'stop') {
        const final = await send<SessionStatus | null>(command);
        if (final?.state === 'final') openReport(final.id);
      } else {
        const result = await send<{ deleted: boolean }>(command);
        if (!result?.deleted)
          throw new Error('Could not delete local reports.');
        setSelected(undefined);
        historyHeading.current?.focus();
        setNotice(
          command.type === 'delete'
            ? 'Report deleted.'
            : 'Local history cleared.',
        );
      }
    } catch (error) {
      setActionError({
        action: command.type,
        message:
          error instanceof Error
            ? error.message
            : 'Could not complete the action. Try again.',
      });
    } finally {
      setRevision((previous) => previous + 1);
      setBusy(false);
    }
  }

  function openReport(id: string) {
    setActionError(undefined);
    if (selected === id) reportRegion.current?.focus();
    else {
      focusReportOnSelect.current = true;
      setSelected(id);
    }
  }

  function confirmDelete(id?: string) {
    const message = id
      ? 'Delete this report from local history?'
      : 'Delete all saved reports from local history?';
    if (window.confirm(message))
      void change(
        id ? { type: 'delete', sessionId: id } : { type: 'delete-all' },
      );
  }

  return (
    <>
      <header className="app-header">
        <div className="layout">
          <h1>BugTrace</h1>
        </div>
      </header>
      <main className="layout">
        <section className="recording" aria-labelledby="recording-heading">
          <div className="section-head recording-toolbar">
            <div>
              <h2 id="recording-heading">Recording</h2>
              <p
                className="recording-state"
                role="status"
                data-active={Boolean(status?.active)}
              >
                {status?.error && !status.active
                  ? 'Recording status unavailable'
                  : status
                    ? recordingLabel(status)
                    : 'Checking recording status…'}
              </p>
            </div>
            <div className="actions">
              <Button
                disabled={busy}
                onClick={() => {
                  setActionError(undefined);
                  setRevision((previous) => previous + 1);
                }}
              >
                Refresh
              </Button>
              <Button
                variant="primary"
                disabled={busy || !status?.active}
                onClick={() => {
                  if (status?.active)
                    void change({ type: 'stop', sessionId: status.active.id });
                }}
              >
                Stop recording
              </Button>
            </div>
          </div>
          {status?.error && (
            <p className="feedback" role="alert">
              {status.error}
            </p>
          )}
          {actionError?.action === 'stop' && (
            <p className="feedback" role="alert">
              {actionError.message}
            </p>
          )}
          {status?.active && (
            <div className="recording-details muted">
              <p>Started {timestamp(status.active.startedAt)}</p>
              <Coverage coverage={status.active.coverage} />
            </div>
          )}
          {history &&
            history.length > 0 &&
            status &&
            !status.active &&
            !status.error && (
              <p className="recording-hint muted">
                Start a recording from the BugTrace toolbar action on the page
                you want to capture.
              </p>
            )}
          <details className="capture-scope">
            <summary>Capture scope</summary>
            <p className="muted">{captureScope}</p>
          </details>
        </section>
        <div className="workspace">
          <section className="history" aria-labelledby="history-heading">
            <h2 id="history-heading" ref={historyHeading} tabIndex={-1}>
              Local history
            </h2>
            {historyError && (
              <p className="feedback" role="alert">
                {historyError}
              </p>
            )}
            {actionError?.action === 'delete-all' && (
              <p className="feedback" role="alert">
                {actionError.message}
              </p>
            )}
            {notice && (
              <p className="feedback" role="status">
                {notice}
              </p>
            )}
            {history?.length ? (
              <>
                <ul aria-label="Saved reports">
                  {history.map((row) => (
                    <li key={row.sessionId}>
                      <Button
                        className="report-link"
                        disabled={busy}
                        aria-current={
                          selected === row.sessionId ? 'true' : undefined
                        }
                        onClick={() => {
                          setNotice('');
                          openReport(row.sessionId);
                        }}
                      >
                        <span>{timestamp(row.startedAt)}</span>
                        <span>{words(row.endReason)}</span>
                      </Button>
                    </li>
                  ))}
                </ul>
                <Button
                  className="quiet-action"
                  variant="danger"
                  disabled={busy}
                  onClick={() => confirmDelete()}
                >
                  Delete all reports
                </Button>
              </>
            ) : history ? (
              <p className="muted">No saved reports.</p>
            ) : (
              !historyError && (
                <p className="muted" role="status">
                  Loading history…
                </p>
              )
            )}
            <p className="muted retention">
              Saved in this Chrome profile for up to 30 days, with limits of 25
              reports and 50 MiB.
            </p>
          </section>
          {selected ? (
            <div
              className="report-region"
              ref={reportRegion}
              tabIndex={-1}
              aria-label="Report viewer"
              role="region"
            >
              <Viewer
                key={selected}
                id={selected}
                revision={revision}
                busy={busy}
                onDelete={() => confirmDelete(selected)}
                deleteError={
                  actionError?.action === 'delete'
                    ? actionError.message
                    : undefined
                }
              />
            </div>
          ) : (
            history?.length === 0 &&
            !historyError &&
            status &&
            !status.error && (
              <section
                className="report report-intro"
                aria-labelledby="report-heading"
              >
                <h2 id="report-heading">
                  {status.active
                    ? 'Your recording is in progress'
                    : 'Make your first recording'}
                </h2>
                <p className="muted">
                  {status.active
                    ? 'Reproduce the issue in the recorded tab, then stop recording to review and export the report.'
                    : 'Open the page you want to record, then click BugTrace in the Chrome Extensions menu. Reproduce the issue and return here to stop.'}
                </p>
              </section>
            )
          )}
        </div>
      </main>
    </>
  );
}
