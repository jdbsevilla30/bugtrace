import { z } from 'zod';

export const limits = {
  durationMs: 15 * 60_000,
  events: 2_000,
  eventBytes: 2 * 1024 ** 2,
  attachmentBytes: 2 * 1024 ** 2,
  reports: 25,
  reportBytes: 50 * 1024 ** 2,
  retentionMs: 30 * 24 * 60 * 60_000,
  pending: 128,
  batch: 32,
  flushMs: 250,
  eventsPerSecond: 256,
} as const;

const count = z.int().min(0).max(0x7fffffff);
const positive = count.min(1);
const timestamp = z.int().nonnegative();
const id = z.uuid();
const elapsed = count.max(limits.durationMs);

const consoleLevel = z.enum(['debug', 'log', 'info', 'warn', 'error']);
const consolePayload = z.strictObject({
  level: consoleLevel,
  argumentCount: count.max(255),
});
const exceptionPayload = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.enum(['uncaught', 'unhandled-rejection']),
    category: z
      .enum(['error', 'type', 'reference', 'syntax', 'range', 'other'])
      .optional(),
    line: count.optional(),
    column: count.optional(),
  }),
  z.strictObject({
    type: z.literal('resource-load'),
    resource: z.enum(['script', 'stylesheet', 'image', 'media']),
  }),
]);
const interactionPayload = z.strictObject({
  action: z.enum(['click', 'submit']),
  element: z.enum(['button', 'link', 'input', 'form', 'other']),
});
const navigationPayload = z.strictObject({
  type: z.enum(['full-document', 'same-document']),
  route: positive,
});
const requestMethod = z.enum([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'other',
]);
const requestPayload = z
  .strictObject({
    method: requestMethod,
    resource: z.enum([
      'main_frame',
      'stylesheet',
      'script',
      'image',
      'font',
      'xmlhttprequest',
      'fetch',
      'media',
      'other',
    ]),
    outcome: z.enum(['http', 'failed', 'redirected', 'incomplete']),
    status: z.int().min(100).max(599).nullable(),
    durationMs: count.nullable(),
    failure: z.enum(['aborted', 'timeout', 'connection', 'other']).optional(),
  })
  .refine(
    ({ outcome, status, failure }) =>
      (outcome !== 'http' || status !== null) &&
      (outcome !== 'failed' || status === null) &&
      (failure === undefined || outcome === 'failed'),
  );
const pageRequestPayload = z.discriminatedUnion('outcome', [
  z.strictObject({
    method: requestMethod,
    resource: z.enum(['fetch', 'xmlhttprequest']),
    durationMs: count,
    outcome: z.literal('http'),
    status: z.int().min(400).max(599),
  }),
  z.strictObject({
    method: requestMethod,
    resource: z.enum(['fetch', 'xmlhttprequest']),
    durationMs: count,
    outcome: z.literal('failed'),
    status: z.null(),
  }),
]);
const screenshotPayload = z.strictObject({
  attachmentId: id,
  width: positive,
  height: positive,
  bytes: positive.max(limits.attachmentBytes),
});
export const pngPrefix = 'data:image/png;base64,';
export const pngDataUrl = z
  .string()
  .max(pngPrefix.length + 4 * Math.ceil(limits.attachmentBytes / 3))
  .refine((value) => {
    if (!value.startsWith(pngPrefix)) return false;
    const base64 = value.slice(pngPrefix.length);
    return (
      base64.length % 4 === 0 &&
      /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(base64)
    );
  });
export const coverageReason = z.enum([
  'reinjecting',
  'worker-restart',
  'adapter-unavailable',
  'overflow',
  'rate-limit',
  'recording-limit',
  'storage-failure',
]);
const coveragePayload = z.strictObject({
  reason: coverageReason,
  dropped: count.nullable(),
});
export const endReason = z.enum([
  'stopped',
  'tab-closed',
  'tab-replaced',
  'origin-changed',
  'access-lost',
  'expired',
  'recording-limit',
  'interrupted',
  'storage-failure',
  'adapter-unavailable',
]);
export type EndReason = z.infer<typeof endReason>;
export type CoverageReason = z.infer<typeof coverageReason>;

const fields = {
  schemaVersion: z.literal(1),
  sessionId: id,
  seq: positive.max(limits.events),
  elapsedMs: elapsed,
  page: positive.optional(),
};
export const eventSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...fields,
    kind: z.literal('console'),
    source: z.literal('page'),
    payload: consolePayload,
  }),
  z.strictObject({
    ...fields,
    kind: z.literal('exception'),
    source: z.literal('page'),
    payload: exceptionPayload,
  }),
  z.strictObject({
    ...fields,
    kind: z.literal('interaction'),
    source: z.literal('page'),
    payload: interactionPayload,
  }),
  z.strictObject({
    ...fields,
    kind: z.literal('navigation'),
    source: z.enum(['browser', 'page']),
    payload: navigationPayload,
  }),
  z.strictObject({
    ...fields,
    kind: z.literal('request'),
    source: z.enum(['browser', 'page']),
    payload: requestPayload,
  }),
  z.strictObject({
    ...fields,
    kind: z.literal('screenshot'),
    source: z.literal('browser'),
    payload: screenshotPayload,
  }),
  z.strictObject({
    ...fields,
    kind: z.literal('coverage'),
    source: z.literal('session'),
    payload: coveragePayload,
  }),
]);
export type Evidence = z.infer<typeof eventSchema>;

