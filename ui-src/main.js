import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';

const $ = (id) => document.getElementById(id);

const PRESET_LABELS = {
  today: '当天',
  '24h': '近 24 小时',
  '7d': '近 7 天',
  '14d': '近 14 天',
  '30d': '近 30 天',
  all: '全部',
  custom: '自定义范围',
};

const METRIC_LABELS = {
  cost: '成本',
  requests: '请求数',
  realTokens: 'Tokens',
  cacheHitRate: '缓存命中率',
};

const state = {
  connected: false,
  loading: false,
  dashboard: null,
  settings: null,
  builtinPricing: [],
  defaultThresholds: null,
  lastRefreshedAt: Date.now(),

  // Active query filters
  preset: '24h',
  startMs: null,
  endMs: null,
  followNow: false,
  surface: 'all',
  role: 'all',
  project: 'all',
  model: 'all',
  conversationId: '',
  conversationTitleFilter: '',
  search: '',
  includeDeleted: true,
  page: 1,
  pageSize: 50,

  // Active view selections
  chartMetric: 'realTokens', // cost | requests | realTokens | cacheHitRate
  activeTab: 'logs', // logs | conversations | projects | models
  sortState: {
    conversations: { key: 'cost', dir: 'desc' },
    projects: { key: 'cost', dir: 'desc' },
    models: { key: 'cost', dir: 'desc' },
  },

  // Time popover draft state
  draftPreset: '24h',
  draftStartMs: Date.now() - 24 * 3600 * 1000,
  draftEndMs: Date.now(),
  draftFollowNow: false,
  activeDateField: 'start',
  calYear: new Date().getFullYear(),
  calMonth: new Date().getMonth(),

  // Settings modal draft
  draftRules: [],
};

const app = new App({ name: 'AGY Usage Dashboard', version: '1.1.0' }, {});

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return v.toLocaleString('en-US');
}

function fmtTokensExact(n) {
  const v = Number(n) || 0;
  if (v === 0) return '—';
  if (v >= 10_000) return `${(v / 1_000).toFixed(1)}K`;
  return v.toLocaleString('en-US');
}

function niceAxisMax(rawMax, metric) {
  if (metric === 'cacheHitRate') return 100;
  if (!Number.isFinite(rawMax) || rawMax <= 0) return metric === 'cost' ? 1 : 10;
  const exp = Math.floor(Math.log10(rawMax));
  const base = Math.pow(10, exp);
  const norm = rawMax / base;
  let nice;
  if (norm <= 1) nice = 1;
  else if (norm <= 2) nice = 2;
  else if (norm <= 2.5) nice = 2.5;
  else if (norm <= 5) nice = 5;
  else nice = 10;
  return nice * base;
}

function fmtAxisVal(val, metric) {
  const v = Number(val) || 0;
  if (v === 0) return metric === 'cost' ? '$0' : metric === 'cacheHitRate' ? '0%' : '0';
  if (metric === 'cost') return v >= 1 ? `$${v.toFixed(v >= 10 ? 0 : 2)}` : `$${v.toFixed(3)}`;
  if (metric === 'requests') return `${Math.round(v)}`;
  if (metric === 'cacheHitRate') return `${Math.round(v)}%`;
  if (v >= 100_000_000) return `${(v / 100_000_000).toFixed(1)}亿`;
  if (v >= 10_000) return `${Number((v / 10_000).toFixed(v >= 100_000 ? 0 : 1))}万`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return `${Math.round(v)}`;
}

function fmtCost(c, fixed = 4) {
  const v = Number(c) || 0;
  return `$${v.toFixed(fixed)}`;
}

function fmtSummaryCost(c) {
  const v = Number(c) || 0;
  if (v >= 1) return `$${v.toFixed(2)}`;
  return `$${v.toFixed(4)}`;
}

function fmtTimeShort(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  if (d.toDateString() === now.toDateString()) {
    return `${hh}:${mm}:${ss}`;
  }
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${mo}/${da} ${hh}:${mm}`;
}

function fmtDateStr(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}/${m}/${day}`;
}

function fmtHM(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function parseDateTimeInputs(dateStr, timeStr, fallbackMs) {
  const dm = String(dateStr || '')
    .trim()
    .match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (!dm) return fallbackMs;
  const tm = String(timeStr || '00:00')
    .trim()
    .match(/^(\d{1,2}):(\d{1,2})$/);
  const hh = tm ? Math.min(23, Math.max(0, Number(tm[1]))) : 0;
  const mm = tm ? Math.min(59, Math.max(0, Number(tm[2]))) : 0;
  const dt = new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), hh, mm, 0, 0);
  return Number.isNaN(dt.getTime()) ? fallbackMs : dt.getTime();
}

function applyThemeContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

/**
 * Extracts payload from MCP tool results safely: supports BOTH `structuredContent`
 * and JSON-encoded `content[0].text` fallback.
 */
function extractPayload(res) {
  if (!res || typeof res !== 'object') return null;
  if (res.structuredContent && typeof res.structuredContent === 'object') {
    return res.structuredContent;
  }
  const textBlock = Array.isArray(res.content)
    ? res.content.find((b) => b && b.type === 'text' && typeof b.text === 'string')
    : null;
  if (textBlock) {
    const trimmed = textBlock.text.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return JSON.parse(trimmed);
      } catch {
        // non-JSON text
      }
    }
  }
  return null;
}

function showBanner(type, text, buttons = []) {
  const banner = $('statusBanner');
  if (!text) {
    banner.className = 'status-banner hidden';
    return;
  }
  banner.className = `status-banner ${type || 'info'}`;
  $('statusBannerText').textContent = text;
  const actionsEl = $('statusBannerActions');
  actionsEl.innerHTML = '';
  for (const b of buttons) {
    const btn = document.createElement('button');
    btn.className = 'banner-chip-btn';
    btn.textContent = b.label;
    btn.addEventListener('click', b.onClick);
    actionsEl.appendChild(btn);
  }
}

async function callTool(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) {
    const errText = res?.content?.[0]?.text || `工具调用失败: ${name}`;
    throw new Error(errText);
  }
  return extractPayload(res);
}

