import {
  coverageReason,
  type Coverage,
  type Evidence,
  type Report,
} from './contracts';

type Field = [label: string, value: string];
const unavailable = 'Unavailable';

export const eventKinds = {
  console: 'Console',
  exception: 'Exception',
  interaction: 'Interaction',
  navigation: 'Navigation',
  request: 'Request',
  screenshot: 'Screenshot',
  coverage: 'Coverage',
} satisfies Record<Evidence['kind'], string>;

export function words(value: string) {
  return value.replace(/[-_]/g, ' ');
}

export function timestamp(value: number) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? `${value} ms since Unix epoch`
    : date.toISOString().replace('T', ' ').replace('Z', ' UTC');
}

function valueOrUnavailable(
  value: number | string | null | undefined,
  unit = '',
) {
  return value == null ? unavailable : `${value}${unit}`;
}

export function reportFields(report: Report): Field[] {
  const { environment: env } = report;
  return [
    ['Report ID', report.sessionId],
    ['Format version', String(report.formatVersion)],
    ['Started', timestamp(report.startedAt)],
    ['Ended', timestamp(report.endedAt)],
    ['End reason', words(report.endReason)],
    ['Browser', env.browser ?? unavailable],
    ['OS', env.os ?? unavailable],
    ['Viewport width', valueOrUnavailable(env.viewportWidth, ' px')],
    ['Viewport height', valueOrUnavailable(env.viewportHeight, ' px')],
    ['Device pixel ratio', valueOrUnavailable(env.devicePixelRatio)],
  ];
}

export function coverageFields(coverage: Coverage): Field[] {
  return coverageReason.options.flatMap((reason) => {
    const dropped = coverage[reason];
    return dropped === undefined ? [] : [[words(reason), dropCount(dropped)]];
  });
}

function dropCount(value: number | null) {
  return value === null ? 'Drop count unknown' : `${value} known dropped`;
}

function eventDetails(event: Evidence): Field[] {
  switch (event.kind) {
    case 'console':
      return [
        ['Level', event.payload.level],
        ['Argument count', String(event.payload.argumentCount)],
      ];
    case 'exception':
      if (event.payload.type === 'resource-load')
        return [
          ['Type', 'Resource load failure'],
          ['Resource', event.payload.resource],
        ];
      return [
        ['Type', words(event.payload.type)],
        ['Category', event.payload.category ?? unavailable],
        ['Line', valueOrUnavailable(event.payload.line)],
        ['Column', valueOrUnavailable(event.payload.column)],
      ];
    case 'interaction':
      return [
        ['Action', event.payload.action],
        ['Element', event.payload.element],
      ];
    case 'navigation':
      return [
        ['Type', words(event.payload.type)],
        ['Route', String(event.payload.route)],
      ];
    case 'request':
      return [
        [
          'Method',
          event.payload.method === 'other' ? unavailable : event.payload.method,
        ],
        ['Resource', words(event.payload.resource)],
        [
          'Outcome',
          event.source === 'page' && event.payload.outcome === 'http'
            ? 'HTTP error'
            : event.payload.outcome,
        ],
        ['HTTP status', valueOrUnavailable(event.payload.status)],
        ['Duration', valueOrUnavailable(event.payload.durationMs, ' ms')],
        ...(event.payload.failure
          ? [['Failure', event.payload.failure] as Field]
          : []),
      ];
    case 'screenshot':
      return imageFields(event.payload);
    case 'coverage':
      return [
        ['Reason', words(event.payload.reason)],
        ['Dropped', dropCount(event.payload.dropped)],
      ];
  }
}

export function imageFields(image: NonNullable<Report['image']>): Field[] {
  return [
    ['Attachment ID', image.attachmentId],
    ['Width', `${image.width} px`],
    ['Height', `${image.height} px`],
    ['Bytes', String(image.bytes)],
  ];
}

export function eventRow(event: Evidence) {
  return {
    sequence: String(event.seq),
    offset: `+${event.elapsedMs} ms`,
    kind: eventKinds[event.kind],
    page: valueOrUnavailable(event.page),
    source: event.source,
    details: eventDetails(event),
  };
}

export const timelineColumns = [
  'Seq.',
  'Offset',
  'Kind',
  'Page',
  'Source',
  'Details',
];
export const noCoverageGaps = 'No capture gaps were recorded.';
export const captureScope =
  'Records console activity, webpage errors, failed fetch and XMLHttpRequest calls, interactions, and navigation from one top-level tab. Screenshots are limited to the BugTrace fixture.';
