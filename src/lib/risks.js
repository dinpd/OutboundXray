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
//   } }
// frameId is the number Chrome gives a frame in chrome.webRequest and in
// chrome.runtime message senders (0 is the page itself). Only the KINDS of
// fields and the hosts of scripts are kept, never what was typed.

import { classify, CATEGORIES } from './trackers.js';
import { hostOf, registrableDomain } from './domains.js';
import { ownReason } from './ownership.js';

const MAX_FRAMES = 50;
const MAX_SCRIPT_HOSTS = 200; // per frame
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

// ------------------------------------------------------------ page state

const frameOf = (frames, frameId) => (frames[frameId] ||= { url: '', sensitive: [], scripts: [] });
const isEmpty = (f) => !f.sensitive.length && !f.scripts.length && !f.gpc && !f.banner;
const roomFor = (frames, frameId) => frameId in frames || Object.keys(frames).length < MAX_FRAMES;

// A frame that is loading a new document starts over: what the old document
// had (fields, scripts) no longer applies. Returns true if anything was dropped.
export function resetFrame(frames, frameId) {
  if (!(frameId in frames)) return false;
  delete frames[frameId];
  return true;
}

// The page itself is loading a new document: every frame starts over.
export function resetPage(frames) {
  const ids = Object.keys(frames);
  for (const id of ids) delete frames[id];
  return ids.length > 0;
}

function cleanBanner(banner) {
  const shownAt = Number(banner?.shownAt);
  if (!shownAt) return null;
  return { shownAt, answeredAt: Number(banner.answeredAt) || null };
}

// What a frame's content script reports about it, replacing what it said
// before: { fields: sensitive kinds, gpc: navigator.globalPrivacyControl,
// banner: { shownAt, answeredAt } }. Returns true if that changed anything.
export function noteFrame(frames, frameId, url, report = {}) {
  const sensitive = SENSITIVE_KINDS.filter((k) => (report.fields || []).includes(k));
  const banner = Number(frameId) === 0 ? cleanBanner(report.banner) : null;
  const gpc = report.gpc === true;
  if (!frames[frameId] && !sensitive.length && !banner && !gpc) return false;
  if (!roomFor(frames, frameId)) return false;
  const frame = frameOf(frames, frameId);
  const before = JSON.stringify(frame);
  frame.url = url || '';
  frame.sensitive = sensitive;
  if (banner) frame.banner = banner; else delete frame.banner;
  if (gpc) frame.gpc = true; // also set from request headers, so never cleared here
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

// Feeds one chrome.webRequest request to the frame state: the page or a frame
// navigating starts over, and a script is noted against the frame that loaded
// it. Returns true if the state changed.
export function noteRequest(frames, details) {
  if (details.type === 'main_frame') return resetPage(frames);
  if (details.type === 'sub_frame') return resetFrame(frames, details.frameId);
  if (details.type === 'script') return noteScript(frames, details.frameId, hostOf(details.url));
  return false;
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

const weight = (cat) => CATEGORIES[cat]?.weight ?? 0;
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

const RISKS = [scriptsOnSensitiveFields, trackedBeforeConsent, ignoredGpc];

// `state`: { pageUrl, frames, entries (the summary's, own domains applied),
// ownDomains? (domains the user said are the site's) }.
// Returns [] when there is nothing to warn about; the most serious come first.
export function computeRisks(state) {
  const pageHost = hostOf(state?.pageUrl);
  if (!pageHost) return [];
  const ctx = { pageHost, frames: state.frames || {}, entries: state.entries || [], marked: state.ownDomains || [] };
  return RISKS.flatMap((risk) => risk(ctx))
    .sort((a, b) => (LEVEL_RANK[b.level] || 0) - (LEVEL_RANK[a.level] || 0)); // stable: same level keeps RISKS order
}
