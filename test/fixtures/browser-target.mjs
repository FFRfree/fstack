import http from 'node:http';

function sendHtml(res, html, status = 200) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

function sendJson(res, data, status = 200, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

const SPA_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Order Console SPA</title>
</head>
<body>
  <div id="root"></div>
  <script>
    console.warn('[OrderSPA] Legacy telemetry adapter initialized (v1 deprecated)');
    const state = {
      hydrated: false,
      filter: '',
      sku: 'widget-pro',
      qty: '1',
      statusMsg: '',
      statusKind: '',
      orders: [
        { id: 'ORD-101', sku: 'widget-basic', qty: 3, status: 'shipped' },
        { id: 'ORD-102', sku: 'widget-pro', qty: 1, status: 'pending' },
      ],
    };

    function render() {
      const root = document.getElementById('root');
      if (!state.hydrated) {
        root.innerHTML = '<p>Booting SPA...</p>';
        return;
      }
      const filtered = state.orders.filter((o) =>
        !state.filter || o.sku.includes(state.filter.toLowerCase()) || o.id.toLowerCase().includes(state.filter.toLowerCase())
      );

      root.innerHTML = \`
        <div class="card" data-testid="order-app">
          <h1>Order Console SPA</h1>
          <div>
            <label>Filter Orders:
              <input id="filter-input" placeholder="Filter by SKU or ID" value="\${state.filter}" />
            </label>
          </div>
          <form id="create-form">
            <label>SKU:
              <select id="sku-select">
                <option value="widget-pro" \${state.sku === 'widget-pro' ? 'selected' : ''}>widget-pro</option>
                <option value="widget-basic" \${state.sku === 'widget-basic' ? 'selected' : ''}>widget-basic</option>
              </select>
            </label>
            <label>Qty:
              <input id="qty-input" type="number" placeholder="Quantity" value="\${state.qty}" />
            </label>
            <button type="submit">Create Order</button>
          </form>
          \${state.statusMsg ? \`<div role="alert" class="\${state.statusKind}">\${state.statusMsg}</div>\` : ''}
          <table data-testid="orders-table">
            <thead><tr><th>ID</th><th>SKU</th><th>Qty</th><th>Status</th></tr></thead>
            <tbody>
              \${filtered.map((o) => \`<tr><td>\${o.id}</td><td>\${o.sku}</td><td>\${o.qty}</td><td>\${o.status}</td></tr>\`).join('')}
            </tbody>
          </table>
        </div>
      \`;

      const filterEl = document.getElementById('filter-input');
      filterEl.addEventListener('input', (e) => {
        state.filter = e.target.value;
        render();
        const next = document.getElementById('filter-input');
        next.focus();
        next.setSelectionRange(next.value.length, next.value.length);
      });

      document.getElementById('sku-select').addEventListener('change', (e) => {
        state.sku = e.target.value;
      });

      document.getElementById('qty-input').addEventListener('input', (e) => {
        state.qty = e.target.value;
      });

      document.getElementById('create-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const qtyNum = Number(state.qty);
        if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
          console.error('[OrderSPA] ValidationError: quantity must be > 0, got', state.qty);
          state.statusKind = 'err';
          state.statusMsg = 'Invalid quantity';
          render();
          return;
        }
        try {
          const resp = await fetch('/api/orders', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sku: state.sku, qty: qtyNum }),
          });
          const data = await resp.json();
          if (!resp.ok) {
            console.error('[OrderSPA] API failure', resp.status, data.error);
            state.statusKind = 'err';
            state.statusMsg = \`Order failed (\${resp.status}): \${data.error} (ETA: \${data.restockEta || 'unknown'})\`;
          } else {
            state.orders.push(data.order);
            state.statusKind = 'ok';
            state.statusMsg = \`Created \${data.order.id}\`;
          }
        } catch (err) {
          console.error('[OrderSPA] Network error', err);
          state.statusKind = 'err';
          state.statusMsg = 'Network error';
        }
        render();
      });
    }

    render();
    setTimeout(() => {
      state.hydrated = true;
      fetch('/api/telemetry/init').catch(() => {});
      render();
    }, 250);
  </script>
</body>
</html>`;

const DOM_FRAME_HTML = `<!doctype html>
<html><body>
  <h3>Embedded Frame Panel</h3>
  <button id="reveal-frame-btn">Reveal Frame Token</button>
  <div id="frame-secret" aria-live="polite">locked</div>
  <script>
    document.getElementById('reveal-frame-btn').addEventListener('click', () => {
      document.getElementById('frame-secret').textContent = 'IFRAME-TOKEN-9941';
    });
  </script>
</body></html>`;

const DOM_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Complex DOM Lab</title></head>
<body>
  <main>
    <h1>Complex DOM Lab</h1>
    <div id="nested-host"></div>

    <section aria-label="Shadow Zone">
      <h2>Shadow DOM Widget</h2>
      <vault-widget></vault-widget>
    </section>

    <section aria-label="Iframe Zone">
      <h2>Iframe Zone</h2>
      <iframe id="inner-frame" title="Security Frame" src="/frame" width="420" height="140"></iframe>
    </section>

    <section aria-label="Large Table Zone">
      <h2>Large Inventory Table (150 rows)</h2>
      <table>
        <thead><tr><th>Row</th><th>Code</th><th>Action</th></tr></thead>
        <tbody id="big-tbody"></tbody>
      </table>
    </section>

    <dialog id="row-modal" aria-label="Row Details">
      <h3 id="modal-title">Row Details</h3>
      <p id="modal-body"></p>
      <button id="close-modal">Close Modal</button>
    </dialog>
  </main>

  <script>
    let cur = document.getElementById('nested-host');
    for (let i = 0; i < 30; i++) {
      const d = document.createElement('div');
      d.className = 'wrap-' + i;
      cur.appendChild(d);
      cur = d;
    }
    const deepBtn = document.createElement('button');
    deepBtn.textContent = 'Deep Nested Ping';
    deepBtn.addEventListener('click', () => {
      deepBtn.textContent = 'Deep Nested Ping (OK)';
    });
    cur.appendChild(deepBtn);

    class VaultWidget extends HTMLElement {
      constructor() {
        super();
        const shadow = this.attachShadow({ mode: 'open' });
        shadow.innerHTML = \`
          <div>
            <input id="shadow-pin" placeholder="Enter PIN" />
            <button id="shadow-unlock">Unlock Vault</button>
            <span id="shadow-result">sealed</span>
          </div>
        \`;
        shadow.getElementById('shadow-unlock').addEventListener('click', () => {
          const pin = shadow.getElementById('shadow-pin').value;
          shadow.getElementById('shadow-result').textContent =
            pin === '4242' ? 'SHADOW-VAULT-OPEN-773' : 'INVALID-PIN';
        });
      }
    }
    customElements.define('vault-widget', VaultWidget);

    const tbody = document.getElementById('big-tbody');
    const modal = document.getElementById('row-modal');
    document.getElementById('close-modal').addEventListener('click', () => modal.close());

    for (let i = 1; i <= 150; i++) {
      const tr = document.createElement('tr');
      const code = i === 137 ? 'SECRET-ROW-137-OMEGA' : 'ITEM-' + String(i).padStart(3, '0');
      tr.innerHTML = \`<td>#\${i}</td><td>\${code}</td><td><button data-row="\${i}">Inspect #\${i}</button></td>\`;
      tr.querySelector('button').addEventListener('click', () => {
        document.getElementById('modal-title').textContent = \`Modal for Row #\${i}\`;
        document.getElementById('modal-body').textContent = \`Verified code: \${code}\`;
        modal.showModal();
      });
      tbody.appendChild(tr);
    }
  </script>
</body>
</html>`;

const NET_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Network Inspector Lab</title></head>
<body>
  <main>
    <h1>Network Inspector Lab</h1>
    <div id="items-box">loading items...</div>
    <div id="config-box">loading config...</div>
    <button id="telemetry-btn">Send Telemetry</button>
    <div id="telemetry-status">idle</div>
  </main>
  <script>
    async function boot() {
      const itemsRes = await fetch('/api/v1/items?env=prod', {
        headers: { 'X-Client-Token': 'cli-alpha-99' }
      });
      const itemsData = await itemsRes.json();
      document.getElementById('items-box').textContent =
        'Items: ' + itemsData.items.map((x) => x.name).join(', ');

      const cfgRes = await fetch('/api/v1/secret-config', {
        headers: { 'X-Trace-Id': 'trace-boot-01' }
      });
      const cfgData = await cfgRes.json();
      document.getElementById('config-box').textContent = cfgRes.ok
        ? 'Config unlocked: ' + cfgData.featureFlag + ' / ' + cfgData.secretCode
        : 'Config locked (' + cfgRes.status + '): ' + cfgData.error;
    }

    document.getElementById('telemetry-btn').addEventListener('click', async () => {
      const res = await fetch('/api/v1/telemetry', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telemetry-Key': 'tkey-2026-xyz',
        },
        body: JSON.stringify({ event: 'manual_probe', count: 42, tags: ['playwright', 'fstack'] }),
      });
      const data = await res.json();
      document.getElementById('telemetry-status').textContent = 'Telemetry ack: ' + data.ackId;
    });

    boot();
  </script>
</body>
</html>`;

function createSpaServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/') return sendHtml(res, SPA_HTML);
    if (req.method === 'GET' && url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (req.method === 'GET' && url.pathname === '/api/telemetry/init') {
      return sendJson(res, { error: 'TELEMETRY_DISABLED' }, 503);
    }
    if (req.method === 'POST' && url.pathname === '/api/orders') {
      const raw = await readBody(req);
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch {}
      if (body.sku === 'widget-pro') {
        return sendJson(res, { error: 'SKU_OUT_OF_STOCK', restockEta: '2026-12-20' }, 422);
      }
      return sendJson(res, {
        order: { id: 'ORD-103', sku: body.sku || 'widget-basic', qty: Number(body.qty) || 1, status: 'confirmed' },
      }, 201);
    }
    sendJson(res, { error: 'Not found' }, 404);
  });
}

function createDomServer() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/') return sendHtml(res, DOM_HTML);
    if (req.method === 'GET' && url.pathname === '/frame') return sendHtml(res, DOM_FRAME_HTML);
    if (req.method === 'GET' && url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    sendJson(res, { error: 'Not found' }, 404);
  });
}

function createNetServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/') return sendHtml(res, NET_HTML);
    if (req.method === 'GET' && url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (req.method === 'GET' && url.pathname === '/api/v1/items') {
      return sendJson(res, {
        env: url.searchParams.get('env'),
        seenClientToken: req.headers['x-client-token'] || null,
        items: [
          { id: 1, name: 'gateway-core', latencyMs: 14 },
          { id: 2, name: 'session-sync', latencyMs: 28 },
        ],
      }, 200, { 'X-Backend-Node': 'node-west-7' });
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/secret-config') {
      return sendJson(res, { error: 'FORBIDDEN_ADMIN_ONLY' }, 403);
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/telemetry') {
      const raw = await readBody(req);
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch {}
      return sendJson(res, {
        ackId: 'ACK-8821',
        receivedEvent: parsed?.event || null,
        receivedHeader: req.headers['x-telemetry-key'] || null,
      }, 202);
    }
    sendJson(res, { error: 'Not found' }, 404);
  });
}

function listenEphemeral(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

/**
 * Start ephemeral localhost testbeds for browser evals on OS-assigned ports.
 */
export async function startBrowserEvalFixtures() {
  const spaServer = createSpaServer();
  const domServer = createDomServer();
  const netServer = createNetServer();
  const [spa, dom, net] = await Promise.all([
    listenEphemeral(spaServer),
    listenEphemeral(domServer),
    listenEphemeral(netServer),
  ]);
  return {
    urls: { spa, dom, net },
    async close() {
      await Promise.all([
        new Promise((r) => spaServer.close(r)),
        new Promise((r) => domServer.close(r)),
        new Promise((r) => netServer.close(r)),
      ]);
    },
  };
}
