import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { ScreenshotCommand, ScreenshotUpdate } from '@/lib/core/contracts';
import '../session/style.css';
import './style.css';

function Screenshot() {
  const connection = useRef<chrome.runtime.Port>(null);
  const reviewing = useRef(false);
  const [ready, setReady] = useState(false);
  const [attached, setAttached] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('Connecting to BugTrace…');
  const [preview, setPreview] =
    useState<Extract<ScreenshotUpdate, { type: 'preview' }>>();

  useEffect(() => {
    const port = chrome.runtime.connect({ name: 'screenshot' });
    connection.current = port;
    function disconnected() {
      connection.current = null;
      reviewing.current = false;
      setPreview(undefined);
      setReady(false);
      setStatus('Reopen BugTrace to start a new review.');
    }
    function onUpdate(update: ScreenshotUpdate) {
      setBusy(false);
      reviewing.current = update.type === 'preview';
      setPreview(update.type === 'preview' ? update : undefined);
      switch (update.type) {
        case 'ready':
          setAttached(update.attached);
          setReady(true);
          setStatus(update.attached ? 'Screenshot attached.' : '');
          break;
        case 'preview':
          setStatus('Review the screenshot before attaching it.');
          break;
        case 'cleared':
          setStatus('Screenshot discarded or expired.');
          break;
        case 'attached':
          setAttached(true);
          setStatus('Screenshot attached.');
          break;
        case 'error':
          setStatus(update.message);
          break;
      }
    }
    function close() {
      port.disconnect();
    }
    function onBlur() {
      if (!reviewing.current) return;
      close();
      disconnected();
      setStatus('Screenshot review closed when the popup lost focus.');
    }
    port.onMessage.addListener(onUpdate);
    port.onDisconnect.addListener(disconnected);
    window.addEventListener('pagehide', close);
    window.addEventListener('blur', onBlur);
    void chrome.windows
      .getCurrent()
      .then(({ id }) => {
        if (connection.current !== port) return;
        if (id === undefined) return close();
        port.postMessage({
          type: 'open',
          windowId: id,
        } satisfies ScreenshotCommand);
      })
      .catch(close);
    return () => {
      window.removeEventListener('pagehide', close);
      window.removeEventListener('blur', onBlur);
      port.onMessage.removeListener(onUpdate);
      port.onDisconnect.removeListener(disconnected);
      close();
    };
  }, []);

  useEffect(() => {
    if (!preview) return;
    const timer = window.setTimeout(
      () => {
        setPreview(undefined);
        setStatus('Screenshot expired.');
      },
      Math.max(0, preview.expires - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [preview]);

  function request(command: ScreenshotCommand) {
    setBusy(true);
    setPreview(undefined);
    try {
      if (!connection.current) throw new Error('Popup disconnected');
      reviewing.current =
        command.type === 'capture' || command.type === 'confirm';
      connection.current.postMessage(command);
    } catch {
      setReady(false);
      setStatus('Reopen BugTrace to start a new review.');
    }
  }

  return (
    <main className="screenshot-popup">
      <h1>BugTrace screenshot</h1>
      {status && <p role="status">{status}</p>}
      {preview ? (
        <>
          <img src={preview.png} alt="Fixture viewport preview" />
          <div className="actions">
            <button
              className="primary"
              onClick={(event) => {
                if (event.isTrusted)
                  request({
                    type: 'confirm',
                    candidateId: preview.candidateId,
                  });
              }}
            >
              Attach screenshot
            </button>
            <button onClick={() => request({ type: 'discard' })}>
              Discard
            </button>
          </div>
        </>
      ) : (
        ready &&
        !attached && (
          <>
            <p>
              Clear secrets from the BugTrace fixture before capturing its
              visible area.
            </p>
            <button
              className="primary"
              disabled={busy}
              onClick={(event) => {
                if (event.isTrusted) request({ type: 'capture' });
              }}
            >
              Capture fixture
            </button>
          </>
        )
      )}
      <button
        onClick={() => {
          void chrome.tabs
            .create({ url: chrome.runtime.getURL('session.html') })
            .then(() => window.close());
        }}
      >
        Open recording controls
      </button>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<Screenshot />);
