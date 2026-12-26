import { describe, expect, it } from 'vitest';
import { reportSchema, type Report } from '../lib/core/contracts';
import {
  escapeHtml,
  serializeHtml,
  serializeJson,
} from '../lib/core/report-export';

const id = '5bdd508d-bf79-462f-aabf-c3312cb4b9bf';
const report: Report = {
  formatVersion: 1,
  sessionId: id,
  startedAt: 0,
  endedAt: 10,
  endReason: 'stopped',
  environment: {
    browser: 'chrome',
    os: null,
    viewportWidth: 1280,
    viewportHeight: null,
    devicePixelRatio: 1,
  },
  coverage: { reinjecting: null, overflow: 0 },
  events: [
    {
      schemaVersion: 1,
      sessionId: id,
      seq: 1,
      elapsedMs: 0,
      kind: 'request',
      source: 'browser',
      payload: {
        method: 'GET',
        resource: 'xmlhttprequest',
        outcome: 'http',
        status: 503,
        durationMs: 0,
      },
    },
    {
      schemaVersion: 1,
      sessionId: id,
      seq: 2,
      elapsedMs: 10,
      kind: 'request',
      source: 'browser',
      payload: {
        method: 'POST',
        resource: 'other',
        outcome: 'failed',
        status: null,
        durationMs: null,
        failure: 'connection',
      },
    },
  ],
};

describe('offline report exports', () => {
  it('round-trips the unchanged version 1 envelope and renders numeric and unavailable fields', () => {
    expect(reportSchema.parse(JSON.parse(serializeJson(report)))).toEqual(
      report,
    );
    const html = serializeHtml(report);
    expect(html).toBe(serializeHtml(report));
    for (const expected of [
      '<dt>HTTP status</dt><dd>503</dd>',
      '<dt>Duration</dt><dd>0 ms</dd>',
      '<dt>HTTP status</dt><dd>Unavailable</dd>',
      '<dt>Duration</dt><dd>Unavailable</dd>',
      '<dt>Failure</dt><dd>connection</dd>',
      '<dt>OS</dt><dd>Unavailable</dd>',
      '<dt>overflow</dt><dd>0 known dropped</dd>',
      '<dt>reinjecting</dt><dd>Drop count unknown</dd>',
    ])
      expect(html).toContain(expected);
    expect(html.indexOf('Content-Security-Policy')).toBeLessThan(
      html.indexOf('<body>'),
    );
  });

  it('rejects unapproved fields and invalid enum values before serialization', () => {
    const injected = {
      ...report,
      events: [
        {
          ...report.events[0],
          payload: {
            method: 'GET',
            resource: 'other',
            outcome: 'http',
            status: 200,
            durationMs: 10,
            raw: '<script src="https://example.invalid/probe"></script>',
          },
        },
      ],
    };
    for (const serialize of [serializeJson, serializeHtml]) {
      expect(() => serialize(injected)).toThrow();
      expect(() =>
        serialize({ ...report, endReason: '<img onerror="probe()">' }),
      ).toThrow();
      expect(() =>
        serialize({
          ...report,
          coverage: { raw: 'synthetic-coverage-secret' },
        }),
      ).toThrow();
    }
  });

  it('encodes name-like text and markup delimiters without creating markup', () => {
    expect(
      escapeHtml(`<img src="https://example.invalid/x" onerror='probe()'>&`),
    ).toBe(
      '&lt;img src=&quot;https://example.invalid/x&quot; onerror=&#39;probe()&#39;&gt;&amp;',
    );
    expect(serializeHtml({ ...report, events: [] })).toContain(
      'No events were saved.',
    );
  });
});
