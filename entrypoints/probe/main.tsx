import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from '@/components/ui/button';
import './style.css';

function Probe() {
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [status, setStatus] = useState('Checking the fixture session…');
  const [preview, setPreview] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function refresh() {
    const response = await chrome.runtime.sendMessage('status');
    setCounts(response.counts ?? {});
    setStatus(
      response.active
        ? 'Fixture probe active'
        : 'Open the local fixture and invoke BugTrace to start.',
    );
  }

  useEffect(() => {
    void refresh().catch(() => setStatus('Could not reach the probe.'));
    const onInvalidated = (message: unknown) => {
      if (message === 'preview-invalidated') setPreview(undefined);
    };
    chrome.runtime.onMessage.addListener(onInvalidated);
    return () => chrome.runtime.onMessage.removeListener(onInvalidated);
  }, []);

  useEffect(() => {
    if (!preview) return;
    const port = chrome.runtime.connect({ name: 'preview' });
    const timer = setTimeout(() => setPreview(undefined), 15_000);
    return () => {
      clearTimeout(timer);
      port.disconnect();
    };
  }, [preview]);

  async function run(command: 'capture' | 'review' | 'discard' | 'stop') {
    setBusy(true);
    setPreview(undefined);
    try {
      const response = await chrome.runtime.sendMessage(command);
      if (response.png) setPreview(response.png);
      if (response.error) setStatus(response.error);
      if (response.reviewed !== undefined)
        setStatus(
          response.reviewed
            ? 'Fixture image reviewed.'
            : 'Fixture image expired or the target changed.',
        );
      if (response.discarded) setStatus('Fixture image discarded.');
      if (response.stopped) await refresh();
    } catch {
      setStatus('Could not reach the probe.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="w-80 space-y-4 bg-white p-4 text-neutral-900">
      <h1 className="text-lg font-semibold">BugTrace feasibility</h1>
      <p role="status" className="text-sm">
        {status}
      </p>
      {Object.entries(counts).length > 0 && (
        <>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-sm">
            {Object.entries(counts).map(([name, count]) => (
              <div key={name} className="flex justify-between">
                <dt>{name}</dt>
                <dd>{count}</dd>
              </div>
            ))}
          </dl>
          {preview ? (
            <>
              <img
                className="rounded border"
                src={preview}
                alt="Captured fixture viewport"
              />
              <div className="flex gap-2">
                <Button disabled={busy} onClick={() => void run('review')}>
                  Confirm review
                </Button>
                <Button disabled={busy} onClick={() => void run('discard')}>
                  Discard
                </Button>
              </div>
            </>
          ) : (
            <>
              <p className="text-sm">
                Clear secrets from the fixture before capturing its visible
                area.
              </p>
              <div className="flex gap-2">
                <Button disabled={busy} onClick={() => void run('capture')}>
                  Capture fixture
                </Button>
                <Button disabled={busy} onClick={() => void run('stop')}>
                  Stop
                </Button>
              </div>
            </>
          )}
        </>
      )}
    </main>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<Probe />);
