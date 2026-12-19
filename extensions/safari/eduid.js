// On the real SWITCH origin, read only the native callback form that SWITCH
// posts back after login; never login fields. Only in the tab this extension
// opened for its own pending login.
(() => {
  if (window.top !== window || window.location.origin !== 'https://login.eduid.ch') return;
  const CALLBACK = 'ch.unibe.campusapp://campusapp.unibe.ch';
  let expected; // undefined: not known yet; null: not our flow; string: our state
  let taken = false;
  const ready = browser.runtime.sendMessage({ type: 'EDUID_CONTEXT' })
    .then(reply => { expected = reply?.success && typeof reply.data?.state === 'string' ? reply.data.state : null; },
      () => { expected = null; });

  function parameters(form) {
    if (!(form instanceof HTMLFormElement) || (form.getAttribute('method') || '').toLowerCase() !== 'post') return null;
    if ((form.getAttribute('action') || '').replace(/\/+$/, '') !== CALLBACK) return null;
    const inputs = [...form.querySelectorAll('input')];
    if (!inputs.length || inputs.length > 16 || inputs.some(input => input.type !== 'hidden' || !input.name)) return null;
    const names = inputs.map(input => input.name);
    if (new Set(names).size !== names.length) return null;
    const params = new URLSearchParams(inputs.map(input => [input.name, input.value]));
    return params.get('state') && (params.get('code') || params.has('error')) ? params : null;
  }
  function capture() {
    if (taken || expected === null) return;
    for (const form of document.forms) {
      const params = parameters(form);
      if (!params || (expected !== undefined && params.get('state') !== expected)) continue;
      // Detach the form before the page submits it to the custom scheme: Safari
      // would otherwise show an error or hand the one-time code to another app.
      // MutationObserver callbacks run before the page's own submit script.
      const parent = form.parentNode, next = form.nextSibling;
      form.remove(); taken = true; observer.disconnect();
      void (async () => {
        await ready;
        if (expected !== params.get('state')) {
          // Not this extension's login: restore the page's own behaviour.
          taken = false; parent?.insertBefore(form, next); form.submit(); return;
        }
        try { await browser.runtime.sendMessage({ type: 'EDUID_CALLBACK', callback: CALLBACK + '?' + params }); }
        catch { /* The popup offers a new sign-in. */ }
      })();
      return;
    }
  }
  const observer = new MutationObserver(capture);
  observer.observe(document, { childList: true, subtree: true });
  window.addEventListener('submit', event => {
    if (parameters(event.target)) { event.preventDefault(); event.stopImmediatePropagation(); capture(); }
  }, true);
  document.addEventListener('DOMContentLoaded', capture, { once: true });
  void ready.then(capture);
  capture();
})();
