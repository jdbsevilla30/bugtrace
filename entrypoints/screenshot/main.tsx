import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from '@/components/ui/button';
import type { ScreenshotCommand, ScreenshotUpdate } from '@/lib/core/contracts';
import '@/components/ui/theme.css';
import './style.css';

function Screenshot() {
  const connection = useRef<chrome.runtime.Port>(null);
  const reviewing = useRef(false);
  const requested = useRef(false);
  const captureButton = useRef<HTMLButtonElement>(null);
  const attachButton = useRef<HTMLButtonElement>(null);
  const controlsButton = useRef<HTMLButtonElement>(null);
  const [ready, setReady] = useState(false);
  const [attached, setAttached] = useState(false);
  const [pending, setPending] = useState<ScreenshotCommand['type']>();
  const [failed, setFailed] = useState(false);
  const [status, setStatus] = useState('Connecting to BugTrace…');
  const [preview, setPreview] =
    useState<Extract<ScreenshotUpdate, { type: 'preview' }>>();

  useEffect(() => {
    const port = chrome.runtime.connect({ name: 'screenshot' });
    connection.current = port;
    function disconnected() {
      connection.current = null;
      reviewing.current = false;
      setPending(undefined);
      setFailed(true);
      setPreview(undefined);
      setReady(false);
      setStatus('Reopen BugTrace to start a new review.');
    }
    function onUpdate(update: ScreenshotUpdate) {
      setPending(undefined);
      setFailed(update.type === 'error');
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

  useEffect(() => {
    if (!requested.current || pending) return;
    if (preview) attachButton.current?.focus();
    else (captureButton.current ?? controlsButton.current)?.focus();
  }, [preview, attached, pending, ready]);

  function request(command: ScreenshotCommand) {
    requested.current = true;
    setPending(command.type);
    setFailed(false);
    setStatus(
      command.type === 'capture'
        ? 'Capturing screenshot…'
        : command.type === 'confirm'
          ? 'Attaching screenshot…'
          : 'Discarding screenshot…',
    );
    setPreview(undefined);
    try {
      if (!connection.current) throw new Error('Popup disconnected');
      reviewing.current =
        command.type === 'capture' || command.type === 'confirm';
      connection.current.postMessage(command);
    } catch {
      setPending(undefined);
      setFailed(true);
      setReady(false);
      setStatus('Reopen BugTrace to start a new review.');
    }
  }

  return (
    <main className="screenshot-popup">
      <header>
        <h1>BugTrace screenshot</h1>
      </header>
      <section className="screenshot-content" aria-label="Screenshot review">
        {status && (
          <p
            className={failed || attached ? 'feedback' : 'muted'}
            role={failed ? 'alert' : 'status'}
          >
            {status}
          </p>
        )}
        {preview ? (
          <>
            <img src={preview.png} alt="Fixture viewport preview" />
            <div className="actions">
              <Button onClick={() => request({ type: 'discard' })}>
                Discard
              </Button>
              <Button
                ref={attachButton}
                variant="primary"
                onClick={(event) => {
                  if (event.isTrusted)
                    request({
                      type: 'confirm',
                      candidateId: preview.candidateId,
                    });
                }}
              >
                Attach screenshot
              </Button>
            </div>
          </>
        ) : (
          ready &&
          !attached &&
          (!pending || pending === 'capture') && (
            <>
              <p>
                Clear secrets from the BugTrace fixture before capturing its
                visible area.
              </p>
              <Button
                ref={captureButton}
                disabled={Boolean(pending)}
                variant="primary"
                onClick={(event) => {
                  if (event.isTrusted) request({ type: 'capture' });
                }}
              >
                Capture fixture
              </Button>
            </>
          )
        )}
      </section>
      <footer>
        <Button
          ref={controlsButton}
          onClick={() => {
            void chrome.tabs
              .create({ url: chrome.runtime.getURL('session.html') })
              .then(() => window.close())
              .catch(() => {
                setFailed(true);
                setStatus('Could not open recording controls. Try again.');
              });
          }}
        >
          Open recording controls
        </Button>
      </footer>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<Screenshot />);