function buildQueryArgs(extra = {}) {
  return {
    preset: state.preset,
    startMs: state.preset === 'custom' ? state.startMs : undefined,
    endMs: state.preset === 'custom' && !state.followNow ? state.endMs : undefined,
    followNow: state.followNow,
    surface: state.surface,
    role: state.role,
    project: state.project,
    model: state.model,
    conversationId: state.conversationId || undefined,
    search: state.search || undefined,
    includeDeleted: state.includeDeleted,
    page: state.page,
    pageSize: state.pageSize,
    ...extra,
  };
}

async function fetchDashboard(extra = {}) {
  if (!state.connected) return;
  state.loading = true;
  $('refreshTimeLabel').textContent = '加载中…';
  try {
    const sc = await callTool('app_query_dashboard', buildQueryArgs(extra));
    if (sc?.dashboard) {
      showBanner('', '');
      hydratePayload(sc);
    } else {
      showBanner('error', '未获取到统计数据（返回结果为空），请点击「重扫」或刷新重试。', [
        { label: '立即重试', onClick: () => fetchDashboard({ forceSync: true }) },
      ]);
    }
  } catch (err) {
    console.error('query failed:', err);
    showBanner('error', `数据加载失败：${err?.message || '未知错误'}`, [
      { label: '重试', onClick: () => fetchDashboard({ forceSync: true }) },
    ]);
  } finally {
    state.loading = false;
    updateRefreshAge();
  }
}

function switchPresetQuick(preset) {
  state.preset = preset;
  state.startMs = null;
  state.endMs = null;
  state.followNow = false;
  state.page = 1;
  fetchDashboard();
}

function hydratePayload(sc) {
  if (!sc) return;
  if (sc.dashboard) {
    state.dashboard = sc.dashboard;
    if (sc.dashboard.range?.preset) {
      state.preset = sc.dashboard.range.preset;
    }
  }
  if (sc.settings) state.settings = sc.settings;
  if (Array.isArray(sc.builtinPricing)) state.builtinPricing = sc.builtinPricing;
  if (sc.defaultThresholds) state.defaultThresholds = sc.defaultThresholds;
  state.lastRefreshedAt = Date.now();
  renderAll();
}