export const bridgeEntry = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('console'), payload: consolePayload }),
  z.strictObject({ kind: z.literal('exception'), payload: exceptionPayload }),
  z.strictObject({ kind: z.literal('request'), payload: pageRequestPayload }),
  z.strictObject({
    kind: z.literal('interaction'),
    payload: interactionPayload,
  }),
  z.strictObject({ kind: z.literal('navigation') }),
]);
export type BridgeEntry = z.infer<typeof bridgeEntry>;

export const bridgeBatch = z
  .strictObject({
    type: z.literal('evidence'),
    bridgeVersion: z.literal(1),
    sessionId: id,
    batchSeq: positive,
    entries: z.array(bridgeEntry).max(limits.batch),
    dropped: count,
  })
  .refine(({ entries, dropped }) => entries.length > 0 || dropped > 0);
export type BridgeBatch = z.infer<typeof bridgeBatch>;

export const environmentSchema = z.strictObject({
  browser: z.enum(['chrome', 'chromium']).nullable(),
  os: z
    .enum(['windows', 'mac', 'linux', 'chromeos', 'android', 'other'])
    .nullable(),
  viewportWidth: positive.nullable(),
  viewportHeight: positive.nullable(),
  devicePixelRatio: z.number().positive().max(100).nullable(),
});
export type Environment = z.infer<typeof environmentSchema>;

const coverageFields = Object.fromEntries(
  coverageReason.options.map((reason) => [reason, count.nullable().optional()]),
);
const coverageSchema = z.strictObject(coverageFields);
export type Coverage = Partial<Record<CoverageReason, number | null>>;

export const reportSummarySchema = z.strictObject({
  formatVersion: z.literal(1),
  sessionId: id,
  startedAt: timestamp,
  endedAt: timestamp,
  endReason,
  environment: environmentSchema,
  coverage: coverageSchema,
});
export const reportSchema = reportSummarySchema.extend({
  events: z.array(eventSchema).max(limits.events),
  image: screenshotPayload
    .extend({ png: pngDataUrl.optional() })
    .refine(
      ({ png, bytes }) =>
        !png ||
        ((png.length - pngPrefix.length) / 4) * 3 -
          (png.endsWith('==') ? 2 : png.endsWith('=') ? 1 : 0) ===
          bytes,
    )
    .optional(),
});
export type Report = z.infer<typeof reportSchema>;

export const screenshotCommand = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('open'), windowId: z.int().nonnegative() }),
  z.strictObject({ type: z.literal('capture') }),
  z.strictObject({ type: z.literal('discard') }),
  z.strictObject({ type: z.literal('confirm'), candidateId: id }),
]);
export type ScreenshotCommand = z.infer<typeof screenshotCommand>;
export type ScreenshotUpdate =
  | { type: 'ready'; attached: boolean }
  | { type: 'preview'; candidateId: string; png: string; expires: number }
  | { type: 'attached' | 'cleared' }
  | { type: 'error'; message: string };

export const commandSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('status') }),
  z.strictObject({ type: z.literal('start') }),
  z.strictObject({ type: z.literal('stop'), sessionId: id }),
  z.strictObject({ type: z.literal('history') }),
  z.strictObject({ type: z.literal('report'), sessionId: id }),
  z.strictObject({ type: z.literal('delete'), sessionId: id }),
  z.strictObject({ type: z.literal('delete-all') }),
]);
export type Command = z.infer<typeof commandSchema>;

export function projectConsole(
  level: z.infer<typeof consoleLevel>,
  argumentCount: number,
): BridgeEntry {
  return {
    kind: 'console',
    payload: {
      level,
      argumentCount: Math.min(255, Math.max(0, Math.trunc(argumentCount) || 0)),
    },
  };
}

export function addCoverage(
  coverage: Coverage,
  reason: CoverageReason,
  dropped: number | null,
): Coverage {
  const previous = coverage[reason];
  return {
    ...coverage,
    [reason]:
      dropped === null || previous === null
        ? null
        : Math.min(0x7fffffff, (previous ?? 0) + dropped),
  };
}

export function encodedBytes(value: unknown) {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

// Check collection and object sizes before Zod walks any untrusted input.
function boundedObject(
  value: unknown,
  max: number,
): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  let keys = 0;
  for (const key in value) {
    if (key.length > 32 || ++keys > max) return false;
  }
  return true;
}
export function parseBatch(message: unknown) {
  if (
    !boundedObject(message, 6) ||
    message.type !== 'evidence' ||
    typeof message.sessionId !== 'string' ||
    message.sessionId.length !== 36 ||
    !Array.isArray(message.entries) ||
    message.entries.length > limits.batch ||
    !message.entries.every(
      (entry: unknown) =>
        boundedObject(entry, 2) &&
        typeof entry.kind === 'string' &&
        entry.kind.length <= 16 &&
        (!('payload' in entry) ||
          (boundedObject(entry.payload, entry.kind === 'request' ? 5 : 4) &&
            Object.entries(entry.payload).every(
              ([key, value]) =>
                (entry.kind === 'request' &&
                  key === 'status' &&
                  value === null) ||
                typeof value === 'number' ||
                (typeof value === 'string' && value.length <= 24),
            ))),
    )
  )
    return undefined;
  const result = bridgeBatch.safeParse(message);
  return result.success ? result.data : undefined;
}
