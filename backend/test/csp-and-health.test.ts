import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { createApp } from '../src/app.ts';
import { close } from '../src/db/index.ts';
import { summariseCspReport } from '../src/http/csp-report.routes.ts';

let server: Server, base: string;
before(() => {
  server = createApp().app.listen(0);
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  await close();
});

const report = {
  'csp-report': {
    'document-uri': 'https://dltservices.tech/booking?code=SECRET123&email=a@b.c#frag',
    'violated-directive': 'script-src-elem',
    'effective-directive': 'script-src-elem',
    'blocked-uri': 'https://evil.example/path/x.js?token=abc',
  },
};

test('a CSP report is accepted and logged without query strings, tokens or bodies', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const r = await fetch(base + '/api/csp-report', {
    method: 'POST', headers: { 'content-type': 'application/csp-report', 'x-forwarded-for': '198.51.100.91' },
    body: JSON.stringify(report),
  });
  assert.equal(r.status, 204);
  assert.equal(warn.mock.callCount(), 1);
  const line = String(warn.mock.calls[0].arguments[0]);
  assert.equal(line, '[csp] directive=script-src-elem blocked=https://evil.example page=/booking');
  assert.doesNotMatch(line, /SECRET|token|email|frag/);
});

test('the Reporting API shape is understood too', () => {
  assert.deepEqual(summariseCspReport([{ type: 'csp-violation', body: {
    documentURL: 'https://dltservices.tech/?x=1', effectiveDirective: 'script-src', blockedURL: 'eval' } }]),
  { directive: 'script-src', blocked: 'eval', page: '/' });
});

test('an oversized CSP report is refused before anything is logged', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const r = await fetch(base + '/api/csp-report', {
    method: 'POST', headers: { 'content-type': 'application/csp-report', 'x-forwarded-for': '198.51.100.92' },
    body: JSON.stringify({ 'csp-report': { 'document-uri': 'https://x/' + 'a'.repeat(40_000) } }),
  });
  assert.equal(r.status, 413);
  assert.equal(warn.mock.callCount(), 0);
});

test('health detail is for the operator: proxied (public) requests get only ok', async () => {
  const pub = await (await fetch(base + '/api/ready', { headers: { 'x-forwarded-for': '198.51.100.93' } })).json();
  assert.deepEqual(pub, { ok: true });
  const pubHealth = await (await fetch(base + '/api/health', { headers: { 'x-forwarded-for': '198.51.100.93' } })).json();
  assert.deepEqual(pubHealth, { ok: true });
  const direct: any = await (await fetch(base + '/api/ready')).json();
  assert.equal(direct.ok, true);
  assert.ok(direct.db && typeof direct.db.migrations === 'number', 'the deploy scripts still see migration state directly');
});
