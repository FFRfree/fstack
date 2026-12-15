const state = { tab: 'overview', selectedSession: null };
const THEME_KEY = 'hh-theme';

function initThemeToggle() {
  const apply = (theme) => {
    document.documentElement.dataset.theme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = theme === 'light' ? '#f5f5f5' : '#000000';
  };
  const btn = document.getElementById('theme-toggle');
  if (!btn) return;
  btn.onclick = () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    apply(next);
    try { localStorage.setItem(THEME_KEY, next); } catch {}
  };
}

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

function fmtCountdown(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return '–';
  const diff = Number(ms);
  if (diff <= 0) return '已到期 / 即将重置';
  const totalMin = Math.floor(diff / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}天 ${hours}小时`;
  if (hours > 0) return `${hours}小时 ${mins}分`;
  return `${mins}分钟`;
}

function stateBadgeClass(s) {
  if (s === 'active') return 'ok';
  if (s === 'expiring' || s === 'canceling' || s === 'past_due' || s === 'degraded') return 'warn';
  if (s === 'expired' || s === 'missing_key' || s === 'error') return 'err';
  return '';
}

function fillClass(pct, inactive) {
  if (inactive) return 'muted';
  if (pct >= 80) return 'over';
  if (pct >= 50) return 'warn';
  return '';
}

function renderWindowBar(w, inactive) {
  const hasPct = typeof w.percent === 'number' && Number.isFinite(w.percent);
  const pct = hasPct ? Math.max(0, Math.min(100, w.percent)) : null;
  const hasTime = typeof w.timePercent === 'number' && Number.isFinite(w.timePercent);
  const timePct = hasTime ? Math.max(0, Math.min(100, w.timePercent)) : null;

  let pctText = '额度不可用';
  if (hasPct) {
    if (w.unit === '$') {
      const used = Number(w.used ?? 0).toFixed(2);
      const cap = Number(w.cap ?? 0).toFixed(0);
      pctText = `$${used} / $${cap} · ${pct.toFixed(1)}%`;
    } else {
      pctText = `${pct.toFixed(pct % 1 === 0 ? 0 : 1)}%`;
    }
  }

  const remainMs = w.resetAt ? w.resetAt - Date.now() : null;
  const resetText = w.resetAt
    ? `${fmtCountdown(remainMs)}后重置`
    : (pct === 0 ? '满额（尚未使用）' : '重置时间不可用');
  const timeText = timePct !== null ? `周期已过 ${Math.round(timePct)}%` : '';

  return `
    <div class="win-row">
      <div class="win-row1">
        <span class="win-lbl">${esc(w.label)}</span>
        <span class="win-pct">${esc(pctText)}</span>
      </div>
      <div class="win-track">
        ${pct !== null ? `<div class="win-fill ${fillClass(pct, inactive)}" style="width:${pct}%"></div>` : ''}
        ${timePct !== null ? `<div class="win-marker" title="周期时间已过 ${timePct.toFixed(1)}%" style="left:${timePct}%"></div>` : ''}
      </div>
      <div class="win-reset"><span>${esc(resetText)}</span><span>${esc(timeText)}</span></div>
    </div>
  `;
}

function renderSubscriptionCard(sub) {
  const inactive = sub.state === 'expired' || sub.state === 'disabled' || sub.state === 'missing_key';
  const familyLine = sub.plan ? `${sub.familyLabel} · ${sub.plan}` : sub.familyLabel;
  const remainUsd = typeof sub.monthlyRemaining === 'number' && Number.isFinite(sub.monthlyRemaining)
    ? `<span class="sub-remain">月余 <b>$${sub.monthlyRemaining.toFixed(2)}</b></span>`
    : '';
  const renewBadge = sub.autoRenew === true
    ? '<span class="badge">自动续费</span>'
    : sub.autoRenew === false
      ? '<span class="badge warn">到期不续</span>'
      : '';
  const displayOnlyBadge = sub.routed === false ? '<span class="badge">仅用量 · 不做反代</span>' : '';
  const staleBadge = sub.stale ? '<span class="badge warn">缓存旧值</span>' : '';

  const notice = sub.error
    ? `<div class="sub-notice ${sub.state === 'disabled' ? 'muted' : ''}">${esc(sub.error)}</div>`
    : '';

  const bars = (sub.windows || []).length > 0
    ? `<div class="win-list">${sub.windows.map((w) => renderWindowBar(w, inactive)).join('')}</div>`
    : (!sub.error ? '<div class="sub-notice muted">暂无周期窗口数据</div>' : '');

  const remainMs = sub.periodEnd ? sub.periodEnd - Date.now() : sub.remainingMs;
  const expiryText = sub.periodEndFormatted
    ? `周期结束 ${esc(sub.periodEndFormatted)} · ${remainMs > 0 ? `剩余 ${esc(fmtCountdown(remainMs))}` : '已到期'}`
    : (sub.note ? esc(sub.note) : '周期结束时间未知');

  return `
    <article class="sub-card is-${esc(sub.state)}">
      <div class="sub-card-head">
        <div class="sub-title-block">
          <span class="sub-family-kicker">${esc(familyLine)}</span>
          <span class="sub-name">${esc(sub.name)}</span>
        </div>
        <div class="sub-badges">
          <span class="badge ${stateBadgeClass(sub.state)}">${esc(sub.stateLabel)}</span>
          ${renewBadge}
          ${displayOnlyBadge}
          ${staleBadge}
        </div>
      </div>
      ${bars}
      ${notice}
      <div class="sub-foot">
        <span>${expiryText}</span>
        ${remainUsd}
      </div>
    </article>
  `;
}

function renderSubscriptionsSection(subData) {
  const subs = subData?.subscriptions || [];
  const baseMeta = subData?.fetched_at ? `更新于 ${fmtTime(subData.fetched_at)}` : '尚未拉取';
  const meta = subData?.revalidating ? `${baseMeta} · 后台刷新中…` : baseMeta;
  const cards = subs.length
    ? `<div class="subs-grid">${subs.map(renderSubscriptionCard).join('')}</div>`
    : '<div class="card"><div class="sub">未配置任何 CPR 后端</div></div>';
  return `
    <div class="sec-head">
      <div class="sec-title-wrap">
        <span class="eyebrow">SUBSCRIPTION QUOTA // LIVE</span>
        <h2>订阅额度</h2>
      </div>
      <div class="sec-meta">
        <span class="sub" style="margin:0">${esc(meta)}</span>
        <button class="btn" id="refresh-subs-btn" type="button" ${subData?.revalidating ? 'disabled' : ''}>${subData?.revalidating ? '刷新中…' : '刷新额度'}</button>
      </div>
    </div>
    ${cards}
  `;
}

async function api(path) {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function loadSubscriptionsSection({ force = false, wait = false } = {}) {
  const container = document.getElementById('subs-section');
  if (!container) return;
  const query = force ? '/api/subscriptions?refresh=1' : (wait ? '/api/subscriptions?wait=1' : '/api/subscriptions');
  try {
    const subData = await api(query);
    if (!document.getElementById('subs-section')) return;
    container.innerHTML = renderSubscriptionsSection(subData);
    const btn = document.getElementById('refresh-subs-btn');
    if (btn) btn.onclick = () => {
      btn.disabled = true;
      btn.textContent = '刷新中…';
      loadSubscriptionsSection({ force: true });
    };
    if (subData.revalidating && !wait && !force) {
      loadSubscriptionsSection({ wait: true });
    }
  } catch (err) {
    if (!document.getElementById('subs-section')) return;
    if (!wait) {
      container.innerHTML = `
        <div class="sec-head">
          <div class="sec-title-wrap"><span class="eyebrow">SUBSCRIPTION QUOTA</span><h2>订阅额度</h2></div>
          <div class="sec-meta"><button class="btn" id="refresh-subs-btn" type="button">重试</button></div>
        </div>
        <div class="card err">订阅额度加载失败: ${esc(err.message)}</div>`;
      const btn = document.getElementById('refresh-subs-btn');
      if (btn) btn.onclick = () => loadSubscriptionsSection({ force: true });
    }
  }
}

async function renderOverview() {
  const el = document.getElementById('tab-overview');
  const data = await api('/api/overview?days=14');
  const cpr = data.cpr;
  const sess = data.sessions;
  document.getElementById('top-meta').textContent = `SESSIONS ${sess.total_sessions || 0} · BACKENDS ${data.config.backends.length}`;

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
    <div id="subs-section" class="subs-section">
      <div class="sec-head">
        <div class="sec-title-wrap"><span class="eyebrow">SUBSCRIPTION QUOTA // LIVE</span><h2>订阅额度</h2></div>
        <div class="sec-meta"><span class="sub" style="margin:0">正在拉取…</span></div>
      </div>
    </div>
    <div class="sec-head"><div class="sec-title-wrap"><span class="eyebrow">ROUTER TELEMETRY</span><h2>路由概览</h2></div></div>
    <div class="grid">${cprCards}${sessCard}</div>
    ${backendsRows ? `<div class="sec-head"><div class="sec-title-wrap"><span class="eyebrow">BACKEND DISTRIBUTION</span><h2>Router Backends (14d)</h2></div></div><table><thead><tr><th>Backend</th><th>Turns</th><th>Input</th><th>Output</th><th>Cache</th></tr></thead><tbody>${backendsRows}</tbody></table>` : ''}
  `;
  loadSubscriptionsSection();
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
    <div class="card" style="margin-bottom:12px">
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
      <div class="sec-head"><div class="sec-title-wrap"><span class="eyebrow">SESSION LEDGER</span><h2>会话回放与检索</h2></div></div>
      <div class="toolbar">
        <input type="text" id="sess-q" placeholder="Search sessions (≥3 chars FTS, <3 chars LIKE)..." />
        <button class="btn" id="sess-search-btn" type="button">Search</button>
        <button class="btn" id="sess-reset-btn" type="button">Recent</button>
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
  el.innerHTML = `
    <div class="sec-head"><div class="sec-title-wrap"><span class="eyebrow">RECENT TURNS</span><h2>路由请求流水</h2></div></div>
    <table><thead><tr><th>Time</th><th>Tenant</th><th>Backend</th><th>Model</th><th>Status</th><th>Latency</th><th>Tokens (in/out/cache)</th></tr></thead><tbody>${rows}</tbody></table>
  `;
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
    <div class="sec-head"><div class="sec-title-wrap"><span class="eyebrow">DAILY AGGREGATE</span><h2>Router Usage by Day (14d)</h2></div></div>
    ${cprRows ? `<table><thead><tr><th>Day</th><th>Backend</th><th>Turns</th><th>Input</th><th>Output</th><th>Cache</th></tr></thead><tbody>${cprRows}</tbody></table>` : '<div class="card">No router usage yet</div>'}
    <div class="sec-head" style="margin-top:24px"><div class="sec-title-wrap"><span class="eyebrow">MODEL BREAKDOWN</span><h2>Sessions Usage by Model (14d)</h2></div></div>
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

initThemeToggle();
switchTab('overview').catch((err) => {
  document.getElementById('tab-overview').innerHTML = `<div class="card err">${esc(err.message)}</div>`;
});
