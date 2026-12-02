// "Risks on this page": things worth knowing that aren't counted in the grade.
// Each risk is { id, level, title, detail, items: [{ name, note }] }; the panel
// shows whatever list comes back, so a new kind of risk is one more function
// in RISKS below.
//
// Page state kept by the service workers (plain data, so it can be saved):
//   frames = { [frameId]: {
//     url,
//     sensitive: ['password'|'card'|'otp'],  kinds of fields the frame has
//     scripts: [host],                       hosts the frame loaded scripts from
//     gpc?: true,                            the browser sent Global Privacy Control
//     banner?: { shownAt, answeredAt },      a cookie banner (top frame only)
//     httpTargets?: [host],                  http: hosts its password fields would post to
//     leaks?: [{ how: 'url'|'http', host, field, nav? }], requests that carried a password
//                                            (nav: the requestId of a page request)
//   } }
// frameId is the number Chrome gives a frame in chrome.webRequest and in
// chrome.runtime message senders (0 is the page itself). Only the KINDS of
// fields, hosts and field names are kept, never what was typed.

import { classify, CATEGORIES, weight } from './trackers.js';
import { hostOf, registrableDomain } from './domains.js';
import { ownReason } from './ownership.js';
import { extractFields, leafName } from './analyze.js';

const MAX_FRAMES = 50;
const MAX_SCRIPT_HOSTS = 200; // per frame
const MAX_LEAKS = 20;         // per frame
export const SENSITIVE_KINDS = ['password', 'card', 'otp'];
const LEVEL_RANK = { high: 2, medium: 1 };

// How each kind of field is described to the user.
const SENSITIVE = {
  password: {
    place: 'login page',
    detail: 'Scripts on the same page as a password field can read what you type into it.',
  },
  card: {
    place: 'checkout page',
    detail: 'Scripts on the same page as a card number field can read what you type into it.',
  },
  otp: {
    place: 'page where you enter a one-time code',
    detail: 'Scripts on the same page as a one-time-code field can read the code you type into it.',
  },
};

// Tracking that needs your consent first, where a cookie banner asks for it.
const NEEDS_CONSENT = new Set(['ads', 'replay', 'marketing', 'social', 'analytics']);
// "Selling or sharing" in the sense Global Privacy Control opts you out of.
const SELLS_OR_SHARES = new Set(['ads', 'marketing', 'social']);

// Cookie names that keep you signed in: PHPSESSID, JSESSIONID, ASP.NET_SessionId,
// connect.sid, laravel_session, wordpress_logged_in_*, auth_token, ... Matched
// per word (split on punctuation and camelCase). Not CSRF tokens (meant to be
// readable) or analytics cookies that only say "session".
const SESSION_WORD = /^(?:\w*sess(?:ion)?(?:id)?|sid|auth\w*|\w*token|jwt|logged|remember\w*)$/i;
const NOT_SESSION = /^(?:_hj|__stripe|intercom-|ab\.storage|optimizely|_dd_s|amplitude|_ga|_gcl|_pk_)|auth0|csrf|xsrf/i;
const MAX_COOKIES = 50;

// ------------------------------------------------------------ page state

const frameOf = (frames, frameId) => (frames[frameId] ||= { url: '', sensitive: [], scripts: [] });
const isEmpty = (f) => !f.sensitive.length && !f.scripts.length && !f.gpc && !f.banner && !f.httpTargets && !f.leaks;
const roomFor = (frames, frameId) => frameId in frames || Object.keys(frames).length < MAX_FRAMES;

// A frame that is loading a new document starts over: what the old document
// had (fields, scripts) no longer applies. Returns true if anything was dropped.
export function resetFrame(frames, frameId) {
  if (!(frameId in frames)) return false;
  delete frames[frameId];
  return true;
}

// The page itself is loading a new document: every frame starts over. A
// redirect keeps its requestId, so password leaks of that same navigation
// (an http: login POST that redirects to the account page) are kept.
export function resetPage(frames, requestId) {
  const kept = requestId == null ? [] : (frames[0]?.leaks || []).filter((l) => l.nav === requestId);
  const ids = Object.keys(frames);
  for (const id of ids) delete frames[id];
  if (kept.length) frameOf(frames, 0).leaks = kept;
  return ids.length > 0;
}