function renderAll() {
  const dash = state.dashboard;
  if (!dash) return;

  // Smart guidance banner when auto-fallback triggered or current window is empty while history exists
  if (dash.autoFallbackFrom) {
    showBanner(
      'info',
      `近 24 小时暂无用量记录，已自动为你切换展示「${PRESET_LABELS[dash.range.preset] || dash.range.preset}」数据。`,
      [
        { label: '查看近 24 小时', onClick: () => switchPresetQuick('24h') },
        { label: '查看全部', onClick: () => switchPresetQuick('all') },
      ],
    );
  } else if (dash.summary.totalRequests === 0 && dash.globalStats?.totalAllTimeRequests > 0) {
    const btns = [];
    if (dash.globalStats.total7dRequests > 0 && state.preset !== '7d') {
      btns.push({ label: `近 7 天 (${dash.globalStats.total7dRequests}条)`, onClick: () => switchPresetQuick('7d') });
    }
    if (state.preset !== 'all') {
      btns.push({ label: `全部 (${dash.globalStats.totalAllTimeRequests}条)`, onClick: () => switchPresetQuick('all') });
    }
    if (state.surface !== 'all' || state.role !== 'all' || state.project !== 'all' || state.model !== 'all' || state.conversationId || state.search) {
      btns.push({
        label: '重置筛选',
        onClick: () => {
          state.surface = 'all';
          state.role = 'all';
          state.project = 'all';
          state.model = 'all';
          state.conversationId = '';
          state.conversationTitleFilter = '';
          state.search = '';
          $('tableSearchInput').value = '';
          document.querySelectorAll('#surfaceFilterGroup .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.surface === 'all'));
          document.querySelectorAll('#roleFilterGroup .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.role === 'all'));
          fetchDashboard();
        },
      });
    }
    showBanner(
      'info',
      `当前筛选范围暂无记录（历史账本共收录 ${dash.globalStats.totalAllTimeRequests.toLocaleString('en-US')} 条请求）。`,
      btns,
    );
  } else {
    showBanner('', '');
  }

  updateTimeTriggerLabel();
  syncSelectFacets(dash.facets);
  renderActiveConvChip();
  renderKpis(dash.summary);
  renderBarChart(dash.chart);
  renderTabCounts(dash.tabs);
  renderActiveTable(dash.tabs);
  updateRefreshAge();
}

function updateTimeTriggerLabel() {
  if (state.preset === 'custom' && state.startMs) {
    const s = `${fmtDateStr(state.startMs).slice(5)} ${fmtHM(state.startMs)}`;
    const e = state.followNow
      ? '现在'
      : `${fmtDateStr(state.endMs || Date.now()).slice(5)} ${fmtHM(state.endMs || Date.now())}`;
    $('timeTriggerLabel').textContent = `${s} ~ ${e}`;
  } else {
    $('timeTriggerLabel').textContent = PRESET_LABELS[state.preset] || '近 24 小时';
  }
}

function syncSelectFacets(facets) {
  if (!facets) return;
  const projSel = $('projectSelect');
  const prevProj = state.project;
  projSel.innerHTML =
    `<option value="all">全部项目</option>` +
    (facets.projects || [])
      .map((p) => `<option value="${escHtml(p)}"${p === prevProj ? ' selected' : ''}>${escHtml(p)}</option>`)
      .join('');

  const modSel = $('modelSelect');
  const prevMod = state.model;
  modSel.innerHTML =
    `<option value="all">全部模型</option>` +
    (facets.models || [])
      .map((m) => `<option value="${escHtml(m)}"${m === prevMod ? ' selected' : ''}>${escHtml(m)}</option>`)
      .join('');
}

function renderActiveConvChip() {
  const chip = $('activeConvChip');
  if (state.conversationId) {
    $('activeConvChipText').textContent = `会话: ${state.conversationTitleFilter || state.conversationId.slice(0, 8)}`;
    chip.classList.remove('hidden');
  } else {
    chip.classList.add('hidden');
  }
}

function renderKpis(summary) {
  $('kpiCost').textContent = fmtSummaryCost(summary.totalCost);
  $('kpiCostSub').textContent =
    summary.cacheSavings > 0.01 ? `缓存已省 ${fmtSummaryCost(summary.cacheSavings)}` : '';

  $('kpiRequests').textContent = (summary.totalRequests || 0).toLocaleString('en-US');
  const avgCost = summary.totalRequests > 0 ? summary.totalCost / summary.totalRequests : 0;
  $('kpiReqSub').textContent = summary.totalRequests > 0 ? `单次均值 ${fmtCost(avgCost, 4)}` : '';

  $('kpiTokens').textContent = fmtTokens(summary.realTokens);
  $('kpiTokSub').textContent =
    summary.realTokens > 0
      ? `新输入 ${fmtTokens(summary.inputTokens)} · 输出 ${fmtTokens(summary.outputTokens)}`
      : '';

  $('kpiCacheRate').textContent = `${(summary.cacheHitRate || 0).toFixed(1)}%`;
  $('kpiCacheSub').textContent =
    summary.cacheReadTokens > 0 ? `缓存复用 ${fmtTokens(summary.cacheReadTokens)}` : '';

  document.querySelectorAll('#kpiGrid .kpi-card').forEach((card) => {
    card.classList.toggle('active', card.dataset.metric === state.chartMetric);
  });
}

function renderBarChart(chart) {
  const metric = state.chartMetric;
  const buckets = chart?.buckets || [];
  $('chartTitle').textContent = `${METRIC_LABELS[metric]} · ${chart?.granularityLabel || '按小时'}`;
  $('chartSub').textContent = `${buckets.length} 个时间片`;
  $('chartLegend').classList.toggle('hidden', metric !== 'realTokens');

  const svg = $('barChartSvg');
  if (!buckets.length) {
    svg.innerHTML = `<text x="480" y="96" text-anchor="middle" fill="var(--text-muted)" font-size="12">当前筛选条件下暂无用量数据</text>`;
    return;
  }

  const W = 960;
  const H = 184;
  const padL = 56;
  const padR = 14;
  const padT = 14;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const values = buckets.map((b) => Number(b[metric]) || 0);
  const maxVal = niceAxisMax(Math.max(...values, 0), metric);

  let gridSvg = '';
  for (const frac of [0, 0.5, 1]) {
    const y = padT + plotH * (1 - frac);
    const axisVal = maxVal * frac;
    gridSvg += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-width="1" />`;
    gridSvg += `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--text-muted)" font-size="10" font-family="var(--font-mono)">${escHtml(fmtAxisVal(axisVal, metric))}</text>`;
  }

  const slotW = plotW / buckets.length;
  const barW = Math.max(4, Math.min(34, slotW * 0.62));
  const labelEvery = buckets.length > 26 ? Math.ceil(buckets.length / 18) : buckets.length > 14 ? 2 : 1;

  let barsSvg = '';
  let labelsSvg = '';

  buckets.forEach((b, i) => {
    const val = values[i];
    const h = val > 0 ? Math.max(3, (val / maxVal) * plotH) : 0;
    const x = padL + i * slotW + (slotW - barW) / 2;
    const y = padT + plotH - h;
    const slotX = padL + i * slotW;

    let shapeSvg = `<rect x="${slotX.toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" fill="transparent" />`;
    if (h > 0) {
      if (metric === 'realTokens' && b.realTokens > 0) {
        const newTok = (b.inputTokens || 0) + (b.outputTokens || 0);
        const cacheRatio = Math.min(1, Math.max(0, (b.cacheReadTokens || 0) / b.realTokens));
        const cacheH = h * cacheRatio;
        const newH = Math.max(newTok > 0 ? 2 : 0, h - cacheH);
        const cacheY = padT + plotH - h;
        const newY = padT + plotH - newH;
        // Upper portion: cache read (soft teal); base portion: new input + output (vivid teal)
        shapeSvg += `<rect class="bar-cache" x="${x.toFixed(1)}" y="${cacheY.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="3" ry="3" />`;
        if (newH > 0) {
          shapeSvg += `<rect class="bar-new" x="${x.toFixed(1)}" y="${newY.toFixed(1)}" width="${barW.toFixed(1)}" height="${newH.toFixed(1)}" rx="2" ry="2" />`;
        }
      } else {
        shapeSvg += `<rect class="bar-new" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="3" ry="3" />`;
      }
    }

    barsSvg += `<g class="bar-group" data-idx="${i}" data-cx="${(slotX + slotW / 2).toFixed(1)}">${shapeSvg}</g>`;

    if (i % labelEvery === 0 || i === buckets.length - 1) {
      const cx = slotX + slotW / 2;
      labelsSvg += `<text x="${cx.toFixed(1)}" y="${H - 8}" text-anchor="middle" fill="var(--text-muted)" font-size="10" font-family="var(--font-mono)">${escHtml(b.label)}</text>`;
    }
  });

  svg.innerHTML = `${gridSvg}${barsSvg}${labelsSvg}`;

  const tooltip = $('barTooltip');
  const wrap = $('barChartWrap');
  svg.querySelectorAll('.bar-group').forEach((g) => {
    g.addEventListener('mouseenter', () => {
      const idx = Number(g.dataset.idx);
      const b = buckets[idx];
      if (!b) return;
      svg.classList.add('is-hovering');
      g.classList.add('is-active');
      tooltip.innerHTML = `
        <div class="mono"><strong>${escHtml(b.label)}</strong> · ${b.requests} 次请求</div>
        <div class="mono">成本 ${fmtCost(b.cost)} · Tokens ${fmtTokens(b.realTokens)}</div>
        <div class="mono" style="color:var(--text-secondary)">新增 ${fmtTokens(b.inputTokens)} · 输出 ${fmtTokens(b.outputTokens)} · 缓存 ${b.cacheHitRate}%</div>
      `;
      tooltip.classList.remove('hidden');
      const cxRatio = Number(g.dataset.cx) / W;
      const wrapW = wrap.clientWidth || 720;
      const tipW = tooltip.offsetWidth || 220;
      let leftPx = cxRatio * wrapW - tipW / 2;
      leftPx = Math.max(8, Math.min(wrapW - tipW - 8, leftPx));
      tooltip.style.left = `${leftPx}px`;
      tooltip.style.right = 'auto';
    });
    g.addEventListener('mouseleave', () => {
      svg.classList.remove('is-hovering');
      g.classList.remove('is-active');
      tooltip.classList.add('hidden');
    });
  });
}

function renderTabCounts(tabs) {
  $('countLogs').textContent = tabs.logs?.total || 0;
  $('countConvs').textContent = (tabs.conversations || []).length;
  $('countProjects').textContent = (tabs.projects || []).length;
  $('countModels').textContent = (tabs.models || []).length;

  document.querySelectorAll('#tabsBar .tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === state.activeTab);
  });

  const pagWrap = $('paginationWrap');
  if (state.activeTab === 'logs') {
    pagWrap.classList.remove('hidden');
    const p = tabs.logs?.page || 1;
    const tp = tabs.logs?.totalPages || 1;
    $('pageInfo').textContent = `${p} / ${tp}`;
    $('prevPageBtn').disabled = p <= 1;
    $('nextPageBtn').disabled = p >= tp;
  } else {
    pagWrap.classList.add('hidden');
  }
}

