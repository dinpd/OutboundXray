// Background watch ("auto-on"): a lighter, always-on view of every tab, built
// from chrome.webRequest so Chrome's "debugging this browser" bar never shows.
// It sees request addresses and bodies (enough to spot what you typed, emails
// and IDs going to other companies) but not cookies, WebSocket messages or
// responses; a full scan still covers those, on demand.
//
// State is kept in memory and mirrored to chrome.storage.session (memory-only,
// cleared when Chrome quits) so it survives the service worker going to sleep.

import { passiveEntry, formDataText, carriesPersonalInfo, isNewSite, MAX_PASSIVE_ENTRIES } from './lib/passive.js';
import { concatBytes, decodeBytes, matchTyped, mergeTypedFindings, newTypedValue, MAX_TYPED, MAX_INTERACTIONS } from './lib/analyze.js';
import { summarize } from './lib/summary.js';
import { noteRequest, noteFrame, noteGpc } from './lib/risks.js';

const SETTING = 'autoWatch'; // on unless the user has turned it off
const SAVE_DELAY_MS = 2000;
const storageKey = (tabId) => `auto:${tabId}`;
const NOTIFICATION_PREFIX = 'outboundxray-';
export const notificationId = (tabId) => `${NOTIFICATION_PREFIX}${tabId}`;
export const tabIdOfNotification = (id) => Number(id.replace(NOTIFICATION_PREFIX, ''));