function cleanBanner(banner) {
  const shownAt = Number(banner?.shownAt);
  if (!shownAt) return null;
  return { shownAt, answeredAt: Number(banner.answeredAt) || null };
}

// localhost and friends never leave the computer, so http: is fine there.
const isLoopback = (host) =>
  host === 'localhost' || host.endsWith('.localhost') || /^127\./.test(host) || host === '[::1]';
// The host of an http: address that leaves the computer, or ''.
const httpHost = (url) => (/^http:/i.test(url || '') && !isLoopback(hostOf(url)) ? hostOf(url) : '');

// What a frame's content script reports about it, replacing what it said
// before: { fields: sensitive kinds, gpc: navigator.globalPrivacyControl,
// banner: { shownAt, answeredAt }, httpTargets: http: addresses its password
// fields would be sent to, scripts: hosts of scripts that loaded, added to
// what chrome.webRequest saw }. Returns true if that changed anything.
export function noteFrame(frames, frameId, url, report = {}) {
  const sensitive = SENSITIVE_KINDS.filter((k) => (report.fields || []).includes(k));
  const banner = Number(frameId) === 0 ? cleanBanner(report.banner) : null;
  const gpc = report.gpc === true;
  const httpTargets = [...new Set((report.httpTargets || []).map(httpHost).filter(Boolean))].slice(0, 5);
  if (!frames[frameId] && !sensitive.length && !banner && !gpc && !httpTargets.length) return false;
  if (!roomFor(frames, frameId)) return false;
  const frame = frameOf(frames, frameId);
  const before = JSON.stringify(frame);
  frame.url = url || '';
  frame.sensitive = sensitive;
  if (banner) frame.banner = banner; else delete frame.banner;
  if (httpTargets.length) frame.httpTargets = httpTargets; else delete frame.httpTargets;
  if (gpc) frame.gpc = true; // also set from request headers, so never cleared here
  for (const host of report.scripts || []) noteScript(frames, frameId, String(host).toLowerCase());
  if (isEmpty(frame)) delete frames[frameId];
  return JSON.stringify(frames[frameId]) !== before;
}

// Remembers that a frame loaded a script from `host`. Returns true if it was new.
export function noteScript(frames, frameId, host) {
  if (!host || !roomFor(frames, frameId)) return false;
  const frame = frameOf(frames, frameId);
  if (frame.scripts.includes(host) || frame.scripts.length >= MAX_SCRIPT_HOSTS) return false;
  frame.scripts.push(host);
  return true;
}

// The request for the page carried Sec-GPC: 1. Returns true if that is new.
export function noteGpc(frames, frameId = 0) {
  if (frames[frameId]?.gpc || !roomFor(frames, frameId)) return false;
  frameOf(frames, frameId).gpc = true;
  return true;
}

// chrome.webRequest request headers: [{ name, value }].
export const sendsGpc = (requestHeaders) =>
  (requestHeaders || []).some((h) => h.name.toLowerCase() === 'sec-gpc' && String(h.value).trim() === '1');

// Field names that hold a password: password, user_password, newPassword,
// passwd, pwd, login[pass]... but not bypass, compass or password_reset.
const PASSWORD_NAME = /^(?:[a-z0-9]+[_.-]?)?(?:password|passwd|passwort|passcode)$|^(?:[a-z0-9]+[_.-])?(?:pass|pwd|pw)$/i;
const FLAG_VALUE = /^(true|false|null|undefined|on|off|yes|no)$/i;
const isPasswordField = (name, value) => {
  const v = String(value ?? '').trim();
  return PASSWORD_NAME.test(name) && v.length >= 4 && !FLAG_VALUE.test(v);
};
const MAYBE_PASSWORD = /pass|pwd|pw/i; // cheap check before parsing anything

// A chrome.webRequest request body's fields: [{ name, value }].
function bodyFields(body) {
  if (body?.formData) {
    return Object.entries(body.formData).flatMap(([k, vs]) => [].concat(vs).map((v) => ({ name: leafName(k), value: v, source: 'body' })));
  }
  const raw = (body?.raw || []).filter((p) => p.bytes);
  if (!raw.length) return [];
  const text = raw.map((p) => new TextDecoder().decode(p.bytes)).join('');
  return MAYBE_PASSWORD.test(text) ? extractFields('', text.slice(0, 64 * 1024)) : [];
}