function sortRows(rows, tabKey) {
  const s = state.sortState[tabKey];
  if (!s) return rows;
  const dir = s.dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = a[s.key] ?? -Infinity;
    const vb = b[s.key] ?? -Infinity;
    if (typeof va === 'string' && typeof vb === 'string') return va.localeCompare(vb) * dir;
    return ((Number(va) || 0) - (Number(vb) || 0)) * dir;
  });
}

function sortTh(tabKey, colKey, label, isNum = true) {
  const s = state.sortState[tabKey];
  const arrow = s && s.key === colKey ? (s.dir === 'asc' ? '↑' : '↓') : '';
  return `<th class="${isNum ? 'num ' : ''}sortable-th" data-sort-tab="${tabKey}" data-sort-key="${colKey}">${label}${arrow ? `<span class="sort-indicator">${arrow}</span>` : ''}</th>`;
}

function renderActiveTable(tabs) {
  const thead = $('tableHead');
  const tbody = $('tableBody');

  if (state.activeTab === 'logs') {
    thead.innerHTML = `
      <tr>
        <th>时间</th>
        <th>端 / 角色</th>
        <th>会话 (项目)</th>
        <th>模型</th>
        <th class="num">成本</th>
        <th class="num">新增输入</th>
        <th class="num">输出</th>
        <th class="num">缓存命中</th>
        <th class="num">上下文大小</th>
        <th class="num">估算速率</th>
        <th class="num">步耗时</th>
      </tr>`;

    const rows = tabs.logs?.rows || [];
    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="11" class="empty-td">当前筛选范围内暂无请求日志</td></tr>`;
      return;
    }

    tbody.innerHTML = rows
      .map((r) => {
        const roleTag = r.isSubagent
          ? `<span class="tag tag-subagent">${escHtml(r.subagentRole || '子代理')}</span>`
          : `<span class="tag">${escHtml(r.shortLabel || 'App')}</span>`;
        const delTag = r.deleted ? ` <span class="tag tag-deleted">已清理</span>` : '';
        return `
        <tr>
          <td class="mono muted">${escHtml(fmtTimeShort(r.timestamp))}</td>
          <td>${roleTag}</td>
          <td class="cell-conv" title="${escHtml(r.conversationTitle)} · ${escHtml(r.project)}">
            <a class="conv-link" data-open-conv="${escHtml(r.conversationId)}">${escHtml(r.conversationTitle)}</a>${delTag}
            <span class="muted"> · ${escHtml(r.project)}</span>
          </td>
          <td class="mono">${escHtml(r.model)}</td>
          <td class="num mono cost-cell">${fmtCost(r.cost)}</td>
          <td class="num mono">${fmtTokensExact(r.inputTokens)}</td>
          <td class="num mono">${fmtTokensExact(r.outputTokens)}</td>
          <td class="num mono">${fmtTokensExact(r.cacheReadTokens)}</td>
          <td class="num mono">${fmtTokens(r.contextTokens)}</td>
          <td class="num mono muted">${r.tokPerSec ? `${Math.round(r.tokPerSec)} tok/s` : '—'}</td>
          <td class="num mono muted">${r.durationSec ? `${r.durationSec.toFixed(1)}s` : '—'}</td>
        </tr>`;
      })
      .join('');
  } else if (state.activeTab === 'conversations') {
    thead.innerHTML = `
      <tr>
        <th>会话标题 / 项目</th>
        <th>端 / 角色</th>
        <th>模型</th>
        ${sortTh('conversations', 'requests', '请求数')}
        ${sortTh('conversations', 'peakContextTokens', '峰值上下文')}
        ${sortTh('conversations', 'realTokens', '真实消耗 Tokens')}
        ${sortTh('conversations', 'cacheHitRate', '缓存命中率')}
        ${sortTh('conversations', 'cost', '总成本')}
        <th class="num">操作</th>
      </tr>`;

    const rows = sortRows(tabs.conversations || [], 'conversations');
    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="9" class="empty-td">暂无会话统计数据</td></tr>`;
      return;
    }

    tbody.innerHTML = rows
      .map((c) => {
        const roleTag = c.isSubagent
          ? `<span class="tag tag-subagent">${escHtml(c.subagentRole || '子代理')}</span>`
          : `<span class="tag">${escHtml(c.shortLabel || 'App')}</span>`;
        const delTag = c.deleted ? ` <span class="tag tag-deleted">已清理</span>` : '';
        return `
        <tr>
          <td class="cell-conv" title="${escHtml(c.title)}">
            <a class="conv-link" data-filter-conv="${escHtml(c.conversationId)}" data-filter-title="${escHtml(c.title)}">${escHtml(c.title)}</a>${delTag}
            <span class="muted"> · ${escHtml(c.project)}</span>
          </td>
          <td>${roleTag}</td>
          <td class="mono">${escHtml(c.lastModel)}</td>
          <td class="num mono">${c.requests}</td>
          <td class="num mono">${fmtTokens(c.peakContextTokens)}</td>
          <td class="num mono">${fmtTokens(c.realTokens)}</td>
          <td class="num mono">${c.cacheHitRate.toFixed(1)}%</td>
          <td class="num mono cost-cell">${fmtCost(c.cost)}</td>
          <td class="num">
            ${
              c.deleted
                ? `<span class="muted">已删除</span>`
                : `<button class="link-btn" data-open-conv="${escHtml(c.conversationId)}">上下文详情</button>`
            }
          </td>
        </tr>`;
      })
      .join('');
  } else if (state.activeTab === 'projects') {
    thead.innerHTML = `
      <tr>
        <th>项目名称</th>
        ${sortTh('projects', 'conversationCount', '会话数')}
        ${sortTh('projects', 'requests', '请求数')}
        <th class="num">新增输入</th>
        <th class="num">输出</th>
        <th class="num">缓存命中</th>
        ${sortTh('projects', 'realTokens', '真实消耗 Tokens')}
        ${sortTh('projects', 'cacheHitRate', '缓存命中率')}
        ${sortTh('projects', 'cost', '总成本')}
      </tr>`;

    const rows = sortRows(tabs.projects || [], 'projects');
    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="9" class="empty-td">暂无项目统计数据</td></tr>`;
      return;
    }

    tbody.innerHTML = rows
      .map(
        (p) => `
      <tr>
        <td><a class="conv-link" data-filter-proj="${escHtml(p.project)}">${escHtml(p.project)}</a></td>
        <td class="num mono">${p.conversationCount}</td>
        <td class="num mono">${p.requests}</td>
        <td class="num mono">${fmtTokens(p.inputTokens)}</td>
        <td class="num mono">${fmtTokens(p.outputTokens)}</td>
        <td class="num mono">${fmtTokens(p.cacheReadTokens)}</td>
        <td class="num mono">${fmtTokens(p.realTokens)}</td>
        <td class="num mono">${p.cacheHitRate.toFixed(1)}%</td>
        <td class="num mono cost-cell">${fmtCost(p.cost)}</td>
      </tr>`,
      )
      .join('');
  } else if (state.activeTab === 'models') {
    thead.innerHTML = `
      <tr>
        <th>模型名称</th>
        ${sortTh('models', 'requests', '请求数')}
        ${sortTh('models', 'avgSpeed', '加权速率')}
        ${sortTh('models', 'avgDurationSec', '均值耗时')}
        <th class="num">新增输入</th>
        <th class="num">输出</th>
        <th class="num">缓存命中</th>
        ${sortTh('models', 'cacheHitRate', '缓存命中率')}
        ${sortTh('models', 'cost', '总成本')}
      </tr>`;

    const rows = sortRows(tabs.models || [], 'models');
    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="9" class="empty-td">暂无模型统计数据</td></tr>`;
      return;
    }

    tbody.innerHTML = rows
      .map(
        (m) => `
      <tr>
        <td class="mono"><a class="conv-link" data-filter-model="${escHtml(m.model)}">${escHtml(m.model)}</a></td>
        <td class="num mono">${m.requests}</td>
        <td class="num mono muted">${m.avgSpeed ? `${Math.round(m.avgSpeed)} tok/s` : '—'}</td>
        <td class="num mono muted">${m.avgDurationSec ? `${m.avgDurationSec.toFixed(1)}s` : '—'}</td>
        <td class="num mono">${fmtTokens(m.inputTokens)}</td>
        <td class="num mono">${fmtTokens(m.outputTokens)}</td>
        <td class="num mono">${fmtTokens(m.cacheReadTokens)}</td>
        <td class="num mono">${m.cacheHitRate.toFixed(1)}%</td>
        <td class="num mono cost-cell">${fmtCost(m.cost)}</td>
      </tr>`,
      )
      .join('');
  }

  // Bind sortable headers
  thead.querySelectorAll('.sortable-th').forEach((th) => {
    th.addEventListener('click', () => {
      const tabKey = th.dataset.sortTab;
      const colKey = th.dataset.sortKey;
      const cur = state.sortState[tabKey];
      if (cur && cur.key === colKey) {
        cur.dir = cur.dir === 'desc' ? 'asc' : 'desc';
      } else {
        state.sortState[tabKey] = { key: colKey, dir: 'desc' };
      }
      renderActiveTable(state.dashboard.tabs);
    });
  });

  // Bind table row actions
  tbody.querySelectorAll('[data-open-conv]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.preventDefault();
      openConversationDetail(el.dataset.openConv);
    });
  });

  tbody.querySelectorAll('[data-filter-conv]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.preventDefault();
      state.conversationId = el.dataset.filterConv;
      state.conversationTitleFilter = el.dataset.filterTitle || '';
      state.activeTab = 'logs';
      state.page = 1;
      fetchDashboard();
    });
  });

  tbody.querySelectorAll('[data-filter-proj]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.preventDefault();
      state.project = el.dataset.filterProj;
      state.activeTab = 'logs';
      state.page = 1;
      fetchDashboard();
    });
  });

  tbody.querySelectorAll('[data-filter-model]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.preventDefault();
      state.model = el.dataset.filterModel;
      state.activeTab = 'logs';
      state.page = 1;
      fetchDashboard();
    });
  });
}

