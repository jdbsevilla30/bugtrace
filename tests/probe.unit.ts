import { expect, test } from 'vitest';
import {
  fixtureOrigin,
  isFixture,
  isFixtureRequest,
  pageEvidence,
} from '../lib/probe';

test('limits probe startup to the local fixture page', () => {
  expect(isFixture(fixtureOrigin + '/bugtrace-fixture#route')).toBe(true);
  expect(isFixture('http://127.0.0.1:43118/bugtrace-fixture')).toBe(false);
  expect(isFixture(fixtureOrigin + '/elsewhere')).toBe(false);
  expect(isFixture('invalid')).toBe(false);
});

test('requires the bound top document and matching origins for network evidence', () => {
  const binding = { tabId: 1, documentId: 'current' };
  const request = {
    ...binding,
    frameId: 0,
    initiator: fixtureOrigin,
    url: fixtureOrigin + '/ok',
  };
  expect(isFixtureRequest(request, binding)).toBe(true);
  for (const change of [
    { tabId: 2 },
    { documentId: 'old' },
    { frameId: 1 },
    { initiator: 'http://127.0.0.1:43118' },
    { url: 'http://127.0.0.1:43118/ok' },
  ]) {
    expect(isFixtureRequest({ ...request, ...change }, binding)).toBe(false);
  }
});

test('accepts only fixed page evidence categories', () => {
  expect(pageEvidence.safeParse('console').success).toBe(true);
  expect(pageEvidence.safeParse('synthetic-console-secret').success).toBe(
    false,
  );
});