// A password-named field with a value in a request's address, or in the body
// of a request to an http: address. Only the field name and host are kept.
function passwordLeaks(details) {
  const host = hostOf(details.url);
  const found = [];
  if (!host || isLoopback(host)) return found;
  const http = /^http:/i.test(details.url); // loopback was ruled out above
  const fields = [
    ...(MAYBE_PASSWORD.test(details.url) ? extractFields(details.url, '') : []),
    ...(http ? bodyFields(details.requestBody) : []),
  ];
  const nav = details.type === 'main_frame' ? { nav: details.requestId } : {};
  for (const f of fields) {
    if (!isPasswordField(f.name, f.value)) continue;
    if (f.source === 'url') found.push({ how: 'url', host, field: f.name, ...nav });
    if (http) found.push({ how: 'http', host, field: f.name, ...nav }); // an http: address is unencrypted too
  }
  return found;
}

function noteLeaks(frames, frameId, leaks) {
  if (!leaks.length || !roomFor(frames, frameId)) return false;
  const frame = frameOf(frames, frameId);
  const known = (frame.leaks ||= []);
  let added = false;
  for (const l of leaks) {
    if (known.length >= MAX_LEAKS || known.some((k) => k.how === l.how && k.host === l.host && k.field === l.field)) continue;
    known.push(l);
    added = true;
  }
  return added;
}

// Feeds one chrome.webRequest request (with its requestBody) to the frame
// state: the page or a frame navigating starts over, a script is noted against
// the frame that loaded it, and any request carrying a password is noted.
// Returns true if the state changed.
export function noteRequest(frames, details) {
  let changed = false;
  if (details.type === 'main_frame') changed = resetPage(frames, details.requestId);
  else if (details.type === 'sub_frame') changed = resetFrame(frames, details.frameId);
  else if (details.type === 'script') changed = noteScript(frames, details.frameId, hostOf(details.url));
  // After the reset: a login form sent with GET carries the password in the new page's own address.
  return noteLeaks(frames, details.frameId ?? 0, passwordLeaks(details)) || changed;
}

// ------------------------------------------------------------ cookies

export function isSessionCookie(name) {
  if (!name || NOT_SESSION.test(name)) return false;
  return name.split(/[^a-zA-Z0-9]+|(?<=[a-z])(?=[A-Z])/).some((w) => w && SESSION_WORD.test(w));
}

// The login-looking cookies a full scan saw on requests, once each:
// [{ name, domain, httpOnly, secure, sameSite }], no values. Entries' cookies
// come from the DevTools protocol (Network.requestWillBeSentExtraInfo).
export function sessionCookies(entries) {
  const seen = new Map();
  for (const e of entries) {
    for (const c of e.cookies || []) {
      const key = `${c.name}|${c.domain}`;
      if (seen.size < MAX_COOKIES && !seen.has(key) && isSessionCookie(c.name)) {
        seen.set(key, { name: c.name, domain: c.domain, httpOnly: !!c.httpOnly, secure: !!c.secure, sameSite: c.sameSite || '' });
      }
    }
  }
  return [...seen.values()];
}

// ------------------------------------------------------------ helpers

// Is `host` part of the same company as `against` (a host)? Same site or owner,
// or (for domains the list doesn't know) one the site's name or the user's
// marks say belongs to it. Marks are about the page, so only the page uses them.
function isOwn(host, against, pageHost, marked) {
  const who = classify(host, against);
  if (who.party === 'first') return true;
  return who.category === 'unknown' &&
    !!ownReason(registrableDomain(host), registrableDomain(against), against === pageHost ? marked : []);
}

// The company behind a script in a frame, or null when it is the frame's own.
// A frame from the page's own site counts as the page, so the page's own
// domains and the user's marks apply there as well.
function outsider(host, frameHost, pageHost, marked) {
  if (isOwn(host, frameHost, pageHost, marked)) return null;
  if (isOwn(frameHost, pageHost, pageHost, marked) && isOwn(host, pageHost, pageHost, marked)) return null;
  const who = classify(host, frameHost);
  return { name: who.owner, category: who.category };
}

const companiesText = (n) => (n === 1 ? '1 other company' : `${n} other companies`);

// Adds a company to a Map(name -> { name, category }), keeping its most revealing category.
function addCompany(companies, c) {
  const seen = companies.get(c.name);
  if (!seen || weight(c.category) > weight(seen.category)) companies.set(c.name, c);
}