async function openConversationDetail(conversationId) {
  if (!conversationId) return;
  $('convDetailModal').classList.remove('hidden');
  $('detailTitle').textContent = '加载会话上下文详情…';
  $('detailSub').textContent = conversationId;
  $('detailBody').innerHTML = `<div class="muted">正在分析会话日志…</div>`;

  try {
    const detail = await callTool('app_get_conversation_detail', { conversationId });
    if (!detail || !detail.found) {
      $('detailTitle').textContent = '会话本地日志已清理';
      $('detailBody').innerHTML = `<div class="muted">该会话原始 transcript.jsonl 已不在磁盘上，历史账单汇总已保留在插件账本中。</div>`;
      return;
    }

    $('detailTitle').textContent = detail.title;
    $('detailSub').textContent = `${detail.currentModel} · ${detail.surfaceLabel} · ${detail.conversationId}`;

    const compRows = (detail.composition || [])
      .map(
        (c) => `
      <tr>
        <td>${escHtml(c.label)}</td>
        <td class="num mono">${fmtTokens(c.tokens)}</td>
        <td class="num mono">${c.percent.toFixed(1)}%</td>
      </tr>`,
      )
      .join('');

    const heavyRows = (detail.topHeavySteps || [])
      .map(
        (s) => `
      <tr>
        <td class="mono">#${s.stepIndex}</td>
        <td>${escHtml(s.label)}</td>
        <td class="muted">${escHtml(s.detail)}</td>
        <td class="num mono">${fmtTokens(s.tokens)}</td>
        <td class="num mono">${s.sharePercent}%</td>
      </tr>`,
      )
      .join('');

    $('detailBody').innerHTML = `
      <div class="detail-grid">
        <div class="detail-kpi">
          <div class="detail-kpi-label">当前上下文占用</div>
          <div class="detail-kpi-val mono">${fmtTokens(detail.liveContextTokens)} / ${fmtTokens(detail.contextWindow)}</div>
        </div>
        <div class="detail-kpi">
          <div class="detail-kpi-label">本会话累计成本</div>
          <div class="detail-kpi-val mono">${fmtCost(detail.sessionTotals.totalCost)}</div>
        </div>
        <div class="detail-kpi">
          <div class="detail-kpi-label">缓存命中率 / 压缩次数</div>
          <div class="detail-kpi-val mono">${detail.sessionTotals.cacheHitRate}% · ${detail.compactionCount} 次</div>
        </div>
      </div>
      <div>
        <div class="settings-title">上下文构成拆解</div>
        <div class="builtin-table-wrap">
          <table class="mini-table">
            <thead><tr><th>模块</th><th class="num">估算 Tokens</th><th class="num">占比</th></tr></thead>
            <tbody>${compRows}</tbody>
          </table>
        </div>
      </div>
      <div>
        <div class="settings-title">Top 大体积步骤</div>
        <div class="builtin-table-wrap">
          <table class="mini-table">
            <thead><tr><th>步骤</th><th>类型</th><th>内容摘要</th><th class="num">估算 Tokens</th><th class="num">占比</th></tr></thead>
            <tbody>${heavyRows || '<tr><td colspan="5" class="muted">无显著大体积步骤</td></tr>'}</tbody>
          </table>
        </div>
      </div>
    `;
  } catch (err) {
    $('detailBody').innerHTML = `<div style="color:var(--danger)">加载失败：${escHtml(err?.message || '未知错误')}</div>`;
  }
}

