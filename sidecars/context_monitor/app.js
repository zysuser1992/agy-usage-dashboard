(() => {
  const POLL_ACTIVE_MS = 1500;
  const POLL_HIDDEN_MS = 15000;
  const $ = (id) => document.getElementById(id);

  const rawSearch =
    (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' &&
      window.__ANTIGRAVITY_SIDECAR_SEARCH__) ||
    location.search;
  const urlParams = new URLSearchParams(rawSearch);

  const state = {
    lastConvId: '',
    etag: '',
    data: null,
    settings: null,
    draftRules: [],
    timer: null,
    inFlight: false,
  };

  function getCurrentConvId() {
    return window.sidecar?.conversationId || urlParams.get('conversationId') || '';
  }

  async function apiFetch(path, options = { method: 'GET' }) {
    const fn = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await fn(path, options);
    if (!res.ok) throw new Error(`${path}: ${res.status}`);
    return res.json();
  }

  // Detect light/dark theme from host-injected --background CSS variable
  function syncScheme() {
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--background').trim();
    let isDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    if (bg) {
      const m = bg.match(/\d+/g);
      if (bg.startsWith('#')) {
        const hex = bg.slice(1);
        const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
        const r = parseInt(full.slice(0, 2), 16);
        const g = parseInt(full.slice(2, 4), 16);
        const b = parseInt(full.slice(4, 6), 16);
        if (Number.isFinite(r)) isDark = 0.299 * r + 0.587 * g + 0.114 * b < 128;
      } else if (m && m.length >= 3) {
        const [r, g, b] = m.map(Number);
        isDark = 0.299 * r + 0.587 * g + 0.114 * b < 128;
      }
    }
    document.documentElement.dataset.scheme = isDark ? 'dark' : 'light';
  }

  function fmtTokens(n) {
    const v = Number(n) || 0;
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
    if (v >= 10_000) return `${(v / 1_000).toFixed(1)}K`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(2)}K`;
    return `${Math.round(v)}`;
  }

  function fmtCost(c) {
    const v = Number(c) || 0;
    if (v >= 10) return `$${v.toFixed(2)}`;
    if (v >= 1) return `$${v.toFixed(3)}`;
    return `$${v.toFixed(4)}`;
  }

  function escHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function render(data) {
    state.data = data;
    if (!data || !data.found) {
      $('liveDot').classList.remove('active');
      $('convTitle').textContent = '等待会话数据…';
      $('modelTag').textContent = '—';
      $('surfaceTag').textContent = '';
      $('emptyState').classList.remove('hidden');
      $('dashboardBody').classList.add('hidden');
      return;
    }

    $('liveDot').classList.add('active');
    $('emptyState').classList.add('hidden');
    $('dashboardBody').classList.remove('hidden');

    $('convTitle').textContent = data.title || `会话 ${data.conversationId.slice(0, 8)}`;
    $('convTitle').title = data.title || data.conversationId;
    $('modelTag').textContent = data.currentModel || 'unknown';
    $('surfaceTag').textContent = data.surfaceLabel ? `· ${data.surfaceLabel}` : '';

    $('liveTokens').textContent = fmtTokens(data.liveContextTokens);
    $('limitTokens').textContent = `/ ${fmtTokens(data.contextWindow)}`;

    const pending = Number(data.pendingDeltaTokens) || 0;
    const pendingEl = $('pendingBadge');
    if (pending >= 200) {
      pendingEl.textContent = `+${fmtTokens(pending)} 待结算`;
      pendingEl.classList.remove('hidden');
    } else {
      pendingEl.classList.add('hidden');
    }

    const pctEl = $('pctValue');
    pctEl.textContent = `${(data.health?.percent || 0).toFixed(1)}%`;
    pctEl.className = `hero-pct mono ${data.health?.level || 'ok'}`;

    const tierEl = $('tierBadge');
    if (data.isHighTier) {
      tierEl.classList.remove('hidden');
    } else {
      tierEl.classList.add('hidden');
    }

    // Segmented progress bar
    const totalPct = Math.min(100, Math.max(0, data.health?.percent || 0));
    const segs = (data.composition || [])
      .map((c) => {
        const w = (totalPct * (c.percent || 0)) / 100;
        return `<div class="seg seg-${c.key}" style="width:${w.toFixed(2)}%" title="${escHtml(c.label)}: ${fmtTokens(c.tokens)} (${c.percent}%)"></div>`;
      })
      .join('');
    $('progressSegments').innerHTML = segs;

    // Threshold markers
    const warnTick = $('warnTick');
    const dangerTick = $('dangerTick');
    const th = state.settings?.thresholds;
    if (th && data.contextWindow > 0) {
      const wRatio = Math.min(th.warnPercent / 100, data.contextWindow > 250_000 ? th.warnTokens / data.contextWindow : 1);
      const dRatio = Math.min(th.dangerPercent / 100, data.contextWindow > 250_000 ? th.dangerTokens / data.contextWindow : 1);
      warnTick.style.left = `${Math.min(99, Math.max(1, wRatio * 100)).toFixed(1)}%`;
      dangerTick.style.left = `${Math.min(99, Math.max(1, dRatio * 100)).toFixed(1)}%`;
      warnTick.classList.remove('hidden');
      dangerTick.classList.remove('hidden');
    } else {
      warnTick.classList.add('hidden');
      dangerTick.classList.add('hidden');
    }

    // Health warning banner
    const alertEl = $('alertBanner');
    if (data.health && (data.health.level === 'warn' || data.health.level === 'danger')) {
      alertEl.className = `alert-banner ${data.health.level}`;
      $('alertText').textContent = data.health.message;
    } else {
      alertEl.className = 'alert-banner hidden';
    }

    // KPI Strip
    const totals = data.sessionTotals || {};
    $('sessionCost').textContent = fmtCost(totals.totalCost);
    $('sessionCacheRate').textContent = `${(totals.cacheHitRate || 0).toFixed(1)}%`;
    $('sessionCacheRate').title = totals.cacheSavings > 0 ? `Prompt Cache 估算节省 ${fmtCost(totals.cacheSavings)}` : '';
    $('sessionReqCount').textContent =
      data.compactionCount > 0 ? `${totals.requests || 0} 次 · ${data.compactionCount} 压缩` : `${totals.requests || 0} 次`;

    renderTrendChart(data.timeline || [], data.contextWindow, th);
    renderComposition(data.composition || []);
    renderHeavySteps(data.topHeavySteps || []);
    renderSubagents(data.subagents || [], data.subagentsTotals);
  }

  function renderTrendChart(timeline, contextWindow, thresholds) {
    const svg = $('trendSvg');
    const meta = $('trendMeta');
    meta.textContent = `${timeline.length} 次模型调用`;

    if (!timeline.length) {
      svg.innerHTML = `<text x="170" y="58" text-anchor="middle" fill="var(--text-muted)" font-size="11">暂无调用记录</text>`;
      return;
    }

    const W = 340;
    const H = 108;
    const padL = 36;
    const padR = 10;
    const padT = 10;
    const padB = 18;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const maxVal = Math.max(
      ...timeline.map((p) => p.contextTokens),
      thresholds?.warnTokens && Math.max(...timeline.map((p) => p.contextTokens)) > thresholds.warnTokens * 0.7
        ? thresholds.warnTokens * 1.1
        : 10000,
    );

    const xOf = (idx) =>
      timeline.length === 1 ? padL + plotW / 2 : padL + (idx / (timeline.length - 1)) * plotW;
    const yOf = (val) => padT + plotH - (val / maxVal) * plotH;

    const pts = timeline.map((p, i) => ({ x: xOf(i), y: yOf(p.contextTokens), p, i }));
    const linePath = pts.map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ');
    const areaPath = `${linePath} L${pts[pts.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)} L${pts[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} Z`;

    let gridSvg = '';
    for (const frac of [0, 0.5, 1]) {
      const y = padT + plotH * (1 - frac);
      const val = maxVal * frac;
      gridSvg += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-width="1" />`;
      gridSvg += `<text x="${padL - 4}" y="${(y + 3).toFixed(1)}" text-anchor="end" fill="var(--text-muted)" font-size="9" font-family="var(--font-mono)">${fmtTokens(val)}</text>`;
    }

    let warnLineSvg = '';
    if (thresholds?.warnTokens && thresholds.warnTokens < maxVal && contextWindow > 250_000) {
      const wy = yOf(thresholds.warnTokens);
      warnLineSvg = `<line x1="${padL}" y1="${wy.toFixed(1)}" x2="${W - padR}" y2="${wy.toFixed(1)}" stroke="var(--warn)" stroke-width="1" stroke-dasharray="3 3" opacity="0.8" />`;
    }

    const dotsSvg = pts
      .map((pt) => {
        const fill = pt.p.compacted ? 'var(--ok)' : 'var(--accent)';
        const r = pt.p.compacted ? 4 : timeline.length > 24 ? 2 : 3;
        return `<circle class="trend-pt" data-idx="${pt.i}" cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="${r}" fill="${fill}" stroke="var(--surface)" stroke-width="1.2" />`;
      })
      .join('');

    svg.innerHTML = `
      ${gridSvg}
      ${warnLineSvg}
      <path d="${areaPath}" fill="var(--accent)" opacity="0.12" />
      <path d="${linePath}" fill="none" stroke="var(--accent)" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" />
      ${dotsSvg}
    `;

    // Interactive hover tooltip
    const tooltip = $('chartTooltip');
    svg.querySelectorAll('.trend-pt').forEach((el) => {
      el.addEventListener('mouseenter', () => {
        const idx = Number(el.getAttribute('data-idx'));
        const item = timeline[idx];
        if (!item) return;
        tooltip.innerHTML = `
          <div class="mono"><strong>#${item.stepIndex}</strong> · 上下文 ${fmtTokens(item.contextTokens)}${item.compacted ? ' (已压缩)' : ''}</div>
          <div class="mono" style="color:var(--text-secondary)">新增 ${fmtTokens(item.inputTokens)} · 缓存 ${fmtTokens(item.cacheReadTokens)} · 输出 ${fmtTokens(item.outputTokens)}</div>
        `;
        tooltip.classList.remove('hidden');
      });
      el.addEventListener('mouseleave', () => {
        tooltip.classList.add('hidden');
      });
    });
  }

  function renderComposition(comp) {
    const colorMap = {
      system: 'var(--seg-system)',
      tool: 'var(--seg-tool)',
      model: 'var(--seg-model)',
      user: 'var(--seg-user)',
    };
    $('compList').innerHTML = comp
      .map(
        (c) => `
      <div class="comp-row">
        <div class="comp-left">
          <span class="comp-dot" style="background:${colorMap[c.key] || 'var(--accent)'}"></span>
          <span class="comp-name">${escHtml(c.label)}</span>
        </div>
        <span class="comp-val mono">${fmtTokens(c.tokens)} · ${c.percent.toFixed(1)}%</span>
      </div>`,
      )
      .join('');
  }

  function renderHeavySteps(steps) {
    if (!steps.length) {
      $('heavyList').innerHTML = `<div class="card-meta">暂无显著占用步骤</div>`;
      return;
    }
    const maxTok = Math.max(...steps.map((s) => s.tokens), 1);
    $('heavyList').innerHTML = steps
      .map((s) => {
        const barPct = Math.max(4, Math.min(100, (s.tokens / maxTok) * 100));
        return `
        <div class="heavy-item">
          <div class="heavy-top">
            <div class="heavy-title">
              <span class="step-badge">#${s.stepIndex}</span>
              <span class="heavy-detail" title="${escHtml(s.label)} · ${escHtml(s.detail)}">${escHtml(s.label)}${s.detail ? ` · ${escHtml(s.detail)}` : ''}</span>
            </div>
            <span class="heavy-num mono">${fmtTokens(s.tokens)} (${s.sharePercent}%)</span>
          </div>
          <div class="heavy-bar-track">
            <div class="heavy-bar-fill" style="width:${barPct.toFixed(1)}%"></div>
          </div>
        </div>`;
      })
      .join('');
  }

  function renderSubagents(subagents, totals) {
    const card = $('subagentsCard');
    if (!subagents.length) {
      card.classList.add('hidden');
      return;
    }
    card.classList.remove('hidden');
    $('subagentsMeta').textContent = `${subagents.length} 个 · ${fmtCost(totals?.totalCost || 0)}`;
    $('subagentsList').innerHTML = subagents
      .map(
        (sub) => `
      <div class="subagent-row">
        <div class="subagent-left">
          <div class="subagent-role">${escHtml(sub.role || 'Subagent')}</div>
          <div class="subagent-sub mono">${escHtml(sub.model)} · ${sub.requests} 次 · 峰值 ${fmtTokens(sub.peakContextTokens)}</div>
        </div>
        <div class="subagent-right mono">
          <div>${fmtCost(sub.cost)}</div>
          <div class="subagent-sub">${fmtTokens(sub.realTokens)}</div>
        </div>
      </div>`,
      )
      .join('');
  }

  async function poll(force = false) {
    if (state.inFlight) return;
    state.inFlight = true;
    try {
      const convId = getCurrentConvId();
      if (convId !== state.lastConvId) {
        state.lastConvId = convId;
        state.etag = '';
      }
      const qs = new URLSearchParams();
      if (convId) qs.set('conversationId', convId);
      if (state.etag && !force) qs.set('etag', state.etag);
      if (force) qs.set('force', '1');
      const res = await apiFetch(`/api/context?${qs.toString()}`);
      if (res && !res.unchanged) {
        state.etag = res.etag || '';
        render(res);
      }
    } catch {
      $('liveDot').classList.remove('active');
    } finally {
      state.inFlight = false;
      scheduleNextPoll();
    }
  }

  function scheduleNextPoll() {
    if (state.timer) clearTimeout(state.timer);
    const delay = document.hidden ? POLL_HIDDEN_MS : POLL_ACTIVE_MS;
    state.timer = setTimeout(() => poll(false), delay);
  }

  async function loadSettings() {
    try {
      const res = await apiFetch('/api/settings');
      state.settings = res.settings;
    } catch {
      // ignore
    }
  }

  function renderDraftRules() {
    const container = $('customRulesList');
    if (!state.draftRules.length) {
      container.innerHTML = `<div class="card-meta">未配置自定义规则，当前使用内置预设表。</div>`;
      return;
    }
    container.innerHTML = state.draftRules
      .map(
        (r, i) => `
      <div class="rule-card" data-idx="${i}">
        <div class="rule-top">
          <input type="text" data-k="pattern" value="${escHtml(r.pattern)}" placeholder="模型名/通配符 (如 gemini-4-*)" />
          <input type="number" data-k="contextWindow" value="${r.contextWindow || 1000000}" placeholder="窗口上限" style="max-width:100px" />
          <button class="del-btn" data-del="${i}">删除</button>
        </div>
        <div class="rule-row">
          <input type="number" step="0.01" data-k="inputPer1M" value="${r.inputPer1M}" placeholder="输入 $/M" title="输入单价 ($/1M)" />
          <input type="number" step="0.01" data-k="outputPer1M" value="${r.outputPer1M}" placeholder="输出 $/M" title="输出单价 ($/1M)" />
          <input type="number" step="0.01" data-k="cacheReadPer1M" value="${r.cacheReadPer1M}" placeholder="缓存 $/M" title="缓存命中单价 ($/1M)" />
        </div>
      </div>`,
      )
      .join('');

    container.querySelectorAll('.rule-card').forEach((card) => {
      const idx = Number(card.dataset.idx);
      card.querySelectorAll('input').forEach((inp) => {
        inp.addEventListener('input', () => {
          const k = inp.dataset.k;
          state.draftRules[idx][k] = inp.type === 'number' ? Number(inp.value) : inp.value;
        });
      });
    });
    container.querySelectorAll('[data-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.draftRules.splice(Number(btn.dataset.del), 1);
        renderDraftRules();
      });
    });
  }

  async function openSettingsModal() {
    await loadSettings();
    const th = state.settings?.thresholds || { warnTokens: 200000, warnPercent: 65, dangerTokens: 500000, dangerPercent: 85 };
    $('warnTokensInput').value = th.warnTokens;
    $('warnPctInput').value = th.warnPercent;
    $('dangerTokensInput').value = th.dangerTokens;
    $('dangerPctInput').value = th.dangerPercent;
    state.draftRules = (state.settings?.customPricing || []).map((r) => ({ ...r }));
    renderDraftRules();
    $('settingsModal').classList.remove('hidden');
  }

  function closeSettingsModal() {
    $('settingsModal').classList.add('hidden');
  }

  async function saveSettings() {
    const payload = {
      thresholds: {
        warnTokens: Number($('warnTokensInput').value) || 200000,
        warnPercent: Number($('warnPctInput').value) || 65,
        dangerTokens: Number($('dangerTokensInput').value) || 500000,
        dangerPercent: Number($('dangerPctInput').value) || 85,
      },
      customPricing: state.draftRules.filter((r) => String(r.pattern || '').trim()),
    };
    const res = await apiFetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    state.settings = res.settings;
    closeSettingsModal();
    poll(true);
  }

  // Bind UI events
  $('refreshBtn').addEventListener('click', () => poll(true));
  $('settingsBtn').addEventListener('click', openSettingsModal);
  $('closeSettingsBtn').addEventListener('click', closeSettingsModal);
  $('cancelSettingsBtn').addEventListener('click', closeSettingsModal);
  $('saveSettingsBtn').addEventListener('click', saveSettings);
  $('addRuleBtn').addEventListener('click', () => {
    state.draftRules.push({
      pattern: 'gemini-4-*',
      contextWindow: 1000000,
      inputPer1M: 2.0,
      outputPer1M: 12.0,
      cacheReadPer1M: 0.2,
    });
    renderDraftRules();
  });

  $('copyCompactBtn').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText('/compact');
      $('copyCompactBtn').textContent = '已复制';
      setTimeout(() => {
        $('copyCompactBtn').textContent = '复制 /compact';
      }, 1500);
    } catch {
      $('copyCompactBtn').textContent = '请手动输入 /compact';
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) poll(false);
  });

  // Re-check theme when host mutates root CSS vars
  syncScheme();
  new MutationObserver(syncScheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style', 'class'],
  });

  loadSettings().then(() => poll(true));
})();
