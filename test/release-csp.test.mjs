/* The release build precompiles page logic (no runtime eval) and emits a CSP
 * derived from what the pages actually load, staged as Report-Only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { publishPage, precompileLogic, inlineScriptHashes } from '../deploy/frontend/page-publish.mjs';

const repo = new URL('..', import.meta.url).pathname;
const PAGES = ['Homepage', 'Booking', 'Dashboard', 'Account', 'Admin', 'Policies'];
const methods = C => Object.getOwnPropertyNames(C.prototype).sort();

function build(extra = []) {
  const out = join(mkdtempSync(join(tmpdir(), 'dlt-csp-')), 'release');
  execFileSync(process.execPath, [join(repo, 'deploy/frontend/prepare.mjs'), '--api-origin', 'http://127.0.0.1:3100',
    '--domain', 'dltservices.tech', '--out', out, ...extra], { stdio: 'pipe' });
  return out;
}

for (const name of PAGES) test(`${name}: precompiled logic is the same component, with no source left in the page`, () => {
  const src = readFileSync(join(repo, `DLT ${name}.dc.html`), 'utf8');
  const published = publishPage(src, name);
  const { html, file } = precompileLogic(published, name);
  assert.match(html, /<script[^>]*data-dc-script[^>]*data-dc-precompiled><\/script>/);
  assert.ok(html.includes(`<script src="./${file.path}"></script>`));
  const sandbox = {};
  new Function('window', file.contents)(sandbox);
  const Built = sandbox.__dcPrecompiledLogic(class {}, class {}, {});
  const original = published.match(/<script[^>]*data-dc-script[^>]*>([\s\S]*?)<\/script>/)[1];
  const Original = new Function('DCLogic', 'DLT', 'window', 'location', original + '\n;return Component;')(class {}, {}, {}, {});
  assert.deepEqual(methods(Built), methods(Original));
});

test('the runtime uses the precompiled factory instead of compiling text', () => {
  const s = readFileSync(join(repo, 'support.js'), 'utf8');
  assert.match(s, /hasAttribute\("data-dc-precompiled"\) \? PRECOMPILED_LOGIC/);
  assert.match(s, /if \(src === PRECOMPILED_LOGIC\)[\s\S]{0,200}window\.__dcPrecompiledLogic/);
});

test('release CSP: Report-Only by default, no eval, no wildcard scripts, every inline script hashed', () => {
  const out = build();
  try {
    const conf = readFileSync(join(out, 'nginx-dlt.conf'), 'utf8');
    const m = conf.match(/add_header Content-Security-Policy-Report-Only "([^"]+)" always;/);
    assert.ok(m, 'Report-Only header present');
    assert.doesNotMatch(conf, /add_header Content-Security-Policy "/, 'not enforced by default');
    const csp = m[1];
    assert.doesNotMatch(csp, /unsafe-eval/);
    const scriptSrc = csp.split(';').map(s => s.trim()).find(s => s.startsWith('script-src '));
    assert.doesNotMatch(scriptSrc, /\*|unsafe-inline|https:(\s|$)/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    for (const f of readdirSync(join(out, 'public')).filter(f => f.endsWith('.dc.html'))) {
      const html = readFileSync(join(out, 'public', f), 'utf8');
      for (const h of inlineScriptHashes(html)) assert.ok(scriptSrc.includes(h), `${f}: ${h} allowed`);
      assert.doesNotMatch(html, /<script[^>]*data-dc-script[^>]*>[^<]+<\/script>/, `${f}: no logic source left inline`);
    }
    const pp = conf.match(/add_header Permissions-Policy '([^']+)' always;/)[1];
    assert.match(pp, /camera=\(self\)/);
    assert.match(pp, /microphone=\(\)/);
    assert.match(pp, /geolocation=\(\)/);
    // Existing protections are kept.
    for (const h of ['X-Content-Type-Options nosniff', 'X-Frame-Options DENY', 'Strict-Transport-Security'])
      assert.ok(conf.includes(h), h);
  } finally { rmSync(join(out, '..'), { recursive: true, force: true }); }
});

test('release CSP: --csp enforce switches to an enforced policy', () => {
  const out = build(['--csp', 'enforce']);
  try {
    const conf = readFileSync(join(out, 'nginx-dlt.conf'), 'utf8');
    assert.match(conf, /add_header Content-Security-Policy "/);
    assert.doesNotMatch(conf, /Content-Security-Policy-Report-Only/);
  } finally { rmSync(join(out, '..'), { recursive: true, force: true }); }
});
