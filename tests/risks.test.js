import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeRisks, noteScript, noteSensitive, noteRequest } from '../src/lib/risks.js';
import { summarize } from '../src/lib/summary.js';

const PAGE = 'https://www.shop.com/login';

// frames: { frameId: [frameUrl, sensitiveKinds, scriptHosts] }
function build(spec) {
  const frames = {};
  for (const [id, [url, kinds, hosts]] of Object.entries(spec)) {
    noteSensitive(frames, id, url, kinds);
    for (const h of hosts) noteScript(frames, id, h);
  }
  return frames;
}

test('password page with other companies’ scripts lists each company once', () => {
  const frames = build({
    0: [PAGE, ['password'], [
      'www.shop.com', 'www.googletagmanager.com', 'www.google-analytics.com', 'connect.facebook.net', 'static.hotjar.com',
    ]],
  });
  const [risk, ...rest] = computeRisks({ pageUrl: PAGE, frames });
  assert.equal(rest.length, 0);
  assert.equal(risk.id, 'scripts-on-password');
  // Google Tag Manager and Google Analytics are one company.
  assert.equal(risk.items.length, 3);
  assert.equal(risk.items.filter((i) => i.name === 'Google').length, 1);
  assert.match(risk.title, /^3 other companies’ scripts run on this login page$/);
  assert.match(risk.detail, /password field/);
  assert.ok(risk.items.every((i) => i.categoryLabel));
});

test('an unknown company shows its registrable domain', () => {
  const frames = build({ 0: [PAGE, ['password'], ['cdn.weird-widgets.io']] });
  const [risk] = computeRisks({ pageUrl: PAGE, frames });
  assert.equal(risk.items[0].name, 'weird-widgets.io');
  assert.equal(risk.items[0].category, 'unknown');
  assert.match(risk.title, /^1 other company’s script runs on this login page$/);
});

test('card field uses checkout wording', () => {
  const frames = build({ 0: ['https://shop.com/pay', ['card'], ['js.stripe.com']] });
  const [risk] = computeRisks({ pageUrl: 'https://shop.com/pay', frames });
  assert.equal(risk.id, 'scripts-on-card');
  assert.match(risk.title, /checkout page/);
  assert.match(risk.detail, /card number field/);
  assert.equal(risk.items[0].name, 'Stripe');
});

test('card field in a payment provider’s own frame: only the provider’s scripts, no risk', () => {
  const frames = build({
    0: [PAGE, [], ['www.shop.com', 'js.stripe.com']],
    7: ['https://js.stripe.com/v3/inner.html', ['card'], ['js.stripe.com', 'm.stripe.network']],
  });
  assert.deepEqual(computeRisks({ pageUrl: PAGE, frames }), []);
});

test('another company’s script inside the payment frame still counts', () => {
  const frames = build({ 7: ['https://js.stripe.com/v3/inner.html', ['card'], ['js.stripe.com', 'connect.facebook.net']] });
  const [risk] = computeRisks({ pageUrl: PAGE, frames });
  assert.deepEqual(risk.items.map((i) => i.name), ['Meta (Facebook, Instagram)']);
});

test('the site’s own other domains do not count', () => {
  const frames = build({ 0: ['https://www.zillow.com/login', ['password'], ['www.zillowstatic.com', 'zg-api.com']] });
  const risks = computeRisks({ pageUrl: 'https://www.zillow.com/login', frames, ownDomains: ['zg-api.com'] });
  assert.deepEqual(risks, []);
  // Without the mark, zg-api.com is another company.
  const [risk] = computeRisks({ pageUrl: 'https://www.zillow.com/login', frames });
  assert.deepEqual(risk.items.map((i) => i.name), ['zg-api.com']);
});

test('a frame from the site itself counts the site’s marked domains as its own', () => {
  const frames = build({ 3: ['https://auth.shop.com/', ['password'], ['static.shop-cdn.com', 'static.hotjar.com']] });
  const [risk] = computeRisks({ pageUrl: PAGE, frames, ownDomains: ['shop-cdn.com'] });
  assert.deepEqual(risk.items.map((i) => i.name), ['Hotjar']);
});

test('no sensitive field means no risk, however many scripts', () => {
  const frames = build({ 0: [PAGE, [], ['connect.facebook.net', 'static.hotjar.com']] });
  assert.deepEqual(computeRisks({ pageUrl: PAGE, frames }), []);
  assert.deepEqual(computeRisks({ pageUrl: PAGE }), []);
});

test('scripts in a different frame than the field do not count', () => {
  const frames = build({
    0: [PAGE, ['password'], ['www.shop.com']],
    4: ['https://ads.example-ads.net/frame', [], ['connect.facebook.net']],
  });
  assert.deepEqual(computeRisks({ pageUrl: PAGE, frames }), []);
});

test('password and card on the same page give one risk each', () => {
  const frames = build({
    0: [PAGE, ['card', 'password'], ['static.hotjar.com']],
  });
  assert.deepEqual(computeRisks({ pageUrl: PAGE, frames }).map((r) => r.id), ['scripts-on-password', 'scripts-on-card']);
});

test('about:blank frames run as the page that made them', () => {
  const frames = build({ 2: ['about:blank', ['password'], ['www.shop.com', 'static.hotjar.com']] });
  const [risk] = computeRisks({ pageUrl: PAGE, frames });
  assert.deepEqual(risk.items.map((i) => i.name), ['Hotjar']);
});

test('noteSensitive reports changes only, and forgets a field that went away', () => {
  const frames = {};
  assert.equal(noteSensitive(frames, 0, PAGE, []), false);
  assert.equal(noteSensitive(frames, 0, PAGE, ['password']), true);
  assert.equal(noteSensitive(frames, 0, PAGE, ['password']), false);
  assert.equal(noteSensitive(frames, 0, PAGE, []), true);
  assert.deepEqual(frames, {});
  assert.equal(noteSensitive(frames, 0, PAGE, ['bogus']), false);
});

test('noteRequest records scripts per frame and resets a frame that navigates', () => {
  const frames = {};
  assert.equal(noteRequest(frames, { type: 'script', frameId: 0, url: 'https://a.example.com/x.js' }), true);
  assert.equal(noteRequest(frames, { type: 'script', frameId: 0, url: 'https://a.example.com/y.js' }), false);
  assert.equal(noteRequest(frames, { type: 'image', frameId: 0, url: 'https://a.example.com/i.png' }), false);
  noteRequest(frames, { type: 'script', frameId: 5, url: 'https://b.example.com/x.js' });
  assert.equal(noteRequest(frames, { type: 'sub_frame', frameId: 5, url: 'https://b.example.com/' }), true);
  assert.deepEqual(Object.keys(frames), ['0']);
});

test('summarize carries the risks and leaves the grade alone', () => {
  const frames = build({ 0: [PAGE, ['password'], ['static.hotjar.com']] });
  const base = { pageUrl: PAGE, fromStart: true, passive: true, entries: [] };
  const without = summarize(base);
  const withRisk = summarize({ ...base, frames });
  assert.equal(withRisk.risks.length, 1);
  assert.equal(without.risks.length, 0);
  assert.equal(withRisk.grade, without.grade);
  assert.deepEqual(withRisk.verdict, without.verdict);
});
