const state = { tab: 'overview', selectedSession: null };

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtNum(n) {
  const v = Number(n ?? 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
}

function fmtTime(ts) {
  if (!ts) return '–';
  return new Date(Number(ts)).toLocaleString(undefined, { hour12: false });
}

async function api(path) {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function renderOverview() {
  const el = document.getElementById('tab-overview');
  const data = await api('/api/overview?days=14');
  const cpr = data.cpr;
  const sess = data.sessions;
  document.getElementById('top-meta').textContent = `Sessions: ${sess.total_sessions || 0} · Backends: ${data.config.backends.length}`;

  const cprCards = cpr.available && cpr.totals
    ? `
      <div class="card"><h3>Router Turns (14d)</h3><div class="stat">${fmtNum(cpr.totals.turns)}</div><div class="sub">ok ${cpr.totals.ok ?? 0} / err ${cpr.totals.errors ?? 0}</div></div>
      <div class="card"><h3>Router Tokens</h3><div class="stat">${fmtNum((cpr.totals.prompt_tokens ?? 0) + (cpr.totals.completion_tokens ?? 0))}</div><div class="sub">in ${fmtNum(cpr.totals.prompt_tokens)} · out ${fmtNum(cpr.totals.completion_tokens)} · cache ${fmtNum(cpr.totals.cache_tokens)}</div></div>
      <div class="card"><h3>Avg Latency</h3><div class="stat">${cpr.totals.avg_ms ? `${Math.round(cpr.totals.avg_ms)}ms` : '–'}</div></div>
    `
    : '<div class="card"><h3>CPR Router</h3><div class="sub">No cpr.db data yet</div></div>';

  const sessCard = sess.available && sess.stats
    ? `<div class="card"><h3>Session Ledger</h3><div class="stat">${sess.total_sessions}</div><div class="sub">14d turns: ${fmtNum(sess.stats.totals.turns)} · out ${fmtNum(sess.stats.totals.completion_tokens)}</div></div>`
    : '<div class="card"><h3>Session Ledger</h3><div class="sub">sessions.db unavailable</div></div>';

  const backendsRows = (cpr.by_backend || []).map((b) => `
    <tr><td class="mono">${esc(b.backend)}</td><td>${b.turns}</td><td>${fmtNum(b.prompt_tokens)}</td><td>${fmtNum(b.completion_tokens)}</td><td>${fmtNum(b.cache_tokens)}</td></tr>
  `).join('');

  el.innerHTML = `
    <div class="grid">${cprCards}${sessCard}</div>
    ${backendsRows ? `<h3>Router Backends (14d)</h3><table><thead><tr><th>Backend</th><th>Turns</th><th>Input</th><th>Output</th><th>Cache</th></tr></thead><tbody>${backendsRows}</tbody></table>` : ''}
  `;
}

async function loadSessionDetail(id) {
  state.selectedSession = id;
  const detailEl = document.getElementById('session-detail');
  detailEl.innerHTML = '<div class="card">Loading…</div>';
  const data = await api(`/api/sessions/${encodeURIComponent(id)}?turns=30`);
  const turnsHtml = (data.turns || []).map((t) => {
    const msgs = (t.messages || []).map((m) => {
      const txt = (m.parts || []).filter((p) => p.text).map((p) => p.text).join('\n');
      return `<div class="msg"><span class="role">${esc(m.role)}:</span>${esc(txt)}</div>`;
    }).join('');
    return `<div class="turn-box"><div class="sub mono">Turn ${t.seq} · ${esc(fmtTime(t.ts))} · ${esc(t.model || '')} · ${esc(t.status)}</div>${msgs}</div>`;
  }).join('');
  detailEl.innerHTML = `
    <div class="card" style="margin-bottom:0.8rem">
      <div><strong>${esc(data.session.title || data.session.id)}</strong></div>
      <div class="sub mono">${esc(data.session.id)} · ${esc(data.session.tenant)} · ${data.total_turns} turns</div>
    </div>
    ${turnsHtml || '<div class="card">No text messages</div>'}
  `;
}

async function renderSessions(query = '') {
  const el = document.getElementById('tab-sessions');
  if (!el.dataset.init) {
    el.dataset.init = '1';
    el.innerHTML = `
      <div class="toolbar">
        <input type="text" id="sess-q" placeholder="Search sessions (≥3 chars FTS, <3 chars LIKE)..." />
        <button class="btn" id="sess-search-btn">Search</button>
        <button class="btn" id="sess-reset-btn">Recent</button>
      </div>
      <div class="split">
        <div class="sess-list" id="session-list"></div>
        <div id="session-detail"><div class="card">Select a session</div></div>
      </div>
    `;
    document.getElementById('sess-search-btn').onclick = () => renderSessions(document.getElementById('sess-q').value.trim());
    document.getElementById('sess-reset-btn').onclick = () => {
      document.getElementById('sess-q').value = '';
      renderSessions('');
    };
  }
  const listEl = document.getElementById('session-list');
  if (query) {
    const data = await api(`/api/sessions/search?q=${encodeURIComponent(query)}&limit=30`);
    listEl.innerHTML = (data.hits || []).map((h) => `
      <div class="sess-item" data-id="${esc(h.session_id)}">
        <div class="mono">${esc(h.session_id)}</div>
        <div class="sub">${esc(h.time)} · Turn ${h.turn_seq} · ${esc(h.tenant)}</div>
        <div class="sub">${esc(h.snippet)}</div>
      </div>
    `).join('') || '<div class="card">No matches</div>';
  } else {
    const data = await api('/api/sessions?limit=40');
    listEl.innerHTML = (data.sessions || []).map((s) => `
      <div class="sess-item" data-id="${esc(s.id)}">
        <div><strong>${esc(s.title || s.id)}</strong></div>
        <div class="sub mono">${esc(s.tenant)} · ${s.turn_count}t · ${esc(fmtTime(s.last_seen_at))}</div>
      </div>
    `).join('') || '<div class="card">No sessions</div>';
  }
  listEl.querySelectorAll('.sess-item').forEach((item) => {
    item.onclick = () => {
      listEl.querySelectorAll('.sess-item').forEach((i) => i.classList.remove('selected'));
      item.classList.add('selected');
      loadSessionDetail(item.dataset.id);
    };
  });
}

async function renderTurns() {
  const el = document.getElementById('tab-turns');
  const data = await api('/api/turns?limit=60');
  if (!data.available) {
    el.innerHTML = '<div class="card">No cpr.db / router turns available</div>';
    return;
  }
  const rows = data.turns.map((t) => {
    const ok = t.status === 'ok' || Number(t.status) < 400;
    return `
      <tr>
        <td class="mono">${esc(fmtTime(t.ts))}</td>
        <td>${esc(t.tenant)}</td>
        <td class="mono">${esc(t.backend || '–')}</td>
        <td class="mono">${esc(t.model || '–')}</td>
        <td class="${ok ? 'ok' : 'err'} mono">${esc(t.status)}</td>
        <td class="mono">${t.ms != null ? `${t.ms}ms` : '–'}</td>
        <td class="mono">${fmtNum(t.prompt_tokens)} / ${fmtNum(t.completion_tokens)} / ${fmtNum(t.cache_tokens)}</td>
      </tr>
    `;
  }).join('');
  el.innerHTML = `<table><thead><tr><th>Time</th><th>Tenant</th><th>Backend</th><th>Model</th><th>Status</th><th>Latency</th><th>Tokens (in/out/cache)</th></tr></thead><tbody>${rows}</tbody></table>`;
}

async function renderUsage() {
  const el = document.getElementById('tab-usage');
  const data = await api('/api/usage?days=14');
  const cprRows = (data.cpr?.rows || []).map((r) => `
    <tr><td class="mono">${esc(r.day)}</td><td class="mono">${esc(r.backend)}</td><td>${r.turns}</td><td>${fmtNum(r.prompt_tokens)}</td><td>${fmtNum(r.completion_tokens)}</td><td>${fmtNum(r.cache_tokens)}</td></tr>
  `).join('');
  const sessModels = (data.sessions?.by_model || []).map((m) => `
    <tr><td class="mono">${esc(m.model || '(unknown)')}</td><td>${m.turns}</td><td>${fmtNum(m.completion_tokens)}</td></tr>
  `).join('');
  el.innerHTML = `
    <h3>Router Usage by Day (14d)</h3>
    ${cprRows ? `<table><thead><tr><th>Day</th><th>Backend</th><th>Turns</th><th>Input</th><th>Output</th><th>Cache</th></tr></thead><tbody>${cprRows}</tbody></table>` : '<div class="card">No router usage yet</div>'}
    <h3 style="margin-top:1.25rem">Sessions Usage by Model (14d)</h3>
    ${sessModels ? `<table><thead><tr><th>Model</th><th>Turns</th><th>Output</th></tr></thead><tbody>${sessModels}</tbody></table>` : '<div class="card">No session usage yet</div>'}
  `;
}

async function switchTab(name) {
  state.tab = name;
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${name}`));
  if (name === 'overview') await renderOverview();
  else if (name === 'sessions') await renderSessions();
  else if (name === 'turns') await renderTurns();
  else if (name === 'usage') await renderUsage();
}

document.querySelectorAll('#tabs button').forEach((btn) => {
  btn.onclick = () => switchTab(btn.dataset.tab);
});

switchTab('overview').catch((err) => {
  document.getElementById('tab-overview').innerHTML = `<div class="card err">${esc(err.message)}</div>`;
});