// =========================================================================
// Screenshot 2 Time Range Popover & Calendar
// =========================================================================
function openTimePopover() {
  state.draftPreset = state.preset;
  const now = Date.now();
  const range = state.dashboard?.range;
  state.draftStartMs = state.startMs || range?.startMs || now - 24 * 3600 * 1000;
  state.draftEndMs = state.endMs || range?.endMs || now;
  state.draftFollowNow = state.followNow;
  const d = new Date(state.draftEndMs);
  state.calYear = d.getFullYear();
  state.calMonth = d.getMonth();
  syncPopoverUi();
  $('timePopover').classList.remove('hidden');
}

function closeTimePopover() {
  $('timePopover').classList.add('hidden');
}

function syncPopoverUi() {
  document.querySelectorAll('#presetRow .preset-pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.preset === state.draftPreset);
  });
  $('startDateInput').value = fmtDateStr(state.draftStartMs);
  $('startTimeInput').value = fmtHM(state.draftStartMs);
  $('endDateInput').value = fmtDateStr(state.draftEndMs);
  $('endTimeInput').value = fmtHM(state.draftEndMs);
  $('followNowCheck').checked = state.draftFollowNow;
  $('endDateInput').disabled = state.draftFollowNow;
  $('endTimeInput').disabled = state.draftFollowNow;
  $('startBox').classList.toggle('active', state.activeDateField === 'start');
  $('endBox').classList.toggle('active', state.activeDateField === 'end');
  renderCalendar();
}

function renderCalendar() {
  $('calMonthLabel').textContent = `${state.calYear}年${state.calMonth + 1}月`;
  const firstDay = new Date(state.calYear, state.calMonth, 1);
  const startDow = firstDay.getDay();
  const gridStart = new Date(state.calYear, state.calMonth, 1 - startDow);

  const sDay = new Date(state.draftStartMs);
  sDay.setHours(0, 0, 0, 0);
  const eDay = new Date(state.draftFollowNow ? Date.now() : state.draftEndMs);
  eDay.setHours(0, 0, 0, 0);
  const minDay = Math.min(sDay.getTime(), eDay.getTime());
  const maxDay = Math.max(sDay.getTime(), eDay.getTime());

  let html = '';
  for (let i = 0; i < 42; i++) {
    const cur = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
    const ts = cur.getTime();
    const isOther = cur.getMonth() !== state.calMonth;
    const isSelected = ts === minDay || ts === maxDay;
    const inRange = ts > minDay && ts < maxDay;
    const cls = [
      'cal-day',
      isOther ? 'other-month' : '',
      isSelected ? 'selected' : inRange ? 'in-range' : '',
    ]
      .filter(Boolean)
      .join(' ');
    html += `<button type="button" class="${cls}" data-day-ts="${ts}">${cur.getDate()}</button>`;
  }
  const grid = $('calDaysGrid');
  grid.innerHTML = html;

  grid.querySelectorAll('.cal-day').forEach((btn) => {
    btn.addEventListener('click', () => {
      const clickedDay = new Date(Number(btn.dataset.dayTs));
      state.draftPreset = 'custom';
      if (state.activeDateField === 'start') {
        const prev = new Date(state.draftStartMs);
        clickedDay.setHours(prev.getHours(), prev.getMinutes(), 0, 0);
        state.draftStartMs = clickedDay.getTime();
        if (state.draftStartMs > state.draftEndMs && !state.draftFollowNow) {
          state.draftEndMs = state.draftStartMs + 3600 * 1000;
        }
        if (!state.draftFollowNow) state.activeDateField = 'end';
      } else {
        const prev = new Date(state.draftEndMs);
        clickedDay.setHours(prev.getHours(), prev.getMinutes(), 0, 0);
        state.draftEndMs = clickedDay.getTime();
        if (state.draftEndMs < state.draftStartMs) {
          const tmp = state.draftStartMs;
          state.draftStartMs = state.draftEndMs;
          state.draftEndMs = tmp;
        }
        state.activeDateField = 'start';
      }
      syncPopoverUi();
    });
  });
}