// Most revealing first, then by name.
function companyItems(companies) {
  return [...companies.values()]
    .sort((a, b) => weight(b.category) - weight(a.category) || a.name.localeCompare(b.name))
    .map((c) => ({ name: c.name, category: c.category, note: CATEGORIES[c.category]?.label || c.category }));
}

// Other companies that were sent data from this page and pass `keep`. Entries
// are the summary's (the site's own domains already moved to the site);
// requests a blocker stopped never left.
function companiesSentTo(entries, keep) {
  const companies = new Map();
  for (const e of entries) {
    if (e.party !== 'third' || /^blocked/.test(e.failed || '') || !keep(e)) continue;
    addCompany(companies, { name: e.owner || e.site || e.host, category: e.category });
  }
  return companies;
}

// ------------------------------------------------------------ the risks

// Other companies' scripts running in the same frame as a field where you type
// a password, one-time code or card number. A script in that frame can read
// what you type, even if nothing has been sent yet.
function scriptsOnSensitiveFields({ frames, pageHost, marked }) {
  const byKind = new Map(); // kind -> Map(company -> { name, category })
  for (const frame of Object.values(frames)) {
    if (!frame.sensitive?.length || !frame.scripts?.length) continue;
    // about:blank and srcdoc frames run as the page that made them.
    const frameHost = /^https?:/i.test(frame.url) ? hostOf(frame.url) : pageHost;
    if (!frameHost) continue;
    for (const host of frame.scripts) {
      const other = outsider(host, frameHost, pageHost, marked);
      if (!other) continue;
      for (const kind of frame.sensitive) {
        if (!byKind.has(kind)) byKind.set(kind, new Map());
        addCompany(byKind.get(kind), other);
      }
    }
  }
  return SENSITIVE_KINDS.filter((k) => byKind.has(k)).map((kind) => {
    const companies = byKind.get(kind);
    const n = companies.size;
    const { place, detail } = SENSITIVE[kind];
    return {
      id: `scripts-on-${kind}`,
      // A card number is worth more to a thief than a password they can't use alone.
      level: kind === 'card' ? 'high' : 'medium',
      title: n === 1
        ? `1 other company’s script runs on this ${place}`
        : `${n} other companies’ scripts run on this ${place}`,
      detail,
      items: companyItems(companies),
    };
  });
}

// Tracking that left before you answered the page's cookie banner, or while it
// is still waiting. Only banners of consent tools the content script knows.
function trackedBeforeConsent({ frames, entries }) {
  const banner = frames[0]?.banner;
  if (!banner) return [];
  const cutoff = banner.answeredAt || Infinity;
  const companies = companiesSentTo(entries, (e) => NEEDS_CONSENT.has(e.category) && e.ts < cutoff);
  if (!companies.size) return [];
  return [{
    id: 'before-consent',
    level: 'medium',
    title: banner.answeredAt
      ? `${companiesText(companies.size)} got data before you answered the cookie banner`
      : `${companiesText(companies.size)} got data while the cookie banner waits for your answer`,
    detail: 'Tracking like this normally needs your consent first, but these companies were sent data from this page before you said yes or no.',
    items: companyItems(companies),
  }];
}

// Selling or sharing your data although your browser sent Global Privacy Control.
function ignoredGpc({ frames, entries }) {
  if (!Object.values(frames).some((f) => f.gpc)) return [];
  const companies = companiesSentTo(entries, (e) => SELLS_OR_SHARES.has(e.category));
  if (!companies.size) return [];
  return [{
    id: 'despite-gpc',
    level: 'medium',
    title: `${companiesText(companies.size)} got data despite your Global Privacy Control signal`,
    detail: 'Your browser asks sites not to sell or share your data (Global Privacy Control), and several US states require sites to honour it. These advertising and social companies still received data from this page.',
    items: companyItems(companies),
  }];
}

