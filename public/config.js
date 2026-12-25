// Runtime frontend endpoints. Vercel serves this static file before app.js.
// Local development stays self-contained; production browser traffic goes to Render.
(() => {
  const local = ['localhost', '127.0.0.1'].includes(location.hostname);
  window.KRIKBUZZ_CONFIG = Object.freeze({
    apiBaseUrl: local ? `${location.protocol}//${location.hostname}:3000` : 'https://accio-jt9d.onrender.com',
    wsBaseUrl: local ? `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.hostname}:3000` : 'wss://accio-jt9d.onrender.com'
  });
})();
