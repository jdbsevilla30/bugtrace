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

  type RequestFailure = Extract<BridgeEntry, { kind: 'request' }>['payload'];
  const clock = performance.now.bind(performance);
  const round = Math.round;
  const then = Promise.prototype.then;
  const responseStatus = descriptorOf(Response.prototype, 'status')?.get;
  const requestMethod = descriptorOf(Request.prototype, 'method')?.get;
  const xhr = XMLHttpRequest.prototype;
  const xhrStatus = descriptorOf(xhr, 'status')?.get;
  const xhrState = descriptorOf(xhr, 'readyState')?.get;
  const addListener = EventTarget.prototype.addEventListener;
  const removeListener = EventTarget.prototype.removeEventListener;

  function knownMethod(method: unknown): RequestFailure['method'] {
    switch (method) {
      case 'GET':
      case 'get':
        return 'GET';
      case 'POST':
      case 'post':
        return 'POST';
      case 'PUT':
      case 'put':
        return 'PUT';
      case 'PATCH':
      case 'patch':
        return 'PATCH';
      case 'DELETE':
      case 'delete':
        return 'DELETE';
      case 'HEAD':
      case 'head':
        return 'HEAD';
      case 'OPTIONS':
      case 'options':
        return 'OPTIONS';
      default:
        return 'other';
    }
  }

  function requestFailure(
    resource: RequestFailure['resource'],
    method: RequestFailure['method'],
    started: number,
    status: number | null,
  ) {
    if (status !== null && (status < 400 || status > 599)) return;
    const durationMs = round(clock() - started);
    const outcome = status === null ? 'failed' : 'http';
    publish(
      `{"kind":"request","payload":{"resource":"${resource}","method":"${method}","outcome":"${outcome}","status":${status},"durationMs":${durationMs}}}`,
    );
  }

  function hook(
    target: object,
    key: string,
    wrap: (
      original: (...args: unknown[]) => unknown,
    ) => (...args: unknown[]) => unknown,
  ) {
    try {
      const descriptor = descriptorOf(target, key);
      if (!descriptor || typeof descriptor.value !== 'function') return false;
      const wrapper = wrap(descriptor.value);
      define(target, key, { ...descriptor, value: wrapper });
      restore.push(() => {
        if (descriptorOf(target, key)?.value === wrapper)
          define(target, key, descriptor);
      });
      return true;
    } catch {
      return false;
    }
  }

  const fetchInstalled =
    Boolean(responseStatus) &&
    hook(scope, 'fetch', (original) => {
      return function fetch(this: unknown, ...args: unknown[]) {
        if (controller.signal.aborted) return apply(original, this, args);
        const started = clock();
        const result = apply(original, this, args);
        let method: RequestFailure['method'] = 'other';
        // Reading RequestInit again could invoke application getters or proxy traps.
        if (args[1] == null) {
          if (typeof args[0] === 'string') method = 'GET';
          else if (requestMethod) {
            try {
              method = knownMethod(apply(requestMethod, args[0], []));
            } catch {
              // Non-Request inputs have no native method getter.
            }
          }
        }
        try {
          return apply(then, result, [
            (response: Response) => {
              try {
                const status: number = apply(responseStatus!, response, []);
                requestFailure('fetch', method, started, status);
              } catch {
                // Preserve the original fulfillment even if inspection fails.
              }
              return response;
            },
            (reason: unknown) => {
              try {
                requestFailure('fetch', method, started, null);
              } catch {
                // Preserve the original rejection even if inspection fails.
              }
              throw reason;
            },
          ]);
        } catch {
          return result;
        }
      };
    });

  const xhrMethods = new WeakMap<XMLHttpRequest, RequestFailure['method']>();
  const xhrObservers = new WeakMap<XMLHttpRequest, () => void>();
  const xhrOpenInstalled = hook(xhr, 'open', (original) => {
    return function open(this: XMLHttpRequest, ...args: unknown[]) {
      const cleanup = xhrObservers.get(this);
      const result = apply(original, this, args);
      cleanup?.();
      xhrMethods.set(this, knownMethod(args[0]));
      return result;
    };
  });
  const xhrSendInstalled =
    Boolean(xhrStatus && xhrState) &&
    hook(xhr, 'send', (original) => {
      return function send(this: XMLHttpRequest, ...args: unknown[]) {
        const started = clock();
        const method = xhrMethods.get(this) ?? 'other';
        const events = ['readystatechange', 'loadend'];
        const cleanup = () => {
          for (const event of events)
            apply(removeListener, this, [event, complete, true]);
          if (xhrObservers.get(this) === cleanup) xhrObservers.delete(this);
        };
        const complete = (event: Event) => {
          if (!event.isTrusted || apply(xhrState!, this, []) !== 4) return;
          const status: number = apply(xhrStatus!, this, []);
          cleanup();
          requestFailure('xmlhttprequest', method, started, status || null);
        };
        let observing = false;
        try {
          if (
            !controller.signal.aborted &&
            apply(xhrState!, this, []) === 1 &&
            !xhrObservers.has(this)
          ) {
            const options = { capture: true, signal: controller.signal };
            for (const event of events)
              apply(addListener, this, [event, complete, options]);
            xhrObservers.set(this, cleanup);
            observing = true;
          }
        } catch {
          cleanup();
        }

        try {
          return apply(original, this, args);
        } catch (error) {
          if (observing) cleanup();
          throw error;
        }
      };
    });

  const options = { signal: controller.signal };
  type Exception = Extract<BridgeEntry, { kind: 'exception' }>['payload'];
  const coordinate = (value: number) =>
    Number.isInteger(value) && value > 0 && value <= 0x7fffffff
      ? value
      : undefined;

  function exception(
    type: Exclude<Exception['type'], 'resource-load'>,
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
    (event: Event) => {
      if (!event.isTrusted) return;
      if (event instanceof ErrorEvent) {
        exception(
          'uncaught',
          event.error,
          coordinate(event.lineno),
          coordinate(event.colno),
        );
        return;
      }
      const target = event.target;
      const resource =
        target instanceof HTMLScriptElement
          ? 'script'
          : target instanceof HTMLLinkElement &&
              target.relList.contains('stylesheet')
            ? 'stylesheet'
            : target instanceof HTMLImageElement
              ? 'image'
              : target instanceof HTMLMediaElement
                ? 'media'
                : undefined;
      if (resource)
        publish(
          `{"kind":"exception","payload":{"type":"resource-load","resource":"${resource}"}}`,
        );
    },
    { ...options, capture: true },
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
  return (
    fetchInstalled &&
    xhrOpenInstalled &&
    xhrSendInstalled &&
    restore.length === 8
  );
}