// A password that left in a web address, or unencrypted (issue #21).
function passwordSent({ frames }) {
  const byHost = new Map(); // host -> Set(how)
  for (const frame of Object.values(frames)) {
    for (const l of frame.leaks || []) byHost.set(l.host, (byHost.get(l.host) || new Set()).add(l.how));
  }
  if (!byHost.size) return [];
  const hows = new Set([...byHost.values()].flatMap((h) => [...h]));
  const title = hows.size === 2 ? 'unencrypted and in a web address' : (hows.has('http') ? 'unencrypted' : 'in a web address');
  return [{
    id: 'password-sent',
    level: 'high',
    title: `A password was sent ${title}`,
    detail: [
      hows.has('http') && 'Anyone on the same network, such as public Wi-Fi, could read it.',
      hows.has('url') && 'Web addresses are kept in your browser history and in server logs, and can be passed on to other sites.',
      'If it is one you use, change it, and anywhere else you use it.',
    ].filter(Boolean).join(' '),
    items: [...byHost].map(([host, how]) => ({
      name: host,
      note: [how.has('url') && 'in the web address', how.has('http') && 'unencrypted (http:)'].filter(Boolean).join(' · '),
    })),
  }];
}

// A password field on an http: page or frame, or one whose form posts to an
// http: address: whatever you type there would travel unencrypted. Not shown
// once a password has actually been sent that way (passwordSent says it).
function passwordFormInsecure({ frames, pageHost }) {
  if (Object.values(frames).some((f) => f.leaks?.some((l) => l.how === 'http'))) return [];
  const hosts = new Set();
  for (const frame of Object.values(frames)) {
    if (!frame.sensitive?.includes('password')) continue;
    const own = httpHost(frame.url);
    if (own) hosts.add(own);
    for (const h of frame.httpTargets || []) hosts.add(h);
  }
  if (!hosts.size) return [];
  return [{
    id: 'password-form-insecure',
    level: 'high',
    title: 'A password typed on this page would be sent unencrypted',
    detail: `This ${hosts.has(pageHost) ? 'page uses' : 'login form sends to'} http: instead of https:, so anyone on the same network, such as public Wi-Fi, could read what you type.`,
    items: [...hosts].map((h) => ({ name: h, note: 'http:' })),
  }];
}

// The site's own login cookies without HttpOnly, Secure or SameSite (issue #22).
// Full scans only: background watch doesn't read cookies.
function weakSessionCookies({ cookies, pageHost, pageUrl, marked }) {
  const https = /^https:/i.test(pageUrl);
  const missing = new Set();
  const items = [];
  for (const c of cookies) {
    const host = String(c.domain || '').replace(/^\./, '');
    if (!host || !isOwn(host, pageHost, pageHost, marked)) continue;
    const lacks = [
      !c.httpOnly && 'HttpOnly',
      !c.secure && https && 'Secure',
      !c.sameSite && 'SameSite',
    ].filter(Boolean);
    if (!lacks.length) continue;
    lacks.forEach((l) => missing.add(l));
    items.push({ name: c.name, note: lacks.map((l) => `no ${l}`).join(' · ') });
  }
  if (!items.length) return [];
  const one = items.length === 1;
  return [{
    id: 'session-cookies',
    level: 'medium',
    title: one ? '1 login cookie is missing security settings' : `${items.length} login cookies are missing security settings`,
    detail: [
      one ? 'This cookie looks like one that keeps you signed in.' : 'These cookies look like the ones that keep you signed in.',
      missing.has('HttpOnly') && 'Without HttpOnly, any script on the page, including other companies’, can read it and sign in as you.',
      missing.has('Secure') && 'Without Secure, it can be sent over an unencrypted connection.',
      missing.has('SameSite') && 'Without SameSite, some browsers also send it when another site makes requests here.',
    ].filter(Boolean).join(' '),
    items,
  }];
}

const RISKS = [passwordSent, passwordFormInsecure, scriptsOnSensitiveFields, weakSessionCookies, trackedBeforeConsent, ignoredGpc];

// `state`: { pageUrl, frames, entries (the summary's, own domains applied),
// cookies? (sessionCookies(), full scans only), ownDomains? (domains the user
// said are the site's) }.
// Returns [] when there is nothing to warn about; the most serious come first.
export function computeRisks(state) {
  const pageHost = hostOf(state?.pageUrl);
  if (!pageHost) return [];
  const ctx = {
    pageHost,
    pageUrl: state.pageUrl,
    frames: state.frames || {},
    entries: state.entries || [],
    cookies: state.cookies || [],
    marked: state.ownDomains || [],
  };
  return RISKS.flatMap((risk) => risk(ctx))
    .sort((a, b) => (LEVEL_RANK[b.level] || 0) - (LEVEL_RANK[a.level] || 0)); // stable: same level keeps RISKS order
}
