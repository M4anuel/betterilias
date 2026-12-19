// Register synchronously on every Safari service-worker wakeup.
(() => {
  const companion = SafariCompanion, unibe = SafariUnibe;
  // Browser-cookie sync is the deprecated mode; the default SWITCH login never
  // reads ILIAS cookies, so automatic checks run only in cookie mode.
  const run = async () => {
    try { if (await unibe.mode() === 'legacy') await companion.sync(false); } catch { /* Retry from popup/next activity. */ }
  };
  function trusted(sender) {
    if (sender?.id !== browser.runtime.id) return false;
    if (sender.tab) {
      if (sender.frameId != null && sender.frameId !== 0) return false;
      const url = sender.url || sender.tab.url;
      return companion.origin(url, companion.config.frontendUrl) ? 'app'
        : companion.origin(url, companion.ILIAS) ? 'ilias'
        : companion.origin(url, 'https://login.eduid.ch') ? 'eduid' : false;
    }
    return sender.url?.split(/[?#]/)[0] === browser.runtime.getURL('popup.html') ? 'popup' : false;
  }
  const ALLOWED = {
    popup: ['SAFARI_GET_STATUS', 'SAFARI_SYNC', 'SAFARI_CHECK', 'SAFARI_PREFERENCES', 'SAFARI_LANGUAGE', 'SAFARI_MODE',
      'SAFARI_OPEN_APP', 'SAFARI_LOGIN', ...unibe.TYPES.filter(type => !type.startsWith('EDUID_') && type !== 'UNIBE_OPEN_FROM_PAGE')],
    app: ['SAFARI_PAGE_READY', 'UNIBE_LOGOUT', 'UNIBE_OPEN_FROM_PAGE'],
    ilias: ['SAFARI_PAGE_READY'],
    eduid: ['EDUID_CONTEXT', 'EDUID_CALLBACK']
  };
  browser.runtime.onMessage.addListener((message, sender, reply) => {
    const source = trusted(sender);
    if (!source || !message || typeof message.type !== 'string' || !ALLOWED[source].includes(message.type)) return false;
    const type = message.type;
    const respond = async () => {
      if (unibe.TYPES.includes(type)) return unibe.handle(message, source, sender);
      try {
        if (type === 'SAFARI_GET_STATUS') return { ...companion.publicState(await companion.state()), authMethod: await unibe.mode() };
        if (type === 'SAFARI_SYNC') return await companion.manualSync();
        if (type === 'SAFARI_CHECK') return await companion.sync(false);
        if (type === 'SAFARI_LANGUAGE') return await companion.setLanguage(message.language);
        if (type === 'SAFARI_MODE') {
          const authMethod = message.authMethod === 'legacy' ? 'legacy' : 'unibe';
          await browser.storage.local.set({ authMethod });
          return { authMethod };
        }
        if (type === 'SAFARI_PREFERENCES') {
          const updated = await companion.preferences(message);
          return updated.autoSyncEnabled ? await companion.sync(false) : updated;
        }
        if (type === 'SAFARI_OPEN_APP') return await companion.openApp();
        if (type === 'SAFARI_LOGIN') { await browser.tabs.create({ url: companion.ILIAS + '/' }); return { status: 'login' }; }
        if (type === 'SAFARI_PAGE_READY') {
          if (await unibe.mode() !== 'legacy') {
            // SWITCH mode: ILIAS pages wake nothing; the app gets the verified selection.
            return source === 'app' ? { status: 'unibe', ...await unibe.pageConnection() } : { status: 'unibe' };
          }
          const result = await companion.sync(false), stored = await companion.state();
          return source === 'app' && result.status === 'connected' ? { ...result, sessionId: stored.sessionId } : { status: result.status };
        }
        return { status: 'error' };
      } catch { return { status: 'error' }; }
    };
    void (async () => reply(await respond()))(); return true;
  });
  browser.tabs?.onUpdated?.addListener((_, change, tab) => {
    if (change.status === 'complete' && (companion.origin(tab.url, companion.ILIAS) || companion.origin(tab.url, companion.config.frontendUrl))) void run();
  });
  browser.tabs?.onActivated?.addListener(async info => {
    try { const tab = await browser.tabs.get(info.tabId);
      if (companion.origin(tab.url, companion.ILIAS) || companion.origin(tab.url, companion.config.frontendUrl)) await run();
    } catch { /* Closed/restricted tab. */ }
  });
  browser.alarms?.onAlarm?.addListener(event => { if (event.name === companion.ALARM) void run(); });
  browser.runtime.onInstalled?.addListener(async () => {
    await browser.storage.local.remove?.(['lastSyncSignature', 'syncLeaseUntil', 'syncPending']); await companion.alarm();
  });
  browser.runtime.onStartup?.addListener(async () => { await companion.alarm(); await run(); });
  void companion.alarm();
})();
