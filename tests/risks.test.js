import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeRisks, noteScript, noteFrame, noteGpc, noteRequest, sendsGpc, isSessionCookie, sessionCookies } from '../src/lib/risks.js';
import { summarize } from '../src/lib/summary.js';

const PAGE = 'https://www.shop.com/login';

// frames: { frameId: [frameUrl, sensitiveKinds, scriptHosts] }
function build(spec) {
  const frames = {};
  for (const [id, [url, kinds, hosts]] of Object.entries(spec)) {
    noteFrame(frames, Number(id), url, { fields: kinds });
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
  assert.ok(risk.items.every((i) => i.note));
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

test('password and card on the same page give one risk each, the card first', () => {
  const frames = build({
    0: [PAGE, ['card', 'password'], ['static.hotjar.com']],
  });
  assert.deepEqual(computeRisks({ pageUrl: PAGE, frames }).map((r) => r.id), ['scripts-on-card', 'scripts-on-password']);
});

test('about:blank frames run as the page that made them', () => {
  const frames = build({ 2: ['about:blank', ['password'], ['www.shop.com', 'static.hotjar.com']] });
  const [risk] = computeRisks({ pageUrl: PAGE, frames });
  assert.deepEqual(risk.items.map((i) => i.name), ['Hotjar']);
});

test('noteFrame reports changes only, and forgets a field that went away', () => {
  const frames = {};
  assert.equal(noteFrame(frames, 0, PAGE, { fields: [] }), false);
  assert.equal(noteFrame(frames, 0, PAGE, { fields: ['password'] }), true);
  assert.equal(noteFrame(frames, 0, PAGE, { fields: ['password'] }), false);
  assert.equal(noteFrame(frames, 0, PAGE, { fields: [] }), true);
  assert.deepEqual(frames, {});
  assert.equal(noteFrame(frames, 0, PAGE, { fields: ['bogus'] }), false);
});

test('noteRequest records scripts per frame and resets a frame that navigates', () => {
  const frames = {};
  assert.equal(noteRequest(frames, { type: 'script', frameId: 0, url: 'https://a.example.com/x.js' }), true);
  assert.equal(noteRequest(frames, { type: 'script', frameId: 0, url: 'https://a.example.com/y.js' }), false);
  assert.equal(noteRequest(frames, { type: 'image', frameId: 0, url: 'https://a.example.com/i.png' }), false);
  noteRequest(frames, { type: 'script', frameId: 5, url: 'https://b.example.com/x.js' });
  assert.equal(noteRequest(frames, { type: 'sub_frame', frameId: 5, url: 'https://b.example.com/' }), true);
  assert.deepEqual(Object.keys(frames), ['0']);
  assert.equal(noteRequest(frames, { type: 'main_frame', frameId: 0, url: 'https://c.example.com/' }), true);
  assert.deepEqual(frames, {});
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

// ---------------------------------------------------------- cookie banner & GPC (issue #20)

const T0 = 1_700_000_000_000;
const sent = (host, owner, category, ts, extra = {}) => ({ party: 'third', host, site: host, owner, category, ts, ...extra });
const ENTRIES = [
  sent('www.google-analytics.com', 'Google', 'analytics', T0 + 100),
  sent('connect.facebook.net', 'Meta (Facebook, Instagram)', 'ads', T0 + 200),
  sent('cdn.cookielaw.org', 'OneTrust', 'consent', T0 + 50),
  sent('fonts.gstatic.com', 'Google', 'cdn', T0 + 60),
  sent('static.hotjar.com', 'Hotjar', 'replay', T0 + 5000),
  { party: 'first', host: 'www.shop.com', site: 'shop.com', owner: 'shop.com', category: 'site', ts: T0 },
];
const withBanner = (banner) => { const frames = {}; noteFrame(frames, 0, PAGE, { fields: [], banner }); return frames; };
const ids = (risks) => risks.map((r) => r.id);

test('trackers sent while the banner waits are listed, consent tools and files are not', () => {
  const frames = withBanner({ shownAt: T0 + 1000, answeredAt: null });
  const [risk] = computeRisks({ pageUrl: PAGE, frames, entries: ENTRIES });
  assert.equal(risk.id, 'before-consent');
  assert.match(risk.title, /^3 other companies got data while the cookie banner waits for your answer$/);
  assert.deepEqual(risk.items.map((i) => i.name), ['Hotjar', 'Meta (Facebook, Instagram)', 'Google']);
});

test('requests after the banner was answered do not count', () => {
  const frames = withBanner({ shownAt: T0 + 1000, answeredAt: T0 + 3000 });
  const [risk] = computeRisks({ pageUrl: PAGE, frames, entries: ENTRIES });
  assert.match(risk.title, /^2 other companies got data before you answered the cookie banner$/);
  assert.deepEqual(risk.items.map((i) => i.name), ['Meta (Facebook, Instagram)', 'Google']);
  // Nothing before the answer: no risk.
  const late = computeRisks({ pageUrl: PAGE, frames: withBanner({ shownAt: T0, answeredAt: T0 + 10 }), entries: ENTRIES });
  assert.deepEqual(late, []);
});

test('no banner, no consent risk; blocked requests never left', () => {
  assert.deepEqual(computeRisks({ pageUrl: PAGE, frames: {}, entries: ENTRIES }), []);
  const blocked = [sent('connect.facebook.net', 'Meta', 'ads', T0, { failed: 'blocked (inspector)' })];
  assert.deepEqual(computeRisks({ pageUrl: PAGE, frames: withBanner({ shownAt: T0 }), entries: blocked }), []);
});

test('a banner reported by a sub-frame is ignored', () => {
  const frames = {};
  assert.equal(noteFrame(frames, 3, 'https://x.com/', { fields: [], banner: { shownAt: T0 } }), false);
  assert.deepEqual(frames, {});
});

test('GPC: advertising, marketing and social companies are listed, analytics is not', () => {
  const frames = {};
  assert.equal(noteGpc(frames), true);
  assert.equal(noteGpc(frames), false);
  const [risk] = computeRisks({ pageUrl: PAGE, frames, entries: ENTRIES });
  assert.equal(risk.id, 'despite-gpc');
  assert.match(risk.title, /^1 other company got data despite your Global Privacy Control signal$/);
  assert.deepEqual(risk.items.map((i) => i.name), ['Meta (Facebook, Instagram)']);
});

test('GPC from the page (navigator) is kept when a later report leaves it out', () => {
  const frames = {};
  noteFrame(frames, 0, PAGE, { fields: [], gpc: true });
  noteFrame(frames, 0, PAGE, { fields: [] });
  assert.deepEqual(ids(computeRisks({ pageUrl: PAGE, frames, entries: ENTRIES })), ['despite-gpc']);
});

test('without GPC there is no GPC risk', () => {
  assert.deepEqual(ids(computeRisks({ pageUrl: PAGE, frames: {}, entries: ENTRIES })), []);
});

test('sendsGpc reads the Sec-GPC header', () => {
  assert.equal(sendsGpc([{ name: 'Sec-GPC', value: '1' }]), true);
  assert.equal(sendsGpc([{ name: 'sec-gpc', value: ' 1 ' }]), true);
  assert.equal(sendsGpc([{ name: 'Sec-GPC', value: '0' }]), false);
  assert.equal(sendsGpc(undefined), false);
});

test('summarize applies own-domain marks before the consent and GPC checks', () => {
  const frames = withBanner({ shownAt: T0 });
  noteGpc(frames);
  const entries = [{ party: 'third', host: 'px.zg-api.com', site: 'zg-api.com', owner: 'zg-api.com', company: 'zg-api.com', category: 'unknown', ts: T0, findings: [] }];
  const base = { pageUrl: 'https://www.zillow.com/', fromStart: true, entries, frames };
  // An unknown domain isn't tracking either way, so it never counts...
  assert.deepEqual(summarize(base).risks, []);
  // ...and a known ad company does, unless it moved to the site.
  const ad = { ...entries[0], host: 'connect.facebook.net', site: 'facebook.net', owner: 'Meta (Facebook, Instagram)', category: 'ads' };
  assert.deepEqual(ids(summarize({ ...base, entries: [ad] }).risks), ['before-consent', 'despite-gpc']);
  const grade = summarize({ ...base, entries: [ad], frames: {} }).grade;
  assert.equal(summarize({ ...base, entries: [ad] }).grade, grade);
});

// ---------------------------------------------------------- passwords sent unsafely (issue #21)

const formBody = (fields) => ({ formData: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, [v]])) });
const rawBody = (text) => ({ raw: [{ bytes: new TextEncoder().encode(text).buffer }] });

test('a login form sent with GET: the password in the new page’s address survives the page reset', () => {
  const frames = {};
  noteFrame(frames, 0, PAGE, { fields: ['password'] });
  assert.equal(noteRequest(frames, { type: 'main_frame', frameId: 0, url: 'https://www.shop.com/login?user=a&password=hunter22' }), true);
  const [risk, ...rest] = computeRisks({ pageUrl: 'https://www.shop.com/login?user=a&password=hunter22', frames });
  assert.equal(rest.length, 0);
  assert.equal(risk.id, 'password-sent');
  assert.equal(risk.level, 'high');
  assert.equal(risk.title, 'A password was sent in a web address');
  assert.deepEqual(risk.items, [{ name: 'www.shop.com', note: 'in the web address' }]);
  // Only the field name is kept, never the value.
  assert.doesNotMatch(JSON.stringify(frames), /hunter22/);
});

test('a password in the body of an http: request, form or JSON', () => {
  for (const requestBody of [formBody({ login: 'a', 'user[password]': 'hunter22' }), rawBody('{"user":{"pwd":"hunter22"}}')]) {
    const frames = {};
    noteRequest(frames, { type: 'xmlhttprequest', frameId: 0, url: 'http://api.shop.com/session', requestBody });
    const [risk] = computeRisks({ pageUrl: PAGE, frames });
    assert.equal(risk?.title, 'A password was sent unencrypted', JSON.stringify(requestBody));
    assert.match(risk.detail, /same network/);
  }
});

test('the same body over https:, or to localhost over http:, is fine', () => {
  const frames = {};
  noteRequest(frames, { type: 'xmlhttprequest', frameId: 0, url: 'https://api.shop.com/session', requestBody: formBody({ password: 'hunter22' }) });
  noteRequest(frames, { type: 'xmlhttprequest', frameId: 0, url: 'http://localhost:3000/session', requestBody: formBody({ password: 'hunter22' }) });
  noteRequest(frames, { type: 'xmlhttprequest', frameId: 0, url: 'http://127.0.0.1/session?password=hunter22' });
  assert.deepEqual(frames, {});
});

test('names that only look like passwords, and flag values, do not count', () => {
  const frames = {};
  for (const q of ['bypass=hunter22', 'compass=north', 'password_reset=abcd1234', 'showPassword=true', 'password=', 'pwd=1']) {
    noteRequest(frames, { type: 'xmlhttprequest', frameId: 0, url: `https://www.shop.com/x?${q}` });
  }
  assert.deepEqual(frames, {});
  for (const q of ['newPassword=hunter22', 'passwd=hunter22', 'login_pass=hunter22', 'pw=hunter22']) {
    assert.equal(noteRequest(frames, { type: 'xmlhttprequest', frameId: 0, url: `https://www.shop.com/x?${q}` }), true, q);
  }
});

test('a password in an http: address was sent both ways', () => {
  const frames = {};
  noteRequest(frames, { type: 'main_frame', frameId: 0, url: 'http://www.shop.com/login?password=hunter22' });
  const [risk] = computeRisks({ pageUrl: 'http://www.shop.com/login?password=hunter22', frames });
  assert.equal(risk.title, 'A password was sent unencrypted and in a web address');
  assert.deepEqual(risk.items, [{ name: 'www.shop.com', note: 'in the web address · unencrypted (http:)' }]);
});

test('a password field on an http: page, or posting to one, would be sent unencrypted', () => {
  const page = {};
  noteFrame(page, 0, 'http://www.shop.com/login', { fields: ['password'], httpTargets: ['http://www.shop.com/login'] });
  const [risk] = computeRisks({ pageUrl: 'http://www.shop.com/login', frames: page });
  assert.equal(risk.id, 'password-form-insecure');
  assert.match(risk.detail, /^This page uses http:/);
  assert.deepEqual(risk.items, [{ name: 'www.shop.com', note: 'http:' }]);

  const form = {};
  noteFrame(form, 0, PAGE, { fields: ['password'], httpTargets: ['http://auth.shop.com/login'] });
  const [r2] = computeRisks({ pageUrl: PAGE, frames: form });
  assert.match(r2.detail, /^This login form sends to http:/);

  // On localhost, or once a password was actually sent unencrypted, no form warning.
  const local = {};
  noteFrame(local, 0, 'http://localhost:8080/login', { fields: ['password'], httpTargets: ['http://localhost:8080/login'] });
  assert.deepEqual(computeRisks({ pageUrl: 'http://localhost:8080/login', frames: local }), []);
  noteRequest(form, { type: 'main_frame', frameId: 0, url: 'http://auth.shop.com/login', requestBody: formBody({ password: 'hunter22' }) });
  assert.deepEqual(computeRisks({ pageUrl: 'http://auth.shop.com/login', frames: form }).map((r) => r.id), ['password-sent']);
});

test('scripts the content script reports are added to those webRequest saw', () => {
  const frames = {};
  noteScript(frames, 0, 'www.shop.com');
  // A memory-cached script never reaches webRequest; the page's <script src> tags still show it.
  assert.equal(noteFrame(frames, 0, PAGE, { fields: ['password'], scripts: ['connect.facebook.net', 'www.shop.com'] }), true);
  assert.deepEqual(frames[0].scripts, ['www.shop.com', 'connect.facebook.net']);
  assert.equal(noteFrame(frames, 0, PAGE, { fields: ['password'], scripts: ['connect.facebook.net'] }), false);
  assert.deepEqual(computeRisks({ pageUrl: PAGE, frames }).map((r) => r.id), ['scripts-on-password']);
  // A frame with nothing sensitive isn't created just for its scripts.
  assert.equal(noteFrame(frames, 9, 'https://ads.example.net/', { fields: [], scripts: ['a.example.net'] }), false);
});

// ---------------------------------------------------------- login cookies (issue #22)

test('isSessionCookie: login cookies yes, CSRF and analytics cookies no', () => {
  for (const n of ['PHPSESSID', 'JSESSIONID', 'ASP.NET_SessionId', 'connect.sid', 'sessionid', 'laravel_session', '_gh_sess',
    'wordpress_logged_in_abc123', 'auth_token', 'access_token', '__Secure-next-auth.session-token', 'remember_web_59ba', 'SESSION', 'sid']) {
    assert.equal(isSessionCookie(n), true, n);
  }
  for (const n of ['csrftoken', 'XSRF-TOKEN', '_hjSession_123', '_hjSessionUser_123', '__stripe_sid', '_ga', '_gid', '_uetsid',
    'sidebar_open', 'OptanonConsent', '_pk_ses.1.abc', 'auth0.abc.is.authenticated', 'theme', '']) {
    assert.equal(isSessionCookie(n), false, n);
  }
});

const cookieEntries = (cookies) => [{ cookies }];
const ck = (name, domain, flags = {}) => ({ name, domain, httpOnly: false, secure: false, sameSite: '', ...flags });

test('the site’s own login cookie without HttpOnly, Secure and SameSite', () => {
  const cookies = sessionCookies(cookieEntries([
    ck('PHPSESSID', 'www.shop.com'),
    ck('laravel_session', '.shop.com', { httpOnly: true, secure: true, sameSite: 'Lax' }), // all set: fine
    ck('_ga', '.shop.com'),                                                                  // not a login cookie
    ck('sessionid', '.facebook.com'),                                                        // another company's
  ]));
  assert.deepEqual(cookies.map((c) => c.name), ['PHPSESSID', 'laravel_session', 'sessionid']);
  const [risk, ...rest] = computeRisks({ pageUrl: PAGE, cookies });
  assert.equal(rest.length, 0);
  assert.equal(risk.id, 'session-cookies');
  assert.equal(risk.title, '1 login cookie is missing security settings');
  assert.deepEqual(risk.items, [{ name: 'PHPSESSID', note: 'no HttpOnly · no Secure · no SameSite' }]);
  assert.match(risk.detail, /HttpOnly.*Secure.*SameSite/);
});

test('Secure is not expected on an http: page; values are never kept', () => {
  const cookies = sessionCookies(cookieEntries([{ ...ck('sid', 'shop.com', { httpOnly: true, sameSite: 'Strict' }), value: 's3cret' }]));
  assert.doesNotMatch(JSON.stringify(cookies), /s3cret/);
  assert.deepEqual(computeRisks({ pageUrl: 'http://shop.com/', cookies }), []);
  const [risk] = computeRisks({ pageUrl: 'https://shop.com/', cookies });
  assert.equal(risk.items[0].note, 'no Secure');
  assert.doesNotMatch(risk.detail, /HttpOnly|SameSite/);
});

test('a cookie of a domain the user marked as the site’s counts as the site’s', () => {
  const cookies = sessionCookies(cookieEntries([ck('auth_token', '.zg-api.com', { httpOnly: true, secure: true })]));
  assert.deepEqual(computeRisks({ pageUrl: 'https://www.zillow.com/', cookies }), []);
  assert.equal(computeRisks({ pageUrl: 'https://www.zillow.com/', cookies, ownDomains: ['zg-api.com'] })[0].items[0].note, 'no SameSite');
});

test('summarize passes cookies through and leaves the grade alone', () => {
  const cookies = sessionCookies(cookieEntries([ck('PHPSESSID', 'www.shop.com')]));
  const base = { pageUrl: PAGE, fromStart: true, entries: [{ party: 'first', host: 'www.shop.com', site: 'shop.com', owner: 'shop.com', category: 'site', findings: [] }] };
  const withRisk = summarize({ ...base, cookies });
  assert.deepEqual(withRisk.risks.map((r) => r.id), ['session-cookies']);
  assert.equal(withRisk.grade, summarize(base).grade);
});

test('a password sent by a login request survives its redirect, not the next page', () => {
  const frames = {};
  noteRequest(frames, { type: 'main_frame', frameId: 0, requestId: 'r1', url: 'http://www.shop.com/login', requestBody: formBody({ password: 'hunter22' }) });
  // The redirect to the account page is the same request.
  noteRequest(frames, { type: 'main_frame', frameId: 0, requestId: 'r1', url: 'https://www.shop.com/account' });
  assert.deepEqual(computeRisks({ pageUrl: 'https://www.shop.com/account', frames }).map((r) => r.id), ['password-sent']);
  // Moving on to another page starts over.
  noteRequest(frames, { type: 'main_frame', frameId: 0, requestId: 'r2', url: 'https://www.shop.com/orders' });
  assert.deepEqual(frames, {});
});
