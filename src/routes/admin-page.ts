/**
 * Minimal embedded page. App Bridge (loaded from Shopify's CDN, as required) provides
 * shopify.idToken(); the page calls our API with it. Values are inserted with
 * textContent, never innerHTML, so catalog data cannot inject markup.
 */
export function renderAdminPage(apiKey: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="shopify-api-key" content="${apiKey.replace(/[^\w-]/g, '')}">
  <script src="https://cdn.shopify.com/shopifycloud/app-bridge.js"></script>
  <title>Restock Alerts</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; margin: 0; padding: 24px; background: #f1f1f1; color: #303030; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; margin-bottom: 20px; }
    .card { background: #fff; border-radius: 12px; padding: 16px; box-shadow: 0 1px 0 rgba(0,0,0,.07); }
    .card b { display: block; font-size: 24px; margin-top: 4px; }
    table { width: 100%; border-collapse: collapse; background: #fff; border-radius: 12px; overflow: hidden; }
    th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid #ebebeb; font-size: 13px; }
    h2 { font-size: 15px; margin: 24px 0 8px; }
    button { border: 1px solid #c9c9c9; background: #fff; border-radius: 8px; padding: 4px 10px; cursor: pointer; }
  </style>
</head>
<body>
  <div class="grid" id="stats"></div>
  <h2>Failed jobs (dead-letter)</h2>
  <table><thead><tr><th>Job</th><th>Type</th><th>Attempts</th><th>Last error</th><th></th></tr></thead><tbody id="dead"></tbody></table>
  <h2>Latest subscriptions</h2>
  <table><thead><tr><th>Product</th><th>Variant</th><th>E-mail</th><th>Status</th><th>Date</th></tr></thead><tbody id="recent"></tbody></table>
  <script>
    async function api(path, options = {}) {
      const token = await shopify.idToken();
      const response = await fetch(path, { ...options, headers: { ...(options.headers || {}), Authorization: 'Bearer ' + token } });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return response.json();
    }
    function cell(row, value) { const td = document.createElement('td'); td.textContent = value ?? ''; row.appendChild(td); return td; }
    async function load() {
      const data = await api('/api/overview');
      const stats = document.getElementById('stats');
      stats.replaceChildren();
      const cards = [['Waiting', data.subscriptions.active], ['Notified', data.subscriptions.notified],
        ['Unsubscribed', data.subscriptions.unsubscribed], ['Jobs pending', data.jobs.pending], ['Jobs failed', data.jobs.dead]];
      for (const [label, value] of cards) {
        const card = document.createElement('div'); card.className = 'card'; card.textContent = label;
        const b = document.createElement('b'); b.textContent = value; card.appendChild(b); stats.appendChild(card);
      }
      const dead = document.getElementById('dead'); dead.replaceChildren();
      for (const job of data.deadJobs) {
        const row = document.createElement('tr');
        cell(row, '#' + job.id); cell(row, job.type); cell(row, job.attempts); cell(row, job.lastError);
        const button = document.createElement('button'); button.textContent = 'Retry';
        button.onclick = async () => { await api('/api/jobs/' + job.id + '/retry', { method: 'POST' }); shopify.toast.show('Job queued again'); load(); };
        cell(row, '').appendChild(button); dead.appendChild(row);
      }
      const recent = document.getElementById('recent'); recent.replaceChildren();
      for (const s of data.recent) {
        const row = document.createElement('tr');
        cell(row, s.product); cell(row, s.variant); cell(row, s.email); cell(row, s.status); cell(row, new Date(s.createdAt).toLocaleString());
        recent.appendChild(row);
      }
    }
    load().catch((error) => shopify.toast.show('Could not load data: ' + error.message, { isError: true }));
  </script>
</body>
</html>`;
}
