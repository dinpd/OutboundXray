// OutboundXray content script: notices what you type so the service worker can tell
// you when that text (or a hashed copy of it) leaves the page.
//
// Privacy rules enforced here:
// - Does nothing unless OutboundXray is watching this tab: a scan you started,
//   or background watch, if you turned it on.
// - Never reads the value of password, one-time-code or payment-card fields.
//   It only notes which KINDS of those fields this frame has (never what is in
//   them), so the panel can warn when other companies' scripts share the frame.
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

  let watched = false;
  let lastKinds = '';   // what the service worker was last told, so it hears only changes
  let checkTimer = null;
  let observer = null;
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

  function checkSensitive() {
    checkTimer = null;
    if (!watched) return;
    const kinds = sensitiveKinds();
    const key = kinds.join();
    if (key === lastKinds) return;
    lastKinds = key;
    send({ kind: 'sensitive', fields: kinds });
  }

  // Login and checkout forms are often added after the page loads, so look
  // again when the page changes, at most every CHECK_DELAY_MS.
  function scheduleCheck() {
    if (watched && !checkTimer) checkTimer = setTimeout(checkSensitive, CHECK_DELAY_MS);
  }

  // Turning watching on re-sends the current answer: the worker may have lost it.
  function setWatched(on) {
    watched = on;
    lastKinds = '';
    clearTimeout(checkTimer);
    checkTimer = null;
    if (on) {
      observer ||= new MutationObserver(scheduleCheck);
      observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['type', 'autocomplete'] });
      checkSensitive();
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
