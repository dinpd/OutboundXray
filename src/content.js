// OutboundXray content script: notices what you type so the service worker can tell
// you when that text (or a hashed copy of it) leaves the page.
//
// Privacy rules enforced here:
// - Does nothing unless OutboundXray is watching this tab: a scan you started,
//   or background watch, if you turned it on.
// - Never reads the value of password, one-time-code or payment-card fields.
//   It only notes which KINDS of those fields this frame has (never what is in
//   them), and the hosts its scripts come from, so the panel can warn when
//   other companies' scripts share the frame.
// - On the top page it notes when a known cookie banner is shown and when it
//   goes away (never which choice you made), and whether the browser sends
//   Global Privacy Control.
// - Values go only to OutboundXray's own service worker, in memory, and are dropped
//   when watching stops. Nothing is written to disk or sent anywhere else.
(() => {
  if (globalThis.__outboundXrayContent) return;
  globalThis.__outboundXrayContent = true;

  const MIN_LEN = 4;
  const MAX_LEN = 200;
  const DEBOUNCE_MS = 300;
  const SKIP_TYPES = new Set([
    'password', 'hidden', 'checkbox', 'radio', 'file', 'submit', 'button',
    'reset', 'image', 'range', 'color',
  ]);
  const SKIP_AUTOCOMPLETE = /\bcc-|current-password|new-password|one-time-code/i;

  const CHECK_DELAY_MS = 500;
  const PASSWORD_FIELDS = 'input[type="password" i]';
  const AUTOCOMPLETE_KINDS = [
    ['password', /(^|\s)(current|new)-password(\s|$)/i],
    // Only the number and security code: a name or expiry field alone (often next to a
    // payment provider's card frame) is not what a thief wants.
    ['card', /(^|\s)cc-(number|csc)(\s|$)/i],
    ['otp', /(^|\s)one-time-code(\s|$)/i],
  ];

  // Cookie banners of common consent tools. Each selector names the banner itself,
  // which is hidden or removed once you answer it.
  const BANNERS = [
    '#onetrust-banner-sdk',                   // OneTrust
    '#CybotCookiebotDialog',                  // Cookiebot
    '#didomi-notice', '#didomi-popup',        // Didomi
    '#qc-cmp2-ui',                            // Quantcast Choice
    '#truste-consent-track', '.truste_box_overlay', // TrustArc
    'div[id^="sp_message_container_"]',       // Sourcepoint
    '#usercentrics-cmp-ui',                   // Usercentrics
    '.osano-cm-dialog', '.cc-window',         // Osano, cookieconsent
    '.cky-consent-container',                 // CookieYes
    '#cookie-law-info-bar',                   // CookieYes (older)
    '.cmplz-cookiebanner',                    // Complianz
    '#iubenda-cs-banner',                     // iubenda
    '#cookie-notice',                         // Cookie Notice
    '#BorlabsCookieBox',                      // Borlabs
    '#cmpbox',                                // consentmanager
    '.fc-consent-root',                       // Google Funding Choices
    '#hs-eu-cookie-confirmation',             // HubSpot
  ].join(',');
  const IS_TOP = window === window.top;
  const BANNER_POLL_MS = 500;
  const BANNER_WAIT_MS = 30_000; // keep looking this long; later banners are still caught on page changes

  let watched = false;
  let watchedAt = 0;
  let lastReport = '';  // what the service worker was last told, so it hears only changes
  let checkTimer = null;
  let pollTimer = null;
  let observer = null;
  // Times of the cookie banner on this page: first shown, last seen showing,
  // last clicked inside, and when it went away (answered).
  const banner = { shownAt: 0, seenAt: 0, clickedAt: 0, answeredAt: 0 };
  const timers = new WeakMap();

  function send(msg) {
    try {
      chrome.runtime.sendMessage(msg).catch(() => {});
    } catch {
      // Extension was reloaded or removed; this script is orphaned.
    }
  }

  function eligible(el) {
    if (el instanceof HTMLTextAreaElement) return true;
    if (!(el instanceof HTMLInputElement)) return false;
    return !SKIP_TYPES.has(el.type) && !SKIP_AUTOCOMPLETE.test(el.autocomplete || '');
  }

  function fieldLabel(el) {
    const label =
      el.getAttribute('aria-label') ||
      el.labels?.[0]?.textContent ||
      el.placeholder ||
      el.name ||
      el.id ||
      (el.type && el.type !== 'text' ? el.type : '') ||
      'a text field';
    return label.replace(/\s+/g, ' ').trim().slice(0, 60);
  }

  function onInput(event) {
    if (!watched) return;
    const el = event.composedPath?.()[0] || event.target;
    if (!eligible(el)) return;
    clearTimeout(timers.get(el));
    timers.set(el, setTimeout(() => {
      const value = (el.value || '').trim();
      if (value.length >= MIN_LEN && value.length <= MAX_LEN) {
        send({ kind: 'typed', value, field: fieldLabel(el) });
      }
    }, DEBOUNCE_MS));
  }

  // "Interactions" are moments you deliberately sent something: pressing a
  // button, pressing Enter or submitting a form. Data that leaves before one is
  // flagged as "sent before you pressed any button".
  function onClick(event) {
    if (!watched) return;
    const el = event.composedPath?.()[0] || event.target;
    if (banner.shownAt && !banner.answeredAt && el instanceof Element && el.closest(BANNERS)) banner.clickedAt = Date.now();
    if (el instanceof Element && el.closest('button, [role="button"], input[type="submit"], input[type="button"], a')) {
      send({ kind: 'interaction' });
    }
  }

  function onKeydown(event) {
    if (watched && event.key === 'Enter') send({ kind: 'interaction' });
  }

  function onSubmit() {
    if (watched) send({ kind: 'interaction' });
  }

  document.addEventListener('input', onInput, true);
  document.addEventListener('change', onInput, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKeydown, true);
  document.addEventListener('submit', onSubmit, true);

  // Which kinds of sensitive fields this frame has. Reads attributes only, never `.value`.
  function sensitiveKinds() {
    const kinds = new Set();
    if (document.querySelector(PASSWORD_FIELDS)) kinds.add('password');
    for (const el of document.querySelectorAll('[autocomplete]')) {
      const value = el.getAttribute('autocomplete') || '';
      for (const [kind, pattern] of AUTOCOMPLETE_KINDS) if (pattern.test(value)) kinds.add(kind);
    }
    return [...kinds].sort();
  }

  function bannerShowing() {
    for (const el of document.querySelectorAll(BANNERS)) {
      const box = el.getBoundingClientRect();
      if (box.width * box.height > 0 && el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return true;
    }
    return false;
  }

  // Once it goes away, the answer is dated to your last click inside it (its
  // fade-out can take a while) or, for banners whose buttons sit in their own
  // frame, the last time it was seen showing. Either way, requests sent after
  // you answered are never blamed on a slow check.
  function checkBanner() {
    if (!IS_TOP || banner.answeredAt) return;
    const now = Date.now();
    if (bannerShowing()) {
      banner.shownAt ||= now;
      banner.seenAt = now;
    } else if (banner.shownAt) {
      banner.answeredAt = banner.clickedAt || banner.seenAt;
    }
  }

  // Where this frame's password fields would be sent, if that is an http:
  // address (the form's action, or the page itself when there is no form).
  function httpTargets() {
    const targets = new Set();
    for (const el of document.querySelectorAll(PASSWORD_FIELDS)) {
      const target = el.form?.action || location.href;
      if (/^http:/i.test(target)) targets.add(target);
    }
    return [...targets].slice(0, 5);
  }

  // Hosts of the scripts that actually ran in this frame. chrome.webRequest
  // sees most of them, but not those Chrome serves from its in-memory cache,
  // which is what happens on the next page of the same site (often the login
  // page). Only scripts that fired `load` count: one blocked by the page's CSP
  // or an ad blocker is still in the page but never ran. Collected from the
  // start (this script runs at document_start), even before watching is on.
  const loadedScriptHosts = new Set();
  document.addEventListener('load', (event) => {
    const el = event.target;
    if (!(el instanceof HTMLScriptElement) || !el.src || loadedScriptHosts.size >= 200) return;
    try {
      const u = new URL(el.src);
      if (!/^https?:$/.test(u.protocol) || loadedScriptHosts.has(u.hostname)) return;
      loadedScriptHosts.add(u.hostname);
      scheduleCheck();
    } catch { /* not a URL */ }
  }, true); // load doesn't bubble, but it can be caught on the way down

  function report() {
    checkBanner();
    const out = { fields: sensitiveKinds() };
    if (loadedScriptHosts.size) out.scripts = [...loadedScriptHosts];
    const insecure = httpTargets();
    if (insecure.length) out.httpTargets = insecure;
    if (navigator.globalPrivacyControl === true) out.gpc = true;
    if (banner.shownAt) out.banner = { shownAt: banner.shownAt, answeredAt: banner.answeredAt || null };
    return out;
  }

  function checkPage() {
    checkTimer = null;
    if (!watched) return;
    const now = report();
    const key = JSON.stringify(now);
    if (key === lastReport) return;
    lastReport = key;
    send({ kind: 'frame', report: now });
  }

  // Login and checkout forms are often added after the page loads, so look
  // again when the page changes, at most every CHECK_DELAY_MS.
  function scheduleCheck() {
    if (watched && !checkTimer) checkTimer = setTimeout(checkPage, CHECK_DELAY_MS);
  }

  // Banners often appear or go away by a style change, which the observer
  // doesn't see, so the top page also looks every BANNER_POLL_MS while one is
  // showing, and for the first BANNER_WAIT_MS.
  function pollBanner() {
    const looking = !banner.answeredAt && (banner.shownAt || Date.now() - watchedAt < BANNER_WAIT_MS);
    if (watched && IS_TOP && looking) checkPage(); else stopPolling();
  }

  function stopPolling() {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  // Turning watching on re-sends the current answer: the worker may have lost it.
  function setWatched(on) {
    watched = on;
    lastReport = '';
    clearTimeout(checkTimer);
    checkTimer = null;
    stopPolling();
    if (on) {
      watchedAt = Date.now();
      observer ||= new MutationObserver(scheduleCheck);
      observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['type', 'autocomplete'] });
      checkPage();
      if (IS_TOP) pollTimer = setInterval(pollBanner, BANNER_POLL_MS);
    } else {
      observer?.disconnect();
    }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.kind === 'watch') setWatched(!!msg.watched);
  });

  try {
    chrome.runtime.sendMessage({ kind: 'hello' })
      .then((res) => setWatched(!!res?.watched))
      .catch(() => {});
  } catch {
    // Orphaned script.
  }
})();
