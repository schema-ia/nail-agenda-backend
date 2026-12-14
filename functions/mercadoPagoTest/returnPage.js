const {createHash} = require('node:crypto');

const script = `const openerTab = window.opener;
if ((openerTab && !openerTab.closed) || window.history.length === 1) {
  const button = document.getElementById('return');
  button.hidden = false;
  button.addEventListener('click', () => {
    try { openerTab?.focus(); } catch {}
    window.close();
  });
}`;
const scriptHash = createHash('sha256').update(script).digest('base64');

function trustedPlansUrl(configured) {
  if (!configured || typeof configured !== 'string') return null;
  const url = URL.parse(configured);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port ||
      !(url.pathname.endsWith('/planos') || /^#\/planos(?:\?|$)/.test(url.hash))) return null;
  return url.href;
}

function returnPage(response, configuredUrl) {
  response.set({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  // Only the deployment configuration supplies a destination.
  const destination = trustedPlansUrl(configuredUrl);
  if (destination) return response.redirect(303, destination);
  response.set('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${scriptHash}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`);
  return response.type('html').send(`<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Volte para a Schema Agenda</title>
<style>
  :root { color-scheme: light dark; --bg:#f8f6fc; --surface:#fff; --text:#262037; --muted:#554e66; --line:#e6e0f0; --accent:#7043b5; --button:#fff; --soft:#eee4fb; }
  @media (prefers-color-scheme:dark) { :root { --bg:#1a1624; --surface:#262030; --text:#f6efff; --muted:#d4c9e2; --line:#463b56; --accent:#d9b9ff; --button:#29163e; --soft:#3d2a55; } }
  * { box-sizing:border-box; }
  body { margin:0; min-height:100vh; min-height:100svh; display:grid; place-items:center; padding:20px; background:var(--bg); color:var(--text); font:1rem/1.55 system-ui,sans-serif; }
  main { width:min(100%,30rem); background:var(--surface); border:1px solid var(--line); border-radius:24px; padding:clamp(22px,6vw,36px); }
  .brand { display:inline-flex; align-items:center; gap:10px; font-weight:700; }
  .mark { display:grid; place-items:center; width:38px; height:38px; border-radius:12px; background:var(--soft); color:var(--accent); font-size:1.2rem; }
  h1 { font-size:clamp(1.45rem,4vw,1.9rem); line-height:1.2; margin:24px 0 10px; }
  p { color:var(--muted); margin:0 0 12px; }
  p:last-of-type { margin-bottom:0; }
  button { display:block; width:100%; margin-top:24px; padding:12px 18px; min-height:48px; border:0; border-radius:24px; background:var(--accent); color:var(--button); font:inherit; font-weight:700; cursor:pointer; }
  button[hidden] { display:none; }
  button:focus-visible { outline:3px solid var(--accent); outline-offset:4px; }
</style>
</head>
<body><main>
  <div class="brand"><span class="mark" aria-hidden="true">S</span>Schema Agenda</div>
  <h1>Volte para a Schema Agenda</h1>
  <p>Na aba do aplicativo, acompanhe a situação da sua assinatura em <strong>Meu plano</strong>.</p>
  <p>Se a confirmação ainda estiver em processamento, aguarde um instante e consulte novamente.</p>
  <button id="return" type="button" hidden>Voltar ao aplicativo</button>
</main><script>${script}</script></body>
</html>`);
}

module.exports = {returnPage, trustedPlansUrl};
