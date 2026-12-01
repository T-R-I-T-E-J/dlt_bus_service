/* What a scraper, link preview or non-JS crawler reads from a published page.
 *
 * Reported problem: scraping dltservices.tech returned the raw Design Component
 * template ({{ primaryCta }}, <sc-if>, {{ p }}) and internal developer comments,
 * because the template lived in the page body and only JavaScript filled it in.
 * The release build now moves the template into a non-rendering script, copies
 * its <helmet> tags into <head>, strips comments, and adds a readable fallback. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { publishPage, stripJsComments, stripHtmlComments, decodeTemplate } from '../deploy/frontend/page-publish.mjs';

const PAGES = ['Homepage', 'Booking', 'Dashboard', 'Account', 'Admin', 'Policies'];
const read = name => readFileSync(new URL(`../DLT ${name}.dc.html`, import.meta.url), 'utf8');

/* Text an HTML-to-text scraper extracts: everything outside script/style. */
const scrapedText = html => html
  .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ')
  .replace(/<!--[\s\S]*?-->/g, ' ')
  .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const outsideScripts = html => html.replace(/<script\b[\s\S]*?<\/script\s*>/gi, '');
const logicOf = html => html.match(/<script[^>]*data-dc-script[^>]*>([\s\S]*?)<\/script>/)[1];
const templateOf = html => decodeTemplate(html.match(/<script[^>]*data-dc-template[^>]*>([\s\S]*?)<\/script>/)[1]);
const methodsOf = src => {
  const C = new Function('DCLogic', 'DLT', 'window', 'location', src + '\n;return Component;')(class {}, {}, {}, {});
  return Object.getOwnPropertyNames(C.prototype).sort();
};

for (const name of PAGES) {
  test(`${name}: a scraper sees no template placeholders or internal comments`, () => {
    const out = publishPage(read(name), name);
    const text = scrapedText(out);
    assert.doesNotMatch(text, /\{\{|\}\}/, 'template placeholder leaked');
    assert.doesNotMatch(outsideScripts(out), /<sc-[a-z]|<x-dc>[^<]|<!--/i, 'template markup or HTML comment leaked');
    assert.match(text, /DLT/);
  });

  test(`${name}: the runtime gets the same template, helmet tags still load, logic unchanged`, () => {
    const src = read(name);
    const out = publishPage(src, name);
    const original = src.slice(src.indexOf('<x-dc>') + 6, src.lastIndexOf('</x-dc>'));
    assert.equal(templateOf(out), stripHtmlComments(original));
    assert.match(out, /<x-dc><\/x-dc>/);
    const head = out.slice(0, out.indexOf('</head>'));
    for (const [, inner] of original.matchAll(/<helmet\b[^>]*>([\s\S]*?)<\/helmet\s*>/gi))
      for (const [tag] of inner.matchAll(/<(?:script|link)\b[^>]*>/gi))
        assert.ok(head.includes(tag), `${tag} must load from <head>`);
    assert.deepEqual(methodsOf(logicOf(out)), methodsOf(logicOf(src)));
    assert.doesNotMatch(logicOf(out), /\/\*|^\s*\/\//m, 'logic comments shipped');
  });
}

test('Policies: the readable version carries the real policy text', () => {
  const text = scrapedText(publishPage(read('Policies'), 'Policies'));
  assert.match(text, /Up to five passengers may travel on one booking/);
  assert.match(text, /Terms of service/);
});

test('Homepage: the readable version carries the FAQ answers', () => {
  const text = scrapedText(publishPage(read('Homepage'), 'Homepage'));
  assert.match(text, /What is the DLT Services current fare\?/);
  assert.match(text, /Book tickets/);
});

test('comment stripping never touches strings, regexes, URLs or template literals', () => {
  const src = [
    '// a note',
    'const url = "https://dlt.example/a//b"; // trailing',
    "const s = 'not /* a comment */ here';",
    '/* block',
    '   note */',
    'const re = /\\/\\/[^/]*\\//g, half = 4 / 2 / 1;',
    'const t = `x ${ y ? `// inner ${z}` : "/*" } //kept`;',
    'if (a) { b(); } /* tail */ c();',
  ].join('\n');
  const out = stripJsComments(src);
  assert.doesNotMatch(out, /a note|trailing|block|tail/);
  assert.match(out, /"https:\/\/dlt\.example\/a\/\/b"/);
  assert.match(out, /'not \/\* a comment \*\/ here'/);
  assert.match(out, /\/\\\/\\\/\[\^\/\]\*\\\/\/g, half = 4 \/ 2 \/ 1;/);
  assert.match(out, /`x \$\{ y \? `\/\/ inner \$\{z\}` : "\/\*" \} \/\/kept`/);
  assert.doesNotThrow(() => new Function('a', 'b', 'c', 'y', 'z', out));
});