// `isScanning(tabId)`: a full scan owns that tab, so stay out of its way.
// `onChange(tabId)`: push fresh state to the panel and the toolbar badge.
export function createAutoWatch({ isScanning, onChange, ownDomainsOf, log }) {
  let enabled = false;
  const tabs = new Map();      // tabId -> { pageUrl, entries, haystacks, typed, interactions, frames, seq, notified }
  const saveTimers = new Map();
  // tabId -> address of the last page whose request carried Global Privacy
  // Control. The header can arrive before or after startPage() for that page.
  const gpcPages = new Map();

  const ready = chrome.storage.local.get(SETTING)
    .then((s) => { enabled = s[SETTING] !== false; })
    .catch(() => {});

  // fromStart: this tab's page load was seen, so the grade covers all of it.
  function newTab(pageUrl = '', fromStart = false) {
    return { pageUrl, fromStart, entries: [], haystacks: new Map(), typed: [], interactions: [], frames: {}, seq: 0, notified: false };
  }

  async function getTab(tabId) {
    let t = tabs.get(tabId);
    if (t) return t;
    const saved = (await chrome.storage.session.get(storageKey(tabId)).catch(() => ({})))[storageKey(tabId)];
    t = tabs.get(tabId); // another event may have created it meanwhile
    if (t) return t;
    t = saved ? { ...newTab(), ...saved, haystacks: new Map() } : newTab();
    if (!t.pageUrl) t.pageUrl = (await chrome.tabs.get(tabId).catch(() => null))?.url || '';
    tabs.set(tabId, t);
    return t;
  }

  function save(tabId) {
    if (saveTimers.has(tabId)) return;
    saveTimers.set(tabId, setTimeout(() => {
      saveTimers.delete(tabId);
      const t = tabs.get(tabId);
      if (!t) return;
      const { haystacks, ...rest } = t;
      chrome.storage.session.set({ [storageKey(tabId)]: rest }).catch((e) => log('[OX-AUTO] save failed', e.message));
    }, SAVE_DELAY_MS));
  }

  function forget(tabId) {
    tabs.delete(tabId);
    gpcPages.delete(tabId);
    clearTimeout(saveTimers.get(tabId));
    saveTimers.delete(tabId);
    chrome.storage.session.remove(storageKey(tabId)).catch(() => {});
  }

  function changed(tabId) {
    save(tabId);
    onChange(tabId);
  }

  // One notification per tab per page, the first time personal info leaves it.
  // The site's own domains (issue #1) don't count as another company.
  async function maybeNotify(tabId, t) {
    if (t.notified || !t.entries.some(carriesPersonalInfo)) return;
    const summary = summarize({ pageUrl: t.pageUrl, entries: t.entries, ownDomains: await ownDomainsOf(t.pageUrl) });
    const alert = summary.alerts.find((a) => a.severity === 'high');
    if (!alert || t.notified) return;
    t.notified = true;
    chrome.notifications.create(notificationId(tabId), {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: 'Personal information left this page',
      message: alert.text,
      contextMessage: summary.siteName,
      priority: 1,
    }).catch((e) => log('[OX-AUTO] notification failed', e.message));
  }

  // The page's request carried Global Privacy Control (see gpcPages).
  function applyGpc(tabId, t) {
    return gpcPages.get(tabId) === t.pageUrl && noteGpc(t.frames);
  }

  // A new page in this tab starts a fresh picture (typed values carry over,
  // so "thank you" pages that send your email after a form are still caught).
  // `frames`: the risk state to start from; a main_frame request passes the
  // old one so noteRequest() can reset it, keeping what a redirected login sent.
  async function startPage(tabId, url, fromStart, frames = {}) {
    const prev = tabs.get(tabId) || await getTab(tabId);
    const t = newTab(url, fromStart);
    t.typed = prev.typed;
    t.frames = frames;
    applyGpc(tabId, t);
    tabs.set(tabId, t);
    chrome.notifications.clear(notificationId(tabId)).catch(() => {});
    changed(tabId);
  }

  // The tab's address changed (chrome.tabs.onUpdated). Pages restored from the
  // back/forward cache or preloaded while you typed in the address bar arrive
  // without a main_frame request, so this is the backstop that keeps the page
  // address right. Moving within the same site (single-page apps) keeps the data.
  async function onTabUrl(tabId, url) {
    await ready;
    if (!enabled || isScanning(tabId) || !/^https?:/i.test(url)) return;
    const t = tabs.get(tabId) || await getTab(tabId);
    if (t.pageUrl === url) return;
    if (isNewSite(t.pageUrl, url)) {
      log('[OX-AUTO] page changed without a main_frame request', t.pageUrl, '->', url);
      await startPage(tabId, url, false); // restored or preloaded: its requests weren't all seen
    } else {
      t.pageUrl = url;
      changed(tabId);
    }
  }

  async function onBeforeRequest(details) {
    await ready;
    if (!enabled || details.tabId < 0 || isScanning(details.tabId)) return;
    const { tabId, url } = details;
    if (!/^https?:/i.test(url)) return;

    if (details.type === 'main_frame') await startPage(tabId, url, true, (tabs.get(tabId) || await getTab(tabId)).frames);

    // Every request is fed to the "Risks on this page" frame state (scripts,
    // frames, passwords in addresses). Entries can't serve for this: they
    // leave out the site's own requests and don't know which frame sent them.
    const page = await getTab(tabId);
    if (noteRequest(page.frames, details)) changed(tabId);
    if (details.type === 'main_frame') {
      // The reset above dropped a GPC header that arrived first: put it back.
      if (applyGpc(tabId, page)) changed(tabId);
      return;
    }

    let bodyText = '';
    let size = 0;
    const body = details.requestBody;
    if (body?.formData) {
      bodyText = formDataText(body.formData);
      size = bodyText.length;
    } else if (body?.raw?.length) {
      const bytes = concatBytes(body.raw.filter((p) => p.bytes).map((p) => new Uint8Array(p.bytes)));
      size = bytes.length;
      if (size) bodyText = (await decodeBytes(bytes).catch(() => null))?.text || '';
    }

    const t = await getTab(tabId);
    const made = passiveEntry({
      id: ++t.seq, url, method: details.method, type: details.type, ts: Math.round(details.timeStamp),
      bodyText, size, pageUrl: t.pageUrl, typed: t.typed, interactions: t.interactions,
    });
    if (!made) return;
    t.entries.push(made.entry);
    t.haystacks.set(made.entry.id, made.haystack);
    if (t.entries.length > MAX_PASSIVE_ENTRIES) t.haystacks.delete(t.entries.shift().id);
    maybeNotify(tabId, t).catch((e) => log('[OX-AUTO] notify error', e.message));
    changed(tabId);
  }

  async function onTyped(tabId, msg) {
    await ready;
    if (!enabled) return;
    const t = await getTab(tabId);
    const typed = await newTypedValue(msg, t.typed);
    if (!typed) return;
    t.typed.push(typed);
    if (t.typed.length > MAX_TYPED) t.typed.shift();
    // Keystroke recorders often send before we hear about the value: re-check what already left.
    for (const entry of t.entries) {
      const hits = matchTyped(t.haystacks.get(entry.id), [typed], entry.ts, t.interactions);
      if (hits.length) entry.findings = mergeTypedFindings(entry.findings, hits);
    }
    maybeNotify(tabId, t).catch((e) => log('[OX-AUTO] notify error', e.message));
    changed(tabId);
  }

  // What the content script noticed about a frame: kinds of sensitive fields
  // (never their contents), a cookie banner, Global Privacy Control.
  async function onFrame(tabId, frameId, url, report) {
    await ready;
    if (!enabled) return;
    const t = await getTab(tabId);
    if (noteFrame(t.frames, frameId, url, report)) changed(tabId);
  }

  // The request for `url` (a page) carried Sec-GPC: 1.
  async function onGpc(tabId, url) {
    await ready;
    if (!enabled || isScanning(tabId)) return;
    gpcPages.set(tabId, url);
    const t = await getTab(tabId);
    if (applyGpc(tabId, t)) changed(tabId);
  }

  async function onInteraction(tabId) {
    if (!enabled) return;
    const t = await getTab(tabId);
    t.interactions.push(Date.now());
    if (t.interactions.length > MAX_INTERACTIONS) t.interactions.shift();
  }

  async function setEnabled(on) {
    enabled = !!on;
    await chrome.storage.local.set({ [SETTING]: enabled });
    if (!enabled) {
      // Forget everything background watch collected, including typed values.
      const known = new Set([...tabs.keys()]);
      const all = await chrome.storage.session.get(null).catch(() => ({}));
      for (const key of Object.keys(all)) if (key.startsWith('auto:')) known.add(Number(key.slice(5)));
      for (const tabId of known) {
        forget(tabId);
        chrome.notifications.clear(notificationId(tabId)).catch(() => {});
        onChange(tabId);
      }
    }
    log('[OX-AUTO] background watch', enabled ? 'on' : 'off');
  }

  // What the panel shows for a tab that isn't being fully scanned.
  async function stateFor(tabId) {
    await ready;
    if (!enabled) return null;
    const t = await getTab(tabId);
    return {
      watching: false,
      passive: true,
      pageUrl: t.pageUrl,
      fromStart: t.fromStart,
      typedFields: [...new Set(t.typed.map((x) => x.field))],
      frames: t.frames,
      entries: t.entries,
    };
  }

  // A full scan is taking over this tab: its own data replaces the background
  // view. The frames it hands back let a scan that doesn't reload the page
  // keep the scripts and fields background watch already saw.
  function handOver(tabId) {
    const frames = tabs.get(tabId)?.frames || {};
    forget(tabId);
    return frames;
  }

  return {
    ready,
    isEnabled: () => enabled,
    setEnabled,
    onBeforeRequest,
    onTabUrl,
    onTyped,
    onInteraction,
    onFrame,
    onGpc,
    stateFor,
    forget,
    handOver,
  };
}
