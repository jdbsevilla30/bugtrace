import { z } from 'zod';

export const fixtureOrigin = 'http://127.0.0.1:43117';
export const fixturePath = '/bugtrace-fixture';
export const marker = 'bugtrace-phase-0';

export const pageEvidence = z.enum([
  'console',
  'exception',
  'rejection',
  'click',
  'submit',
  'spa',
]);
export const probeCommand = z.enum([
  'status',
  'try-without-grant',
  'capture',
  'review',
  'discard',
  'stop',
]);

export function isFixture(url: string | undefined) {
  if (!url) return false;
  const parsed = URL.parse(url);
  return parsed?.origin === fixtureOrigin && parsed.pathname === fixturePath;
}

export function isFixtureRequest(
  request: {
    tabId: number;
    frameId: number;
    documentId?: string;
    initiator?: string;
    url: string;
  },
  binding: { tabId: number; documentId: string },
) {
  return (
    request.tabId === binding.tabId &&
    request.frameId === 0 &&
    request.documentId === binding.documentId &&
    request.initiator === fixtureOrigin &&
    URL.parse(request.url)?.origin === fixtureOrigin
  );
}
