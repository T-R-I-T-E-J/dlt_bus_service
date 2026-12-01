/* Admin CSV exports include text typed by students and by anonymous poll
 * voters. A cell a spreadsheet would treat as a formula must be neutralised. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { safeCsvCell } from '../src/domain/refund-presentation.ts';

test('formula-looking cells are neutralised, including leading whitespace, tab and CR', () => {
  for (const v of ['=HYPERLINK("http://x")', '+1+1', '-2+3', '@SUM(A1)', '  =1+1', '\t=1+1', '\tcmd', '\r=1', '\n=1'])
    assert.match(safeCsvCell(v).replace(/^"/, ''), /^'/, JSON.stringify(v));
});

test('ordinary values are left alone and CSV quoting still works', () => {
  assert.equal(safeCsvCell('Asha Rao'), 'Asha Rao');
  assert.equal(safeCsvCell('Rao, Asha'), '"Rao, Asha"');
  assert.equal(safeCsvCell('say "hi"'), '"say ""hi"""');
  assert.equal(safeCsvCell(320), '320');
  assert.equal(safeCsvCell(null), '');
});

test('the poll export uses the same neutraliser as the admin reports', () => {
  const src = readFileSync(new URL('../src/domain/polls.ts', import.meta.url), 'utf8');
  assert.match(src, /safeCsvCell/);
  assert.doesNotMatch(src, /const csvCell = /);
});
