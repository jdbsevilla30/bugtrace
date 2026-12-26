import http from 'node:http';
import { setTimeout } from 'node:timers';

const fixture = `<!doctype html>
<html lang="en" data-bugtrace="bugtrace-phase-0">
<meta charset="utf-8">
<title>BugTrace Phase 0 fixture</title>
<style>
body { margin: 24px; font: 16px system-ui; color: #18212a; }
nav { display: flex; flex-wrap: wrap; gap: 8px; max-width: 720px; }
button, a { font: inherit; }
#marker { width: 96px; height: 96px; background: #21a566; border: 8px solid #143962; margin-top: 16px; }
</style>
<h1>BugTrace fixture</h1>
<nav>
  <button id="network">Run network cases</button>
  <button id="debug">Console debug</button>
  <button id="log">Console log</button>
  <button id="info">Console info</button>
  <button id="warn">Console warn</button>
  <button id="error">Console error</button>
  <button id="burst">Run console burst</button>
  <button id="exception">Throw error</button>
  <button id="rejection">Reject promise</button>
  <button id="spa">Same-document navigation</button>
  <button id="sensitive">Add password field</button>
  <button id="frame">Add iframe</button>
  <button id="reload">Reload</button>
  <a id="cross-origin" href="http://127.0.0.1:43118/bugtrace-fixture">Cross-origin navigation</a>
  <form id="form"><button>Submit</button></form>
</nav>
<output id="result"></output>
<div id="marker"></div>
<script src="/fixture.js"></script>`;

const fixtureScript = `
const bind = (id, action) => document.getElementById(id).addEventListener('click', action);
bind('network', async () => {
  await Promise.allSettled([
    '/ok', '/unavailable', '/redirect', '/disconnect', '/delay', '/cache',
    'http://127.0.0.1:43118/ok',
  ].map((url) => fetch(url)));
  document.getElementById('result').textContent = 'Network cases complete';
});
for (const level of ['debug', 'log', 'info', 'warn', 'error']) {
  bind(level, () => console[level]('synthetic-console-secret'));
}
bind('burst', () => {
  for (let index = 0; index < 10_000; index++) console.log('synthetic-burst', index);
});
bind('exception', () => { throw new Error('synthetic-error-secret'); });
bind('rejection', () => { void Promise.reject(new Error('synthetic-rejection-secret')); });
bind('spa', () => history.pushState({}, '', '#changed'));
bind('sensitive', () => {
  const input = document.createElement('input');
  input.type = 'password';
  input.value = 'synthetic-password-secret';
  input.setAttribute('aria-label', 'Synthetic password');
  document.body.append(input);
  const disguised = document.createElement('input');
  disguised.type = 'text';
  disguised.value = 'synthetic-token-in-text-field';
  disguised.setAttribute('aria-label', 'Synthetic text field');
  document.body.append(disguised);
});
bind('frame', () => {
  const frame = document.createElement('iframe');
  frame.src = '/frame';
  frame.title = 'Synthetic frame';
  document.body.append(frame);
});
bind('reload', () => location.reload());
document.getElementById('form').addEventListener('submit', (event) => event.preventDefault());
`;

const routes = new Map([
  ['/bugtrace-fixture', [200, 'text/html', fixture]],
  ['/fixture.js', [200, 'text/javascript', fixtureScript]],
  ['/frame', [200, 'text/html', '<script>fetch("/unavailable")</script>']],
  ['/ok', [200, 'text/plain', 'ok']],
  ['/unavailable', [503, 'text/plain', 'unavailable']],
  ['/redirect', [302, 'text/plain', 'redirect']],
  ['/delay', [200, 'text/plain', 'delayed']],
  ['/cache', [200, 'text/plain', 'cacheable']],
]);

for (const port of [43117, 43118]) {
  http
    .createServer((request, response) => {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (url.pathname === '/disconnect') {
        request.socket.destroy();
        return;
      }
      const [status, type, body] = routes.get(url.pathname) ?? [
        404,
        'text/plain',
        'Not found',
      ];
      response.setHeader('Content-Type', type);
      response.setHeader(
        'Cache-Control',
        url.pathname === '/cache' ? 'max-age=600' : 'no-store',
      );
      if (url.pathname === '/redirect') response.setHeader('Location', '/ok');
      if (port === 43118)
        response.setHeader(
          'Access-Control-Allow-Origin',
          'http://127.0.0.1:43117',
        );
      response.statusCode = status;
      if (url.pathname === '/delay') {
        setTimeout(() => response.end(body), 100);
      } else {
        response.end(body);
      }
    })
    .listen(port, '127.0.0.1');
}
