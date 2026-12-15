(() => {
  'use strict';
  const ports = [51892, 51893];
  const healthTimeout = 24000;
  let selected = '', pending = null, lastHealth = null;

  async function probe(base) {
    const response = await fetch(base + '/health', {
      method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(healthTimeout)
    });
    const health = await response.json();
    if (!response.ok || health.ok !== true || health.service !== 'Greenloop Read-Only Device Reader' || health.mode !== 'read-only') {
      throw new Error('Unexpected local service.');
    }
    return { base, health };
  }

  async function discover(forceHealth = false) {
    if (pending) return pending;
    if (selected && (!forceHealth || Date.now() - (lastHealth?.at || 0) < 1500)) return selected;
    const choices = selected ? [selected] : ports.map(port => 'http://127.0.0.1:' + port);
    pending = Promise.any(choices.map(probe)).then(({ base, health }) => {
      selected = base;
      lastHealth = { health, at: Date.now() };
      return base;
    }).catch(() => {
      throw new Error('Greenloop Cable Reader is not responding on its supported local ports.');
    });
    try { return await pending; } finally { pending = null; }
  }

  async function request(path, options = {}) {
    const single = /^\/(?:health|v1\/device|v1\/details(?:\/probe|\/advanced)?)(?:\?refresh=1)?$/;
    const batch = /^\/v1\/devices(?:\?target=(?:ios|android):[A-Za-z0-9._-]{1,128})?$/;
    if (!single.test(path) && !batch.test(path)) throw new Error('Unsupported reader path.');
    const { timeoutMs, ...fetchOptions } = options;
    if (path === '/health') {
      try {
        await discover(true);
      } catch (error) {
        // A closed or moved local port can be rediscovered on the next check.
        selected = '';
        lastHealth = null;
        throw error;
      }
      return new Response(JSON.stringify(lastHealth.health), { headers: { 'Content-Type':'application/json' } });
    }
    const base = await discover();
    try {
      const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : fetchOptions.signal;
      return await fetch(base + path, { ...fetchOptions, signal, method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store' });
    } catch (error) {
      if (selected === base && error?.name !== 'TimeoutError' && error?.name !== 'AbortError') {
        selected = '';
        lastHealth = null;
      }
      throw error;
    }
  }

  window.GREENLOOP_READER_CONNECTION = Object.freeze({ fetch: request });
})();
