// "Risks on this page": things worth knowing that aren't about what has already
// been sent. Each risk is { id, level, title, detail, items }; the panel shows
// whatever list comes back, so a new kind of risk is one more function that
// returns items for this list.
//
// First risk: other companies' scripts running in the same frame as a field
// where you type a password, one-time code or card number. A script in that
// frame can read what you type, even if nothing has been sent yet.
//
// Page state kept by the service workers (plain data, so it can be saved):
//   frames = { [frameId]: { url, sensitive: ['password'|'card'|'otp'], scripts: [host] } }
// frameId is the number Chrome gives a frame in chrome.webRequest and in
// chrome.runtime message senders (0 is the page itself). Only the KINDS of
// fields and the hosts of scripts are kept, never what was typed.

import { classify, CATEGORIES } from './trackers.js';
import { hostOf, registrableDomain } from './domains.js';
import { ownReason } from './ownership.js';

const MAX_FRAMES = 50;
const MAX_SCRIPT_HOSTS = 200; // per frame
export const SENSITIVE_KINDS = ['password', 'card', 'otp'];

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

// ------------------------------------------------------------ page state

const frameOf = (frames, frameId) => (frames[frameId] ||= { url: '', sensitive: [], scripts: [] });

// A frame that is loading a new document starts over: what the old document
// had (fields, scripts) no longer applies. Returns true if anything was dropped.
export function resetFrame(frames, frameId) {
  if (!(frameId in frames)) return false;
  delete frames[frameId];
  return true;
}

// Remembers which kinds of sensitive fields a frame has (replacing what it
// said before). Returns true if that changed anything.
export function noteSensitive(frames, frameId, url, kinds) {
  const clean = SENSITIVE_KINDS.filter((k) => (kinds || []).includes(k));
  const known = frames[frameId];
  if (!clean.length) {
    if (!known) return false;
    const had = known.sensitive.length > 0;
    known.sensitive = [];
    if (!known.scripts.length) delete frames[frameId];
    return had;
  }
  if (!known && Object.keys(frames).length >= MAX_FRAMES) return false;
  const frame = frameOf(frames, frameId);
  const same = frame.url === (url || '') && frame.sensitive.join() === clean.join();
  frame.url = url || '';
  frame.sensitive = clean;
  return !same;
}

// Remembers that a frame loaded a script from `host`. Returns true if it was new.
export function noteScript(frames, frameId, host) {
  if (!host) return false;
  if (!(frameId in frames) && Object.keys(frames).length >= MAX_FRAMES) return false;
  const frame = frameOf(frames, frameId);
  if (frame.scripts.includes(host) || frame.scripts.length >= MAX_SCRIPT_HOSTS) return false;
  frame.scripts.push(host);
  return true;
}

// Feeds one chrome.webRequest request to the frame state: a frame navigating
// starts over, and a script is noted against the frame that loaded it.
// Returns true if the state changed.
export function noteRequest(frames, details) {
  if (details.type === 'sub_frame') return resetFrame(frames, details.frameId);
  if (details.type === 'script') return noteScript(frames, details.frameId, hostOf(details.url));
  return false;
}

// ------------------------------------------------------------ the risk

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

function riskOf(kind, companies) {
  const n = companies.size;
  const { place, detail } = SENSITIVE[kind];
  const items = [...companies.values()]
    .sort((a, b) => weight(b.category) - weight(a.category) || a.name.localeCompare(b.name))
    .map((c) => ({ name: c.name, category: c.category, categoryLabel: CATEGORIES[c.category]?.label || c.category }));
  return {
    id: `scripts-on-${kind}`,
    // A card number is worth more to a thief than a password they can't use alone.
    level: kind === 'card' ? 'high' : 'medium',
    title: n === 1
      ? `1 other company’s script runs on this ${place}`
      : `${n} other companies’ scripts run on this ${place}`,
    detail,
    items,
  };
}

// `state`: { pageUrl, frames, ownDomains? (domains the user said are the site's) }.
// Returns [] when there is nothing to warn about.
export function computeRisks(state) {
  const pageHost = hostOf(state?.pageUrl);
  const marked = state?.ownDomains || [];
  const byKind = new Map(); // kind -> Map(company -> { name, category })

  for (const frame of Object.values(state?.frames || {})) {
    if (!frame.sensitive?.length || !frame.scripts?.length) continue;
    // about:blank and srcdoc frames run as the page that made them.
    const frameHost = /^https?:/i.test(frame.url) ? hostOf(frame.url) : pageHost;
    if (!frameHost || !pageHost) continue;
    for (const host of frame.scripts) {
      const other = outsider(host, frameHost, pageHost, marked);
      if (!other) continue;
      for (const kind of frame.sensitive) {
        const companies = byKind.get(kind) || new Map();
        const seen = companies.get(other.name);
        // One entry per company; if it runs several kinds of script, show the most revealing.
        if (!seen || weight(other.category) > weight(seen.category)) companies.set(other.name, other);
        byKind.set(kind, companies);
      }
    }
  }

  return SENSITIVE_KINDS.filter((k) => byKind.has(k)).map((k) => riskOf(k, byKind.get(k)));
}
