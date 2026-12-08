(() => {
  const edition = '0-6';
  const workbenchPath = '/ai-shop-cross-country';
  const { origin, pathname, protocol, hostname, port } = location;
  const allowed = origin === 'https://allinone.uban360.com' ||
    (protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(hostname) && port === '3012');
  if (!allowed || ![workbenchPath, workbenchPath + '/'].includes(pathname)) return;

  const runtime = chrome.runtime;
  const markerBinding = Symbol.for('pagelens.crossBorder.platformAccountMarker');
  if (globalThis[markerBinding] === runtime) return;

  const currentDocument = document;
  const current = () => document === currentDocument && location.origin === origin && location.pathname === pathname;
  function identify() {
    const values = document.cookie.split(';').map(item => item.trim()).filter(item => item.startsWith('identify='));
    if (!values.length) return '0';
    return values.length === 1 && /^identify=[01]$/u.test(values[0]) ? values[0].slice(-1) : null;
  }
  function id(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return '';
    const text = String(value);
    return text === '*' ? '' : text;
  }
  async function readScope() {
    const mode = identify();
    if (!current() || !mode) return null;
    try {
      const response = await fetch('/aipaas-cgw/baas-authlink-facade/user/getUserInfo', {
        credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000),
      });
      if (response.status !== 200 || response.redirected) return null;
      const data = await response.json();
      if (!current() || identify() !== mode || data?.success === false ||
          !['0', '200'].includes(String(data?.code))) return null;
      const userId = id(data.data?.uid ?? data.data?.userId);
      const tenantId = mode === '0' ? '0' : id(data.data?.orgCode);
      if (!userId || !tenantId || (mode === '1' && tenantId === '0')) return null;
      return { userId, tenantId, identify: mode, edition };
    } catch {
      return null;
    }
  }

  runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== runtime.id || message?.type !== 'pl.crossBorder.platform-account-scope' ||
        message.origin !== origin || message.pathname !== pathname) return false;
    void readScope().then(respond, () => respond(null));
    return true;
  });

  globalThis[markerBinding] = runtime;

  const marker = document.querySelector('meta[name="pagelens-cross-border-extension"]') ?? document.createElement('meta');
  marker.name = 'pagelens-cross-border-extension';
  marker.content = runtime.id;
  if (!marker.isConnected) document.head.append(marker);
})();
