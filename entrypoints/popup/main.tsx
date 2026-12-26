import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from '@/components/ui/button';
import type { Command } from '@/lib/core/contracts';
import { captureScope, coverageFields, words } from '@/lib/core/report-view';
import type { SessionStatus } from '@/lib/storage/repository';
import { ScreenshotReview } from './screenshot-review';
import './style.css';

type Status = {
  active?: Omit<SessionStatus, 'state' | 'endReason'>;
  last?: SessionStatus;
  canStart: boolean;
  canScreenshot: boolean;
  error?: string;
};

function Popup() {
  const [status, setStatus] = useState<Status>();
  const [pending, setPending] = useState<'start' | 'stop' | 'reports'>();
  const [error, setError] = useState('');

  useEffect(() => {
    if (pending) return;
    let open = true;
    let timer: number;
    async function refresh() {
      try {
        const next: Status = await chrome.runtime.sendMessage({
          type: 'status',
        } satisfies Command);
        if (!next) throw new Error('Recording status missing');
        if (open) setStatus(next);
      } catch {
        if (open) {
          setStatus({
            canStart: false,
            canScreenshot: false,
            error:
              'Could not check recording status. Reopen BugTrace to try again.',
          });
        }
      }
      if (open) timer = window.setTimeout(() => void refresh(), 1500);
    }
    void refresh();
    return () => {
      open = false;
      window.clearTimeout(timer);
    };
  }, [pending]);

  const active = status?.active;
  const coverage = active ? coverageFields(active.coverage) : [];
  const state = active
    ? 'Recording'
    : status?.last?.endReason
      ? `Recording ended (${words(status.last.endReason)})`
      : status?.error
        ? 'Recording status unavailable'
        : status?.canStart
          ? 'Ready to record'
          : status
            ? 'This tab can’t be recorded'
            : 'Checking recording status…';

  async function changeRecording() {
    setPending(active ? 'stop' : 'start');
    setError('');
    try {
      const command: Command = active
        ? { type: 'stop', sessionId: active.id }
        : { type: 'start' };
      const result = await chrome.runtime.sendMessage(command);
      if (result?.error) throw new Error(result.error);
      if (command.type === 'stop') {
        if (result?.state !== 'final')
          throw new Error('Could not stop recording. Try again.');
        setStatus(
          (current) =>
            current && {
              ...current,
              active: undefined,
              canScreenshot: false,
              last: result,
            },
        );
      } else if (!result?.started && !result?.existing) {
        throw new Error(
          'Could not start on this tab. Reopen BugTrace on the page you want to record.',
        );
      }
      setStatus(
        await chrome.runtime.sendMessage({ type: 'status' } satisfies Command),
      );
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : 'Could not update recording. Try again.',
      );
    } finally {
      setPending(undefined);
    }
  }

  async function openReports() {
    setPending('reports');
    setError('');
    try {
      await chrome.tabs.create({ url: chrome.runtime.getURL('session.html') });
      window.close();
    } catch {
      setError('Could not open reports. Try again.');
    } finally {
      setPending(undefined);
    }
  }

  return (
    <main className="popup">
      <header>
        <h1>BugTrace</h1>
      </header>
      <section className="recording-controls" aria-label="Recording controls">
        <p
          className="recording-state"
          data-active={Boolean(active)}
          role="status"
        >
          {state}
          {active && (
            <span className="event-count">
              {active.eventCount} saved events
            </span>
          )}
        </p>
        {active ? (
          <p className="muted">Reproduce the issue in the recorded tab.</p>
        ) : status?.canStart ? (
          <p className="muted">Record diagnostics from this tab.</p>
        ) : (
          status && (
            <p className="muted">
              Open an HTTP or HTTPS page to start recording.
            </p>
          )
        )}
        {(error || status?.error) && (
          <p className="feedback" role="alert">
            {error || status?.error}
          </p>
        )}
        <Button
          variant="primary"
          disabled={Boolean(pending) || (!active && !status?.canStart)}
          onClick={(event) => {
            if (event.isTrusted) void changeRecording();
          }}
        >
          {active ? 'Stop recording' : 'Start recording'}
        </Button>
        <details>
          <summary>
            {coverage.length ? 'Capture scope and gaps' : 'Capture scope'}
          </summary>
          <p className="muted">{captureScope}</p>
          {coverage.length > 0 && (
            <dl aria-label="Capture gaps">
              {coverage.map(([label, value]) => (
                <div className="coverage-row" key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          )}
        </details>
      </section>
      {status?.canScreenshot && <ScreenshotReview />}
      <footer>
        <Button disabled={Boolean(pending)} onClick={() => void openReports()}>
          View reports
        </Button>
      </footer>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<Popup />);