// =========================================================================
// Settings Modal
// =========================================================================
function openSettingsModal() {
  const th = state.settings?.thresholds ||
    state.defaultThresholds || {
      warnTokens: 200000,
      warnPercent: 65,
      dangerTokens: 500000,
      dangerPercent: 85,
    };
  $('warnTokensInput').value = th.warnTokens;
  $('warnPctInput').value = th.warnPercent;
  $('dangerTokensInput').value = th.dangerTokens;
  $('dangerPctInput').value = th.dangerPercent;

  state.draftRules = (state.settings?.customPricing || []).map((r) => ({ ...r }));
  renderCustomRules();

  $('builtinPricingBody').innerHTML = (state.builtinPricing || [])
    .map(
      (r) => `
    <tr>
      <td class="mono">${escHtml(r.pattern)}</td>
      <td class="num">${fmtTokens(r.contextWindow)}</td>
      <td class="num">$${r.inputPer1M}</td>
      <td class="num">$${r.outputPer1M}</td>
      <td class="num">$${r.cacheReadPer1M}</td>
      <td class="num">${r.tierThreshold ? `$${r.inputAboveTierPer1M} / $${r.outputAboveTierPer1M}` : '—'}</td>
    </tr>`,
    )
    .join('');

  $('settingsModal').classList.remove('hidden');
}

function renderCustomRules() {
  const wrap = $('customRulesList');
  if (!state.draftRules.length) {
    wrap.innerHTML = `<div class="muted">暂无自定义模型单价规则，当前按内置表计算。</div>`;
    return;
  }
  wrap.innerHTML = state.draftRules
    .map(
      (r, idx) => `
    <div class="rule-item" data-idx="${idx}">
      <input type="text" data-k="pattern" value="${escHtml(r.pattern)}" placeholder="模型匹配 (如 gemini-4-*)" />
      <input type="number" data-k="contextWindow" value="${r.contextWindow || 1000000}" placeholder="窗口上限" title="上下文窗口上限" />
      <input type="number" step="0.01" data-k="inputPer1M" value="${r.inputPer1M}" placeholder="输入 $/M" title="输入 $/1M" />
      <input type="number" step="0.01" data-k="outputPer1M" value="${r.outputPer1M}" placeholder="输出 $/M" title="输出 $/1M" />
      <input type="number" step="0.01" data-k="cacheReadPer1M" value="${r.cacheReadPer1M}" placeholder="缓存 $/M" title="缓存命中 $/1M" />
      <button type="button" class="del-rule-btn" data-del="${idx}">删除</button>
    </div>`,
    )
    .join('');

  wrap.querySelectorAll('.rule-item').forEach((row) => {
    const idx = Number(row.dataset.idx);
    row.querySelectorAll('input').forEach((inp) => {
      inp.addEventListener('input', () => {
        const k = inp.dataset.k;
        state.draftRules[idx][k] = inp.type === 'number' ? Number(inp.value) : inp.value;
      });
    });
  });

  wrap.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.draftRules.splice(Number(btn.dataset.del), 1);
      renderCustomRules();
    });
  });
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
  const saved = await callTool('app_save_settings', payload);
  if (saved?.settings) state.settings = saved.settings;
  $('settingsModal').classList.add('hidden');
  await fetchDashboard({ forceSync: true });
}

