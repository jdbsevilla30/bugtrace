import type { BridgeEntry } from '../core/contracts';

// Chrome serializes this function when injecting it. Keep all runtime dependencies local.
export function mainWorld(config: { channel: string; expires: number } | null) {
  const scope = globalThis as typeof globalThis & {
    __bugtraceStopMain?: () => void;
  };
  scope.__bugtraceStopMain?.();
  if (!config || Date.now() >= config.expires) return false;

  const { channel, expires } = config;
  const controller = new AbortController();
  const restore: Array<() => void> = [];
  const pageConsole = console;
  const apply = Reflect.apply;
  const descriptorOf = Object.getOwnPropertyDescriptor;
  const define = Object.defineProperty;
  const min = Math.min;
  const isError = (
    Error as ErrorConstructor & { isError?: (value: unknown) => boolean }
  ).isError;
  const createEvent = CustomEvent;
  const dispatch = window.dispatchEvent.bind(window);
  const now = Date.now;
  let publishing = false;

  function publish(detail: string) {
    if (controller.signal.aborted || now() >= expires || publishing) return;
    publishing = true;
    try {
      dispatch(new createEvent(channel, { detail }));
    } catch {
      // Diagnostics must preserve the page's console and exception behavior.
    } finally {
      publishing = false;
    }
  }

  for (const level of ['debug', 'log', 'info', 'warn', 'error'] as const) {
    try {
      const descriptor = descriptorOf(pageConsole, level);
      if (!descriptor || typeof descriptor.value !== 'function') continue;
      const original: (...args: unknown[]) => unknown = descriptor.value;
      const wrapper = {
        [level](this: unknown, ...args: unknown[]) {
          try {
            return apply(original, this, args);
          } finally {
            publish(
              `{"kind":"console","payload":{"level":"${level}","argumentCount":${min(255, args.length)}}}`,
            );
          }
        },
      }[level]!;
      define(pageConsole, level, { ...descriptor, value: wrapper });
      restore.push(() => {
        if (descriptorOf(pageConsole, level)?.value === wrapper)
          define(pageConsole, level, descriptor);
      });
    } catch {
      // Frozen or otherwise unavailable console methods are a coverage gap.
    }
  }

  const options = { signal: controller.signal };
  type Exception = Extract<BridgeEntry, { kind: 'exception' }>['payload'];
  const coordinate = (value: number) =>
    Number.isInteger(value) && value > 0 && value <= 0x7fffffff
      ? value
      : undefined;

  function exception(
    type: Exception['type'],
    value: unknown,
    line?: number,
    column?: number,
  ) {
    // Native branding does not inspect properties, coerce values, or invoke Proxy traps.
    const category = isError?.(value) ? ',"category":"error"' : '';
    const row = line === undefined ? '' : `,"line":${line}`;
    const col = column === undefined ? '' : `,"column":${column}`;
    publish(
      `{"kind":"exception","payload":{"type":"${type}"${category}${row}${col}}}`,
    );
  }

  window.addEventListener(
    'error',
    (event) => {
      if (event.isTrusted && event instanceof ErrorEvent)
        exception(
          'uncaught',
          event.error,
          coordinate(event.lineno),
          coordinate(event.colno),
        );
    },
    options,
  );
  window.addEventListener(
    'unhandledrejection',
    (event) => {
      if (event.isTrusted) exception('unhandled-rejection', event.reason);
    },
    options,
  );
  window.addEventListener('pagehide', stop, options);
  const timer = window.setTimeout(stop, expires - now());

  function stop() {
    controller.abort();
    window.clearTimeout(timer);
    if (scope.__bugtraceStopMain === stop) delete scope.__bugtraceStopMain;
    for (const restoreMethod of restore) {
      try {
        restoreMethod();
      } catch {
        // The page may have frozen or replaced the descriptor since installation.
      }
    }
  }

  scope.__bugtraceStopMain = stop;
  return restore.length === 5;
}
