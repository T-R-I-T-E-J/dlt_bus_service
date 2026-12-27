/* Course and year of study: dropdowns, required, asked once. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
globalThis.window = globalThis.window || {};
const { DLT: { courses } } = await import('../dlt-client.js');
const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

function page(file, api) {
  const source = read(file).match(/<script[^>]*data-dc-script[^>]*>([\s\S]*?)<\/script>/)[1];
  class Logic { setState(p, done) { Object.assign(this.state, typeof p === 'function' ? p(this.state) : p); done?.(); } }
  return new (new Function('DCLogic', 'DLT', 'window', 'location', source + '\nreturn Component;')(Logic, api, { DLT: api }, { search: '', href: '' }))();
}
const inert = o => {
  const deep = new Proxy(() => '', { get: (_, k) => (k === 'then' ? undefined : deep), apply: () => '' });
  return new Proxy(o, { get: (t, k) => (k in t ? t[k] : deep) });
};

test('the dropdown list and the server list are the same', () => {
  const server = [...read('backend/src/domain/courses.ts').matchAll(/^  \['(.+)', (\d)\],$/gm)].map(m => [m[1], Number(m[2])]);
  assert.equal(server.length, 26);
  assert.deepEqual(courses.list, server);
});

test('years follow the length of the course', () => {
  assert.deepEqual(courses.years('MBA (General)').map(y => y.label), ['1st year', '2nd year']);
  assert.equal(courses.years('B.Arch').length, 5);
  assert.deepEqual(courses.years(''), []);
  assert.equal(courses.keepYear('MBA (General)', '4'), '');
  assert.equal(courses.keepYear('B.Arch', '4'), '4');
});

test('account: sign-up sends the chosen course and year; a shorter course clears the year', async () => {
  let sent;
  const p = page('DLT Account.dc.html', inert({ courses, auth: inert({ current: () => null, signUp: async b => { sent = b; } }) }));
  Object.assign(p.state, { ready: true, mode: 'signup' });
  p.renderVals().onCourse({ target: { value: 'B.Arch' } });
  p.renderVals().onStudyYear({ target: { value: '5' } });
  await p.submit();
  assert.deepEqual([sent.course, sent.studyYear], ['B.Arch', 5]);
  p.renderVals().onCourse({ target: { value: 'BCA' } });
  assert.equal(p.state.studyYear, '');
});

test('booking: an account without a course must add it before paying, and keeps its other details', async () => {
  const ec = { name: 'Amma', phone: '9840012233', relation: 'Mother' };
  let me = { role: 'STUDENT', name: 'Asha Rao', email: 'a@x.in', phone: '9876543210', emailVerified: true, course: null, studyYear: null, consentAt: null, emergencyContact: ec };
  let sent;
  const p = page('DLT Booking.dc.html', inert({ courses, fare: { split: () => null },
    auth: inert({ current: () => me, updateProfile: async b => { sent = b; me = { ...me, course: b.course, studyYear: b.studyYear, consentAt: b.consent && b.adult ? 'now' : null }; } }) }));
  Object.assign(p.state, { ready: true, step: 'review' });
  let v = p.renderVals();
  assert.equal(v.needsCourse, true); assert.equal(v.primaryDisabled, true); assert.equal(v.primaryLabel, 'Finish your account to pay');
  await v.saveCourse();
  assert.equal(sent, undefined); assert.equal(p.state.courseError, 'Choose your course');
  v.onCourse({ target: { value: 'BCA' } }); p.renderVals().onStudyYear({ target: { value: '3' } });
  await p.saveCourse();
  assert.equal(sent, undefined, 'nothing is sent while consent is owed'); assert.match(p.state.courseError, /privacy notice/);
  v = p.renderVals(); v.onConsent({ target: { checked: true } }); v.onAdult({ target: { checked: true } });
  await p.saveCourse();
  assert.deepEqual(sent, { name: 'Asha Rao', phone: '9876543210', emergencyContact: ec, course: 'BCA', studyYear: 3, consent: true, adult: true });
  v = p.renderVals();
  assert.equal(v.needsCourse, false); assert.match(v.primaryLabel, /^Pay/);
});

test('consent boxes start unticked wherever an account is created or completed', () => {
  for (const f of ['DLT Account.dc.html', 'DLT Booking.dc.html']) {
    assert.match(read(f), /consent: false, adult: false/);
    assert.equal(read(f).match(/name="consent" required checked="\{\{ consent \}\}"/g).length, 2, f);
  }
});

test('the policy page has every part of the notice, and a fixed date that matches the consent version', () => {
  const src = read('DLT Policies.dc.html');
  for (const id of ['privacy', 'sharing', 'rights', 'children', 'data']) assert.match(src, new RegExp(`\\['${id}', `));
  assert.match(src, /Data Protection Board of India/);
  const version = read('backend/src/domain/auth.ts').match(/PRIVACY_NOTICE_VERSION = '([\d-]+)'/)[1];
  const shown = src.match(/updated: '([^']+)'/)[1];
  assert.equal(new Date(shown + ' UTC').toISOString().slice(0, 10), version);
});