async function exportUsage(format) {
  try {
    const res = await callTool('app_export_usage', buildQueryArgs({ format }));
    if (!res?.content) return;
    const blob = new Blob([res.content], { type: res.mimeType || 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = res.filename || `agy-usage.${format}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (err) {
    showBanner('error', `导出失败：${err?.message || '未知错误'}`);
  }
}

function updateRefreshAge() {
  if (state.loading) return;
  const sec = Math.max(0, Math.floor((Date.now() - state.lastRefreshedAt) / 1000));
  if (sec < 10) $('refreshTimeLabel').textContent = '刚刚';
  else if (sec < 60) $('refreshTimeLabel').textContent = `${sec}秒前`;
  else $('refreshTimeLabel').textContent = `${Math.floor(sec / 60)}分钟前`;
}

// =========================================================================
// Wire DOM Events
// =========================================================================
$('timeTriggerBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  if ($('timePopover').classList.contains('hidden')) openTimePopover();
  else closeTimePopover();
});

document.addEventListener('click', (e) => {
  const pop = $('timePopover');
  if (!pop.classList.contains('hidden') && !pop.contains(e.target) && !e.target.closest('#timeTriggerBtn')) {
    closeTimePopover();
  }
});

// Clicking any quick preset pill applies immediately (just like CC-Switch)
$('presetRow').addEventListener('click', (e) => {
  const btn = e.target.closest('.preset-pill');
  if (!btn) return;
  const p = btn.dataset.preset;
  state.preset = p;
  state.draftPreset = p;
  state.startMs = null;
  state.endMs = null;
  state.followNow = false;
  state.page = 1;
  closeTimePopover();
  fetchDashboard();
});

$('startBox').addEventListener('click', () => {
  state.activeDateField = 'start';
  syncPopoverUi();
});
$('endBox').addEventListener('click', () => {
  state.activeDateField = 'end';
  syncPopoverUi();
});

$('followNowCheck').addEventListener('change', (e) => {
  state.draftFollowNow = e.target.checked;
  if (state.draftFollowNow) state.draftEndMs = Date.now();
  syncPopoverUi();
});

$('calPrevBtn').addEventListener('click', () => {
  state.calMonth -= 1;
  if (state.calMonth < 0) {
    state.calMonth = 11;
    state.calYear -= 1;
  }
  renderCalendar();
});

$('calNextBtn').addEventListener('click', () => {
  state.calMonth += 1;
  if (state.calMonth > 11) {
    state.calMonth = 0;
    state.calYear += 1;
  }
  renderCalendar();
});

$('cancelTimeBtn').addEventListener('click', closeTimePopover);
$('applyTimeBtn').addEventListener('click', () => {
  const parsedStart = parseDateTimeInputs($('startDateInput').value, $('startTimeInput').value, state.draftStartMs);
  const parsedEnd = parseDateTimeInputs($('endDateInput').value, $('endTimeInput').value, state.draftEndMs);
  state.preset = state.draftPreset === 'all' ? 'all' : 'custom';
  state.startMs = parsedStart;
  state.endMs = parsedEnd;
  state.followNow = state.draftFollowNow;
  state.page = 1;
  closeTimePopover();
  fetchDashboard();
});

$('surfaceFilterGroup').addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-btn');
  if (!btn) return;
  state.surface = btn.dataset.surface;
  document.querySelectorAll('#surfaceFilterGroup .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
  state.page = 1;
  fetchDashboard();
});

$('roleFilterGroup').addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-btn');
  if (!btn) return;
  state.role = btn.dataset.role;
  document.querySelectorAll('#roleFilterGroup .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
  state.page = 1;
  fetchDashboard();
});

$('projectSelect').addEventListener('change', (e) => {
  state.project = e.target.value;
  state.page = 1;
  fetchDashboard();
});

$('modelSelect').addEventListener('change', (e) => {
  state.model = e.target.value;
  state.page = 1;
  fetchDashboard();
});

$('includeDeletedCheck').addEventListener('change', (e) => {
  state.includeDeleted = e.target.checked;
  state.page = 1;
  fetchDashboard();
});

$('clearConvFilterBtn').addEventListener('click', () => {
  state.conversationId = '';
  state.conversationTitleFilter = '';
  state.page = 1;
  fetchDashboard();
});

let searchTimer = null;
$('tableSearchInput').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  const val = e.target.value.trim();
  searchTimer = setTimeout(() => {
    state.search = val;
    state.page = 1;
    fetchDashboard();
  }, 220);
});

$('kpiGrid').addEventListener('click', (e) => {
  const card = e.target.closest('.kpi-card');
  if (!card) return;
  state.chartMetric = card.dataset.metric;
  if (state.dashboard) {
    renderKpis(state.dashboard.summary);
    renderBarChart(state.dashboard.chart);
  }
});

$('tabsBar').addEventListener('click', (e) => {
  const btn = e.target.closest('.tab-btn');
  if (!btn) return;
  state.activeTab = btn.dataset.tab;
  if (state.dashboard) {
    renderTabCounts(state.dashboard.tabs);
    renderActiveTable(state.dashboard.tabs);
  }
});

$('prevPageBtn').addEventListener('click', () => {
  if (state.page > 1) {
    state.page -= 1;
    fetchDashboard();
  }
});

$('nextPageBtn').addEventListener('click', () => {
  const maxP = state.dashboard?.tabs?.logs?.totalPages || 1;
  if (state.page < maxP) {
    state.page += 1;
    fetchDashboard();
  }
});

$('refreshBtn').addEventListener('click', () => fetchDashboard({ forceSync: true }));
$('rescanBtn').addEventListener('click', async () => {
  $('refreshTimeLabel').textContent = '重扫中…';
  try {
    await callTool('app_rescan_ledger', {});
    await fetchDashboard({ forceSync: true });
  } catch (err) {
    showBanner('error', `重扫失败：${err?.message || '未知错误'}`);
  }
});
$('exportCsvBtn').addEventListener('click', () => exportUsage('csv'));
$('exportJsonBtn').addEventListener('click', () => exportUsage('json'));

$('settingsBtn').addEventListener('click', openSettingsModal);
$('closeSettingsBtn').addEventListener('click', () => $('settingsModal').classList.add('hidden'));
$('cancelSettingsBtn').addEventListener('click', () => $('settingsModal').classList.add('hidden'));
$('saveSettingsBtn').addEventListener('click', saveSettings);
$('addRuleBtn').addEventListener('click', () => {
  state.draftRules.push({
    pattern: 'gemini-4-*',
    contextWindow: 1000000,
    inputPer1M: 2.0,
    outputPer1M: 12.0,
    cacheReadPer1M: 0.2,
  });
  renderCustomRules();
});

$('closeDetailBtn').addEventListener('click', () => $('convDetailModal').classList.add('hidden'));

// =========================================================================
// MCP Apps SDK Lifecycle (register handlers BEFORE connect!)
// =========================================================================
let receivedInitialToolResult = false;

app.ontoolinput = ({ arguments: args }) => {
  if (args?.preset) state.preset = args.preset;
  if (args?.surface) state.surface = args.surface;
  if (args?.role) state.role = args.role;
  if (args?.project) state.project = args.project;
  if (args?.model) state.model = args.model;
};

app.ontoolresult = (result) => {
  const payload = extractPayload(result);
  if (payload?.dashboard) {
    receivedInitialToolResult = true;
    hydratePayload(payload);
  }
};

app.onhostcontextchanged = (ctx) => {
  applyThemeContext(ctx);
};

async function boot() {
  await app.connect();
  state.connected = true;
  applyThemeContext(app.getHostContext());

  // Wait briefly for host-pushed ontoolresult before triggering fallback fetch to avoid double-query race
  setTimeout(() => {
    if (!receivedInitialToolResult && !state.dashboard) {
      fetchDashboard({ forceSync: false, autoFallback: true });
    }
  }, 150);

  setInterval(() => {
    updateRefreshAge();
    if (!document.hidden && state.followNow) {
      fetchDashboard();
    }
  }, 15000);
}

boot().catch((err) => {
  console.error('MCP App connect error:', err);
  showBanner('error', `无法连接到 Antigravity 宿主：${err?.message || '初始化失败'}`);
});
