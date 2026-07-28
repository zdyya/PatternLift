/* PatternLift 前端应用逻辑
 * 路由:hash-based(#dash/#new/#tasks/#usage/#settings)，支持浏览器前进后退
 * 数据:全部经 window.API(见 api.js),UI 不直连后端
 */
(function () {
  'use strict';

  const reduced = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  /* ================= 全局状态 ================= */
  const state = {
    user: null,
    models: [],
    stats: null,
    settings: null,
    tasks: [],
    notices: [],
    // 任务中心
    filter: 'all',
    srcFilter: 'all',
    page: 1,
    pageSize: 24,
    openTasks: new Set(),       // 展开详情的任务 id
    deliverySelected: new Set(), // 交付库勾选的任务 id
    deliveryView: 'grid',       // 交付库视图:grid | list
    // 新建提取(批量)
    srcMode: 'upload',
    uploadFiles: [],            // [{ uid, file, dataUrl, w, h, warn }]
    uploadSeq: 0,
    MAX_BATCH: 20,
    selectedModelId: null,
    selectedResolution: null,
    resolutions: [],            // 分辨率目录 [{id,name,px,desc}]
    // 导出设置(后处理，提取后可调，带预览);此处为默认值。导出恒为透明 PNG，还原母版比例
    exportCfg: { sizeMode: 'size', sizes: ['L'], wCm: 30, hCm: 40, dpi: '300', saturation: 'standard', bg: 'checker', craft: 'inkjet',
      outputs: { ecom: true, preview: true, master: true } },   // 三标准产物,可选
    exportIds: [],
    exportIdx: 0,         // 批量导出时当前预览的第几张
    exportSizesById: {},  // 每文件独立的尺码选择 {taskId:[尺码...]}
    previewSize: 'L',     // 当前预览的尺码(在已选尺码中)
    exportTab: 'board',   // board=打版尺寸刻度板 / fit=尺码预览
    // 放大对比快速质检队列
    viewerQueue: [],
    viewerIndex: 0,
    // 重跑弹窗
    rerunTask: null,
    rerunChoice: 'auto',
    rerunIsRetry: false,
    seenNoticeIds: new Set(),
    usagePeriod: 'month',
  };

  const PAGE_META = {
    dash: ['工作台', () => '概览与快捷入口'],
    new: ['新建提取', () => '本地上传 · 接口订阅，提交即返回，任务后台处理'],
    tasks: ['任务中心', () => '仅显示你本人提交的任务 · 状态自动刷新'],
    delivery: ['交付库', () => '质检合格、可交厂商打版的成品 · 支持批量下载'],
    usage: ['用量与账单', () => '即将上线'],
    settings: ['设置', () => '偏好与工作区配置'],
  };

  /* ================= 工具 ================= */
  function toast(msg, kind) {
    const el = document.createElement('div');
    el.className = 'toast';
    const color = kind === 'warn' ? 'var(--warning)' : kind === 'err' ? 'var(--danger)' : 'var(--success)';
    el.innerHTML = `<span class="tdot" style="background:${color}"></span><span></span>`;
    el.lastElementChild.textContent = msg;
    $('#toastHost').appendChild(el);
    setTimeout(() => el.remove(), 4000);
  }

  function burst(x, y) {
    if (reduced) return;
    const colors = ['#8b5cf6', '#22d3ee', '#34d399', '#5e7cf0'];
    for (let i = 0; i < 14; i++) {
      const c = document.createElement('div');
      c.className = 'chipfx';
      const a = Math.random() * Math.PI * 2, d = 24 + Math.random() * 40;
      c.style.left = x + 'px'; c.style.top = y + 'px';
      c.style.background = colors[i % colors.length];
      c.style.setProperty('--tx', Math.cos(a) * d + 'px');
      c.style.setProperty('--ty', (Math.sin(a) * d - 18) + 'px');
      c.style.setProperty('--r', (Math.random() * 200 - 100) + 'deg');
      document.body.appendChild(c);
      c.addEventListener('animationend', () => c.remove());
    }
  }

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /* ================= 路由 ================= */
  function currentRoute() {
    const h = location.hash.replace('#', '') || 'dash';
    return PAGE_META[h] ? h : 'dash';
  }
  function renderRoute() {
    const route = currentRoute();
    $$('.view').forEach((v) => v.classList.remove('active', 'enter'));
    const view = $('#view-' + route);
    view.classList.add('active');
    if (!reduced) { view.classList.add('enter'); setTimeout(() => view.classList.remove('enter'), 260); }
    $$('.nav-item').forEach((n) => {
      if (n.dataset.nav === route) n.setAttribute('aria-current', 'page');
      else n.removeAttribute('aria-current');
    });
    $('#pageTitle').textContent = PAGE_META[route][0];
    $('#pageSub').textContent = PAGE_META[route][1]();
    $('#workspace').scrollTop = 0;
    if (route === 'dash') renderDash();
    if (route === 'tasks') renderTasks();
    if (route === 'delivery') renderDelivery();
    if (route === 'usage') renderUsage();
    if (route === 'settings') renderSettings();
  }
  window.addEventListener('hashchange', renderRoute);

  /* ================= 顶栏 ================= */
  function initTopbar() {
    // 全局搜索:Enter 跳任务中心带关键词;⌘K/Ctrl+K 聚焦
    $('#globalSearch').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.value.trim()) {
        $('#taskSearch').value = e.target.value.trim();
        state.page = 1;
        location.hash = 'tasks';
        renderTasks();
        e.target.value = '';
      }
    });
    document.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        $('#globalSearch').focus();
      }
      if (e.key === 'Escape') {
        // 放大镜开着时,Esc 只退它这一层,不连带关导出弹窗
        if ($('#epZoomMask').classList.contains('open')) { closeZoom(); return; }
        closeMask('#rerunMask'); closeMask('#confirmMask'); closeMask('#viewerMask'); closeMask('#exportMask'); closePanels();
      }
    });

    $('#creditsBtn').addEventListener('click', () => { location.hash = 'settings'; });

    // 铃铛
    $('#bellBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      $('#avatarMenu').classList.remove('open');
      $('#bellPanel').classList.toggle('open');
    });
    $('#bellReadAll').addEventListener('click', async () => {
      await API.readAllNotifications();
      state.notices = [];
      renderBell();
    });

    // 头像菜单
    $('#avatarBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      $('#bellPanel').classList.remove('open');
      $('#avatarMenu').classList.toggle('open');
    });
    $$('.am-item[data-goto]').forEach((b) => b.addEventListener('click', () => {
      location.hash = b.dataset.goto;
      closePanels();
    }));
    $('#logoutBtn').addEventListener('click', async () => {
      try { await API.logout(); } catch (e) {}
      location.href = '/login';   // 清会话后回登录页
    });

    document.addEventListener('click', (e) => {
      if (!e.target.closest('.bell-wrap')) $('#bellPanel').classList.remove('open');
      if (!e.target.closest('.avatar-wrap')) $('#avatarMenu').classList.remove('open');
    });
  }
  function closePanels() {
    $('#bellPanel').classList.remove('open');
    $('#avatarMenu').classList.remove('open');
  }

  function renderBell() {
    const list = $('#bellList');
    if (!state.notices.length) {
      list.innerHTML = '<div class="bell-empty">暂无通知</div>';
      $('#bellCount').hidden = true;
      return;
    }
    list.innerHTML = state.notices.map((n) => `
      <button class="bell-item" data-task="${esc(n.task_id || '')}">
        <span class="bi-dot" style="background:${n.kind === 'ok' ? 'var(--success)' : 'var(--danger)'}"></span>
        <div><div class="bi-text">${esc(n.text)}</div><div class="bi-time">${esc(n.at)}</div></div>
      </button>`).join('');
    list.querySelectorAll('.bell-item').forEach((b) => b.addEventListener('click', () => {
      closePanels();
      if (b.dataset.task) {
        state.openTasks.add(b.dataset.task);
        location.hash = 'tasks';
        renderTasks();
      }
    }));
    const count = $('#bellCount');
    count.hidden = false;
    count.textContent = state.notices.length;
  }

  /* ================= 工作台 ================= */
  function renderDash() {
    if (state.user) $('#greeting').textContent = `${greetWord()}，${state.user.name}`;

    // 本月经营摘要条(真实聚合值,详情在用量页)
    const s = state.stats;
    if (s) {
      $('#usOutput').textContent = s.output_count != null ? `${s.output_count} 张` : '—';
      $('#usDur').textContent = s.avg_duration_s != null ? `${s.avg_duration_s}s` : '—';
      $('#usPrice').textContent = s.avg_price_usd != null ? `$${s.avg_price_usd}` : '—';
      $('#usPass').textContent = s.qc_pass_rate != null ? `${Math.round(s.qc_pass_rate * 100)}%` : '—';
    }

    // 待你质检(焦点):小图条,封顶 8 + "+N",点开进快速质检
    const pending = state.tasks.filter((t) => t.status === 'done' && t.qc === 'pending');
    $('#dashQcCount').textContent = pending.length ? `${pending.length} 张` : '';
    $('#dashQcGrid').innerHTML = pending.length
      ? thumbStripHTML(pending, 8)
      : '<div class="recent-empty">没有待质检的结果，都处理完了</div>';

    // 进行中:总数 + 最快 ETA,封顶 3 单行 + "+N"
    const active = state.tasks.filter((t) => t.status === 'queued' || t.status === 'processing');
    const fastest = active.reduce((m, t) => Math.min(m, t.eta_s || 60), Infinity);
    $('#dashActiveCount').textContent = active.length
      ? `${active.length} 张` + (isFinite(fastest) ? ` · 最快约 ${fastest}s` : '') : '';
    $('#dashActiveList').innerHTML = active.length
      ? active.slice(0, 3).map(dashActiveRow).join('')
        + (active.length > 3 ? `<div class="dash-more-row" data-goto-tasks>+${active.length - 3} 张处理中 · 去任务中心 →</div>` : '')
      : '<div class="recent-empty">当前没有进行中的任务</div>';

    // 最近交付:小图条
    const approved = state.tasks.filter((t) => t.status === 'done' && t.qc === 'approved');
    $('#dashDeliverGrid').innerHTML = approved.length
      ? thumbStripHTML(approved, 8)
      : '<div class="recent-empty">交付库还是空的，质检合格的结果会汇集到这里</div>';

    // 绑定:待质检缩略图 → 快速质检;溢出/交付 → 对应页
    $$('#dashQcGrid .tstrip-item').forEach((b) => b.addEventListener('click', () => openViewer(b.dataset.dashTask)));
    $('#dashQcGrid .tstrip-more')?.addEventListener('click', () => { location.hash = 'tasks'; });
    $$('#dashDeliverGrid .tstrip-item, #dashDeliverGrid .tstrip-more').forEach((b) => b.addEventListener('click', () => { location.hash = 'delivery'; }));
    $('#dashActiveList [data-goto-tasks]')?.addEventListener('click', () => { location.hash = 'tasks'; });
  }
  function thumbStripHTML(list, cap) {
    const items = list.slice(0, cap).map((t) => `
      <button class="tstrip-item" data-dash-task="${esc(t.id)}" title="${esc(t.file_name)}">
        <img src="${t.thumb_url || t.result_url}" alt="${esc(t.file_name)}">
      </button>`).join('');
    return items + (list.length > cap ? `<button class="tstrip-more">+${list.length - cap}</button>` : '');
  }
  function dashActiveRow(t) {
    const pct = ((t.progress || 0.02) * 100).toFixed(0);
    return `<div class="dash-active-item">
      <div class="dai-top"><span class="dai-name">${esc(t.file_name)}</span><span class="dai-stage">${esc(t.stage || '排队中')} · ~${t.eta_s || 40}s</span></div>
      <div class="prog-track"><div class="prog-fill" style="width:${pct}%"></div></div>
    </div>`;
  }

  /* ================= 用量与账单 ================= */
  function initUsage() {
    $('#usagePeriod').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
      state.usagePeriod = b.dataset.p;
      $('#usagePeriod').querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      renderUsage();
    }));
  }
  async function renderUsage() {
    const u = await API.getUsage(state.usagePeriod);
    const cards = [
      { k: '产量', en: 'Output', v: u.output_count, unit: ' 张', prev: u.prev.output_count, higherBetter: true },
      { k: '平均单价', en: 'Avg Price', v: u.avg_price_usd, prefix: '$', prev: u.prev.avg_price_usd, higherBetter: false },
      { k: '平均出稿', en: 'Avg Time', v: u.avg_duration_s, unit: 's', prev: u.prev.avg_duration_s, higherBetter: false },
      { k: '质检合格率', en: 'Pass Rate', v: Math.round(u.qc_pass_rate * 100), unit: '%', prev: Math.round(u.prev.qc_pass_rate * 100), higherBetter: true },
    ];
    $('#usageCards').innerHTML = cards.map((c) => {
      const flat = Math.abs(c.v - c.prev) < 1e-9;
      const rising = c.v > c.prev;
      const good = flat ? 'flat' : (rising === c.higherBetter ? 'up' : 'down');
      const diff = c.prev ? Math.abs((c.v - c.prev) / c.prev) * 100 : 0;
      const txt = flat ? '与上期持平' : `${rising ? '▲' : '▼'} ${diff.toFixed(1)}% vs 上期`;
      return `<div class="ucard">
        <div class="ucard-k">${c.k} <span class="en">${c.en}</span></div>
        <div class="ucard-v">${c.prefix || ''}${c.v}${c.unit || ''}</div>
        <div class="ucard-delta ${good}">${txt}</div>
      </div>`;
    }).join('');
    const max = Math.max(1, ...u.series.map((d) => d.output));
    $('#uchartCap').textContent = `${u.series.length} 天 · 共 ${u.output_count} 张`;
    $('#usageChart').innerHTML = u.series.map((d) =>
      `<div class="ubar" title="第 ${d.label} 天:${d.output} 张"><span style="height:${(d.output / max * 100).toFixed(1)}%"></span></div>`).join('');
    $('#usageModels').innerHTML = u.by_model.map((m) => `
      <div class="umodel-row">
        <span class="um-name">${esc(m.name)}</span>
        <span class="mono">${m.count} 张</span>
        <span class="mono">~${m.avg_s}s</span>
        <span class="mono">$${m.cost}</span>
      </div>`).join('');
  }
  function greetWord() {
    const h = new Date().getHours();
    return h < 6 ? '夜深了' : h < 12 ? '上午好' : h < 18 ? '下午好' : '晚上好';
  }

  /* ================= 新建提取 ================= */
  function initNewTask() {
    // 接入方式切换
    $$('.src-tab').forEach((tab) => tab.addEventListener('click', () => {
      state.srcMode = tab.dataset.src;
      $$('.src-tab').forEach((t) => t.setAttribute('aria-selected', String(t === tab)));
      ['upload', 'api'].forEach((m) => { $('#panel-' + m).hidden = m !== state.srcMode; });
      $('#sharedConfig').hidden = state.srcMode === 'api';
      updateSubmitState();
    }));

    // 上传(多选批量)
    const dz = $('#dropzone');
    const fileInput = $('#fileInput');
    dz.addEventListener('click', () => fileInput.click());
    dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
    dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('dragover'); });
    dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
    dz.addEventListener('drop', (e) => {
      e.preventDefault(); dz.classList.remove('dragover');
      if (e.dataTransfer.files.length) handleFiles(e.dataTransfer.files);
    });
    fileInput.addEventListener('change', () => { if (fileInput.files.length) handleFiles(fileInput.files); fileInput.value = ''; });
    $('#stageClear').addEventListener('click', () => { state.uploadFiles = []; renderStage(); updateSubmitState(); });

    // 模型下拉 → 联动输出分辨率(二级)。其余输出参数(尺寸/精度/背景)移到导出阶段
    $('#modelSelect').addEventListener('change', (e) => {
      state.selectedModelId = e.target.value;
      state.selectedResolution = null;   // 换模型后按新模型默认档重选
      renderModelSelect();
    });
    $('#resSelect').addEventListener('change', (e) => {
      state.selectedResolution = e.target.value;
      renderResHint();
    });

    $('#submitBtn').addEventListener('click', submitTask);

    // 接口订阅面板
    $$('#panel-api .copy-btn').forEach((b) => b.addEventListener('click', async () => {
      const integ = await API.getIntegration();
      const v = b.dataset.copy === 'endpoint' ? integ.endpoint : integ.secret;
      if (navigator.clipboard) await navigator.clipboard.writeText(v);
      toast('已复制到剪贴板');
    }));
    $('#apiAutoToggle').addEventListener('click', async function () {
      const next = this.getAttribute('aria-pressed') !== 'true';
      this.setAttribute('aria-pressed', String(next));
      await API.updateIntegration({ auto_extract: next });
      toast(next ? '已开启自动提取' : '已关闭自动提取，事件将只入队不执行', next ? 'ok' : 'warn');
    });
  }

  function handleFiles(fileList) {
    const files = Array.from(fileList);
    let rejected = 0;
    const room = state.MAX_BATCH - state.uploadFiles.length;
    if (files.length > room) {
      toast(`单次最多 ${state.MAX_BATCH} 张，已忽略超出的 ${files.length - room} 张`, 'warn');
    }
    files.slice(0, Math.max(0, room)).forEach((f) => {
      if (!/image\/(png|jpeg)/.test(f.type)) { rejected++; return; }
      if (f.size > 30 * 1024 * 1024) { rejected++; return; }
      const reader = new FileReader();
      reader.onload = (e) => {
        const dataUrl = e.target.result;
        const img = new Image();
        img.onload = () => {
          const warn = Math.min(img.width, img.height) < 1200;
          f._dataUrl = dataUrl; // mock 层使用;真实后端走 FormData，不读该字段
          state.uploadFiles.push({ uid: ++state.uploadSeq, file: f, dataUrl, w: img.width, h: img.height, warn });
          renderStage();
          updateSubmitState();
        };
        img.src = dataUrl;
      };
      reader.readAsDataURL(f);
    });
    if (rejected) toast(`${rejected} 个文件格式或大小不符，已跳过`, 'err');
  }

  function renderStage() {
    const list = state.uploadFiles;
    const head = $('#stageHead'), grid = $('#stageList');
    head.hidden = grid.hidden = list.length === 0;
    if (!list.length) return;
    const warnN = list.filter((x) => x.warn).length;
    $('#stageCount').textContent = `已添加 ${list.length} 张` + (warnN ? ` · ${warnN} 张分辨率偏低` : '');
    grid.innerHTML = list.map((x) => `
      <div class="stage-item ${x.warn ? 'warn' : ''}">
        <button class="stage-rm" data-uid="${x.uid}" aria-label="移除"><svg viewBox="0 0 12 12" fill="none"><path d="M3 3l6 6M9 3l-6 6" stroke-width="1.4" stroke-linecap="round"/></svg></button>
        ${x.warn ? '<span class="stage-warn">低清</span>' : ''}
        <img src="${x.dataUrl}" alt="">
        <div class="stage-name">${esc(x.file.name)}</div>
      </div>`).join('')
      + `<button class="stage-add" id="stageAdd" aria-label="继续添加"><svg width="18" height="18" viewBox="0 0 14 14" fill="none"><path d="M7 2.5v9M2.5 7h9" stroke-width="1.5" stroke-linecap="round"/></svg></button>`;
    grid.querySelectorAll('.stage-rm').forEach((b) => b.addEventListener('click', () => {
      state.uploadFiles = state.uploadFiles.filter((x) => x.uid !== Number(b.dataset.uid));
      renderStage(); updateSubmitState();
    }));
    $('#stageAdd').addEventListener('click', () => $('#fileInput').click());
  }

  function renderModelSelect() {
    const sel = $('#modelSelect');
    sel.innerHTML = state.models.map((m) =>
      `<option value="${esc(m.id)}" ${m.id === state.selectedModelId ? 'selected' : ''}>${esc(m.name)} · ~${m.eta_s}s · $${m.cost_usd}</option>`
    ).join('');
    const m = state.models.find((x) => x.id === state.selectedModelId);
    $('#modelHint').textContent = m ? m.desc : '';
    renderResSelect();
    updateEstimate();
  }
  // 二级联动:分辨率选项跟随当前模型的 resolutions;换模型后落到该模型默认档
  function renderResSelect() {
    const sel = $('#resSelect'); if (!sel) return;
    const m = state.models.find((x) => x.id === state.selectedModelId);
    const ids = (m && m.resolutions) || [];
    if (!ids.length) { sel.innerHTML = ''; sel.hidden = true; $('#resHint').textContent = ''; return; }
    sel.hidden = false;
    if (!ids.includes(state.selectedResolution)) state.selectedResolution = (m && m.default_res) || ids[ids.length - 1];
    const meta = (id) => state.resolutions.find((r) => r.id === id) || { id, name: id };
    sel.innerHTML = ids.map((id) => {
      const r = meta(id);
      const price = m && m.prices ? m.prices[id] : null;
      return `<option value="${esc(id)}" ${id === state.selectedResolution ? 'selected' : ''}>${esc(r.name)}${r.px ? ` · ~${r.px}px` : ''}${price != null ? ` · $${price}` : ''}${id === (m && m.default_res) ? ' · 默认' : ''}</option>`;
    }).join('');
    renderResHint();
  }
  function renderResHint() {
    const el = $('#resHint'); if (!el) return;
    const r = state.resolutions.find((x) => x.id === state.selectedResolution);
    el.textContent = r ? r.desc : '';
  }

  function currentCount() {
    if (state.srcMode === 'upload') return state.uploadFiles.length;
    return 0;
  }

  function updateEstimate() {
    const m = state.models.find((x) => x.id === state.selectedModelId);
    if (!m) return;
    const n = currentCount();
    $('#estTime').textContent = `~${m.eta_s}s / 张`;
    $('#estCost').textContent = n > 1
      ? `$${(m.cost_usd * n).toFixed(3)} · ${m.credits * n} credits(${n} 张)`
      : `$${m.cost_usd} · ${m.credits} credits`;
  }

  function updateSubmitState() {
    const btn = $('#submitBtn');
    const n = currentCount();
    btn.disabled = n === 0;
    btn.querySelector('span') && (btn.querySelector('span').textContent = n > 1 ? `开始提取 · ${n} 张` : '开始提取');
    updateEstimate();
  }

  async function submitTask() {
    const btn = $('#submitBtn');
    if (currentCount() === 0) return;
    btn.disabled = true;
    try {
      const items = state.uploadFiles.map((x) => ({ file: x.file, source: 'manual', modelId: state.selectedModelId, resolution: state.selectedResolution }));
      const created = await API.createBatch(items);
      toast(created.length > 1 ? `${created.length} 个任务已提交，排队中…` : `${created[0].file_name} 已提交，排队中…`);
      // 重置表单
      state.uploadFiles = [];
      renderStage();
      $('#fileInput').value = '';
      await refreshTasks();
      refreshStats();
      location.hash = 'tasks';
    } catch (err) {
      toast('提交失败:' + err.message, 'err');
    }
    updateSubmitState();
  }

  /* ================= 任务中心 ================= */
  function initTasks() {
    $$('.fchip[data-f]').forEach((c) => c.addEventListener('click', () => {
      state.filter = c.dataset.f; state.page = 1;
      $$('.fchip[data-f]').forEach((x) => x.setAttribute('aria-pressed', String(x === c)));
      renderTasks();
    }));
    $$('.fchip[data-s]').forEach((c) => c.addEventListener('click', () => {
      state.srcFilter = c.dataset.s; state.page = 1;
      $$('.fchip[data-s]').forEach((x) => x.setAttribute('aria-pressed', String(x === c)));
      renderTasks();
    }));
    $('#taskSearch').addEventListener('input', () => { state.page = 1; renderTasks(); });
    $('#pagePrev').addEventListener('click', () => { state.page--; renderTasks(); });
    $('#pageNext').addEventListener('click', () => { state.page++; renderTasks(); });
  }

  function filteredTasks() {
    const q = $('#taskSearch').value.trim().toLowerCase();
    return state.tasks.filter((t) => {
      const okF = state.filter === 'all'
        || (state.filter === 'active' && (t.status === 'queued' || t.status === 'processing'))
        || (state.filter === 'qc' && t.status === 'done' && t.qc === 'pending')
        || (state.filter === 'rejected' && t.status === 'done' && t.qc === 'rejected')
        // 失败列表只显示"还没被重试"的失败任务;重试后原任务由新任务接棒，移出此列表
        || (state.filter === 'failed' && t.status === 'failed' && !t.retried_by)
        || (['queued', 'processing', 'done'].includes(state.filter) && t.status === state.filter);
      const okS = state.srcFilter === 'all' || t.source === state.srcFilter;
      const okQ = !q || t.file_name.toLowerCase().includes(q);
      // 已入库(合格)的归交付库,任务中心一律不显示;打回后 qc 转回 pending 会重新出现
      return okF && okS && okQ && t.qc !== 'approved';
    });
  }

  function pillFor(status) {
    const map = { queued: ['pill-queued', '排队中'], processing: ['pill-processing', '处理中'], done: ['pill-done', '已完成'], failed: ['pill-failed', '失败'] };
    const [cls, label] = map[status];
    return `<span class="pill ${cls}"><i></i>${label}</span>`;
  }
  function srcChip(s) {
    const map = { api: ['src-api', 'API'], manual: ['src-manual', '上传'] };
    const [cls, label] = map[s] || map.manual;
    return `<span class="src-chip ${cls}">${label}</span>`;
  }
  function qcChip(t) {
    if (t.status !== 'done') return '';
    const map = { pending: ['src-qc-pending', '待质检'], approved: ['src-qc-approved', '已入库'], rejected: ['src-qc-rejected', '不合格'] };
    const [cls, label] = map[t.qc] || map.pending;
    return `<span class="src-chip ${cls}">${label}</span>`;
  }

  function renderTasks() {
    const list = filteredTasks();
    const pages = Math.max(1, Math.ceil(list.length / state.pageSize));
    state.page = Math.min(Math.max(1, state.page), pages);
    const pageList = list.slice((state.page - 1) * state.pageSize, state.page * state.pageSize);

    $('#taskRows').innerHTML = pageList.length ? pageList.map(rowHTML).join('') : '<div class="empty">没有匹配的任务</div>';
    $('#pagerInfo').textContent = `共 ${list.length} 个任务`;
    $('#pageNum').textContent = `${state.page} / ${pages}`;
    $('#pagePrev').disabled = state.page <= 1;
    $('#pageNext').disabled = state.page >= pages;
    $('#navTaskCount').textContent = state.tasks.filter((t) => t.status === 'queued' || t.status === 'processing').length || '';

    bindRowEvents();
  }

  function rowHTML(t) {
    let thumb;
    if (t.status === 'queued' || t.status === 'processing') {
      thumb = '<div class="tthumb-ph"><div class="halftone"><span></span><span></span><span></span><span></span></div></div>';
    } else if (t.status === 'failed') {
      thumb = '<div class="tthumb-ph"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="var(--danger)"><path d="M8 4.5v4.5M8 11.2v.1" stroke-width="1.4" stroke-linecap="round"/><circle cx="8" cy="8" r="6" stroke-width="1.2"/></svg></div>';
    } else {
      thumb = `<img class="tthumb" src="${t.thumb_url || t.result_url}" alt="">`;
    }

    let acts = '';
    if (t.status === 'done') {
      acts = `<button class="mini-btn" data-act="toggle" data-id="${esc(t.id)}" aria-label="展开详情"><svg viewBox="0 0 15 15" fill="none"><path d="M4 6l3.5 3.5L11 6" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
        <button class="mini-btn" data-act="download" data-id="${esc(t.id)}" aria-label="下载母版(质检核对用)" title="下载母版 PNG，用于质检核对;成品导出请到交付库"><svg viewBox="0 0 15 15" fill="none"><path d="M7.5 2.5v7M7.5 9.5L5 7M7.5 9.5L10 7" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 11.5v1a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1v-1" stroke-width="1.3" stroke-linecap="round"/></svg></button>`;
    } else if (t.status === 'failed') {
      // 已重试的失败任务不再给重试按钮(避免重复重试同一个死任务);未重试的才给
      acts = t.retried_by ? '' : `<button class="mini-btn" data-act="retry" data-id="${esc(t.id)}" aria-label="重试"><svg viewBox="0 0 15 15" fill="none"><path d="M12 7.5A4.5 4.5 0 1 1 10.8 4.3" stroke-width="1.3" stroke-linecap="round"/><path d="M12 2.5v3h-3" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg></button>`;
    } else {
      acts = `<button class="mini-btn" data-act="cancel" data-id="${esc(t.id)}" aria-label="取消任务"><svg viewBox="0 0 15 15" fill="none"><path d="M4 4l7 7M11 4l-7 7" stroke-width="1.3" stroke-linecap="round"/></svg></button>`;
    }

    const prog = t.status === 'processing' ? `
      <div class="prog">
        <div class="prog-track"><div class="prog-fill" style="width:${((t.progress || 0.02) * 100).toFixed(1)}%"></div></div>
        <div class="prog-label"><span>${esc(t.stage || '处理中')}</span><span>~${t.eta_s || 40}s</span></div>
      </div>` : '';

    let row = `
      <div class="trow ${t.status === 'processing' ? 'shimmer' : ''} ${t.status === 'done' ? 'clickable' : ''}" data-row="${esc(t.id)}">
        ${thumb}
        <div><div class="tname">${esc(t.file_name)}</div><div class="tid">${esc(t.id)}${srcChip(t.source)}${qcChip(t)}${t.rerun_of ? '<span class="src-chip src-rerun">重跑</span>' : ''}${t.retried_by ? '<span class="src-chip src-retried">已重试</span>' : ''}</div>${t.error ? `<div class="terr">${esc(t.error)}</div>` : ''}${t.warning ? `<div class="twarn">⚠ ${esc(t.warning)}</div>` : ''}</div>
        <div class="tmodel">${t.route === 'cv' ? 'CV 纯算法' : esc(t.model_name)}${t.route !== 'cv' && t.resolution ? `<span class="tres">${esc(t.resolution)}</span>` : ''}</div>
        <div>${pillFor(t.status)}${prog}</div>
        <div class="ttime">${esc(t.submitted_at)}</div>
        <div class="tacts">${acts}</div>
      </div>`;

    if (t.status === 'done' && state.openTasks.has(t.id)) {
      const crop = ['tl', 'tr', 'bl', 'br'].map((p) => `<span class="crop ${p}"><svg viewBox="0 0 14 14" fill="none"><path d="M1 1v6M1 1h6" stroke-width="1.3"/></svg></span>`).join('');
      row += `
        <div class="detail">
          <div class="compare">
            <div><span class="cmp-label">Original · 原图</span><div class="cmp-frame plain zoomable" data-act="viewer" data-id="${esc(t.id)}"><span class="zoom-hint"><svg width="13" height="13" viewBox="0 0 15 15" fill="none"><circle cx="6.5" cy="6.5" r="4" stroke-width="1.3"/><path d="M9.5 9.5L13 13M4.8 6.5h3.4M6.5 4.8v3.4" stroke-width="1.3" stroke-linecap="round"/></svg></span><img src="${t.original_url}" alt="原图"></div></div>
            <div><span class="cmp-label">Extracted · 提取结果</span><div class="cmp-frame zoomable" data-act="viewer" data-id="${esc(t.id)}">${crop}<span class="zoom-hint"><svg width="13" height="13" viewBox="0 0 15 15" fill="none"><circle cx="6.5" cy="6.5" r="4" stroke-width="1.3"/><path d="M9.5 9.5L13 13M4.8 6.5h3.4M6.5 4.8v3.4" stroke-width="1.3" stroke-linecap="round"/></svg></span><img src="${t.result_url}" alt="提取结果"></div></div>
          </div>
          <div class="meta-strip">
            <div class="meta"><div class="k">模型</div><div class="v">${esc(t.model_name)}${t.resolution ? ' · ' + esc(t.resolution) : ''}</div></div>
            <div class="meta"><div class="k">耗时</div><div class="v">${t.duration_s ? t.duration_s + 's' : '—'}</div></div>
            <div class="meta"><div class="k">尺寸</div><div class="v">${t.width ? t.width + ' × ' + t.height : '—'}</div></div>
            <div class="meta"><div class="k">成本</div><div class="v">$${t.cost_usd}</div></div>
            <div class="meta"><div class="k">格式</div><div class="v">PNG · 透明底</div></div>
            ${t.route ? `<div class="meta"><div class="k">通道</div><div class="v">${t.route === 'cv' ? 'CV 纯算法' : '生成模型'}</div></div>` : ''}
            ${t.rerun_of ? `<div class="meta"><div class="k">重跑自</div><div class="v" style="color:var(--warning)">${esc(t.rerun_of)}</div></div>` : ''}
            ${t.pattern_description ? `<div class="meta meta-wide"><div class="k">内容(供核对)</div><div class="v">${esc(t.pattern_description)}</div></div>` : ''}
            <div class="detail-acts">
              ${qcActions(t)}
              <button class="btn btn-ghost btn-s" data-act="viewer" data-id="${esc(t.id)}"><svg width="13" height="13" viewBox="0 0 15 15" fill="none" style="margin-right:2px"><circle cx="6.5" cy="6.5" r="4" stroke-width="1.3"/><path d="M9.5 9.5L13 13M4.8 6.5h3.4M6.5 4.8v3.4" stroke-width="1.3" stroke-linecap="round"/></svg>放大对比</button>
              <button class="btn btn-ghost btn-s" data-act="patch" data-id="${esc(t.id)}"><svg width="13" height="13" viewBox="0 0 14 14" fill="none" style="margin-right:2px"><path d="M9.5 2.5l2 2-6 6-2.5.5.5-2.5 6-6z" stroke-width="1.3" stroke-linejoin="round"/></svg>修补</button>
              <button class="btn btn-ghost btn-s" data-act="rerun" data-id="${esc(t.id)}">重跑</button>
            </div>
          </div>
        </div>`;
    }
    return row;
  }

  function qcActions(t) {
    if (t.qc === 'approved') {
      return `<span class="qc-note" style="color:var(--success)">✓ 已入交付库 <button class="link-btn" data-act="revoke" data-id="${esc(t.id)}">撤回</button></span>`;
    }
    if (t.qc === 'rejected') {
      return `<span class="qc-note" style="color:var(--danger)">✕ 不合格 <button class="link-btn" data-act="revoke" data-id="${esc(t.id)}">恢复质检</button></span>`;
    }
    return `<div class="qc-actions">
      <button class="qc-btn approve" data-act="approve" data-id="${esc(t.id)}"><svg viewBox="0 0 14 14" fill="none"><path d="M2.5 7.5L6 11l5.5-7" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>合格入库</button>
      <button class="qc-btn reject" data-act="reject" data-id="${esc(t.id)}"><svg viewBox="0 0 14 14" fill="none"><path d="M3.5 3.5l7 7M10.5 3.5l-7 7" stroke-width="1.5" stroke-linecap="round"/></svg>不合格</button>
    </div>`;
  }

  function bindRowEvents() {
    // 行点击(已完成任务)= 展开/收起详情;按钮点击不冒泡触发行为
    $$('#taskRows .trow.clickable').forEach((row) => row.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      toggleDetail(row.dataset.row);
    }));
    $$('#taskRows [data-act]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      const { act, id } = b.dataset;
      if (act === 'toggle') toggleDetail(id);
      if (act === 'download') downloadTask(id);
      if (act === 'cancel') confirmCancel(id);
      if (act === 'retry') openRerun(id, true);
      if (act === 'rerun') openRerun(id, false);
      if (act === 'approve') reviewTask(id, 'approved');
      if (act === 'reject') reviewTask(id, 'rejected');
      if (act === 'revoke') reviewTask(id, 'pending');
      if (act === 'viewer') openViewer(id);
      if (act === 'patch') openPatch(id);
    }));
  }

  function toggleDetail(id) {
    if (state.openTasks.has(id)) state.openTasks.delete(id);
    else state.openTasks.add(id);
    renderTasks();
  }

  function downloadTask(id) {
    const t = state.tasks.find((x) => x.id === id);
    if (!t || !t.result_url) return;
    const a = document.createElement('a');
    a.href = t.result_url;
    a.download = t.file_name.replace(/\.(png|jpe?g)$/i, '') + '_extracted.png';
    document.body.appendChild(a); a.click(); a.remove();
    toast('已开始下载 ' + a.download);
  }

  function confirmCancel(id) {
    openConfirm('取消任务', '任务将从队列移除，已消耗的排队时间不会计费。确认取消?', async () => {
      await API.cancelTask(id);
      toast('任务已取消', 'warn');
      await refreshTasks();
    });
  }

  /* ================= 质检 ================= */
  async function reviewTask(id, verdict, silent) {
    await API.reviewTask(id, verdict);
    const t = state.tasks.find((x) => x.id === id);
    if (t) t.qc = verdict;
    if (!silent) {
      if (verdict === 'approved') toast('已加入交付库');
      else if (verdict === 'rejected') toast('已标记不合格', 'warn');
      else if (verdict === 'pending') toast('已退回待质检', 'warn');
    }
    renderTasks();
    updateDeliveryCount();
  }

  /* ================= 交付库 ================= */
  function initDelivery() {
    $('#deliverSelectAll').addEventListener('change', (e) => {
      const approved = approvedTasks();
      if (e.target.checked) approved.forEach((t) => state.deliverySelected.add(t.id));
      else state.deliverySelected.clear();
      renderDelivery();
    });
    $('#deliverDownload').addEventListener('click', batchDownload);
    $('#deliverRemove').addEventListener('click', batchRemove);
    $('#deliverViewToggle').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
      state.deliveryView = b.dataset.dv;
      $('#deliverViewToggle').querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      renderDelivery();
    }));
  }

  function approvedTasks() {
    return state.tasks.filter((t) => t.status === 'done' && t.qc === 'approved');
  }

  function updateDeliveryCount() {
    const n = approvedTasks().length;
    $('#navDeliveryCount').textContent = n || '';
  }

  function renderDelivery() {
    const list = approvedTasks();
    // 清理已不在库中的勾选
    const ids = new Set(list.map((t) => t.id));
    state.deliverySelected.forEach((id) => { if (!ids.has(id)) state.deliverySelected.delete(id); });

    const grid = $('#deliverGrid');
    if (!list.length) {
      grid.className = 'deliver-grid';
      grid.innerHTML = '<div class="deliver-empty">交付库还是空的。到<button class="link-btn" data-goto-tasks>任务中心</button>把质检合格的结果标记「合格入库」，它们会汇集到这里。</div>';
      grid.querySelector('[data-goto-tasks]')?.addEventListener('click', () => { location.hash = 'tasks'; });
      $('#deliverHint').textContent = '';
    } else {
      const isList = state.deliveryView === 'list';
      grid.className = isList ? 'deliver-list' : 'deliver-grid';
      grid.innerHTML = list.map((t) => {
        const sel = state.deliverySelected.has(t.id);
        const time = t.completed_at || t.submitted_at || '';
        const dim = t.width ? t.width + '×' + t.height : '';
        const check = '<svg viewBox="0 0 12 12" fill="none"><path d="M2 6.5L5 9.5L10 3" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
        const expBtn = `<button class="dz-export" data-export="${esc(t.id)}" title="直接导出这一张">导出</button>`;
        if (isList) {
          return `
            <div class="dlist-row ${sel ? 'selected' : ''}" data-id="${esc(t.id)}">
              <span class="dlist-check">${check}</span>
              <img class="dlist-thumb" src="${t.result_url}" alt="">
              <div class="dlist-name">${esc(t.file_name)}</div>
              <div class="dlist-model mono">${esc(t.model_name)}</div>
              <div class="dlist-time mono">${esc(time)}</div>
              <div class="dlist-dim mono">${dim}</div>
              ${expBtn}
            </div>`;
        }
        return `
          <div class="dcard ${sel ? 'selected' : ''}" data-id="${esc(t.id)}">
            <div class="dcard-thumb">
              <div class="dcard-check">${check}</div>
              <img src="${t.result_url}" alt="${esc(t.file_name)}">
              ${expBtn}
            </div>
            <div class="dcard-meta">
              <div class="dcard-name">${esc(t.file_name)}</div>
              <div class="dcard-sub"><span>${esc(t.model_name)}</span><span>${esc(time)}</span></div>
            </div>
          </div>`;
      }).join('');
      // 直接导出:不需先勾选
      grid.querySelectorAll('[data-export]').forEach((b) => b.addEventListener('click', (e) => {
        e.stopPropagation();
        openExport([b.dataset.export]);
      }));
      grid.querySelectorAll('[data-id]').forEach((c) => c.addEventListener('click', () => {
        const id = c.dataset.id;
        if (state.deliverySelected.has(id)) state.deliverySelected.delete(id);
        else state.deliverySelected.add(id);
        renderDelivery();
      }));
      $('#deliverHint').textContent = `${list.length} 张已入库 · 勾选后可批量导出，交厂商打版`;
    }

    const selCount = state.deliverySelected.size;
    $('#deliverCount').textContent = `已选 ${selCount} 张`;
    $('#deliverDownload').disabled = selCount === 0;
    $('#deliverRemove').disabled = selCount === 0;
    const all = $('#deliverSelectAll');
    all.checked = list.length > 0 && selCount === list.length;
    all.indeterminate = selCount > 0 && selCount < list.length;
    updateDeliveryCount();
  }

  function selectedDeliveryTasks() {
    return approvedTasks().filter((t) => state.deliverySelected.has(t.id));
  }

  function batchDownload() {
    const picked = selectedDeliveryTasks();
    if (!picked.length) return;
    openExport(picked.map((t) => t.id));
  }

  // 把处理好的文件写盘:优先目录选择器(Chrome/Edge)，否则逐个下载
  async function saveBlobs(items) {
    if (window.showDirectoryPicker && items.length > 1) {
      try {
        const dir = await window.showDirectoryPicker({ mode: 'readwrite' });
        let ok = 0;
        for (const it of items) {
          try {
            const handle = await dir.getFileHandle(it.name, { create: true });
            const w = await handle.createWritable();
            await w.write(it.blob); await w.close(); ok++;
          } catch (e) { /* 跳过单张失败 */ }
        }
        toast(`已保存 ${ok} 张到所选文件夹`);
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') return;
      }
    }
    for (const it of items) {
      const url = URL.createObjectURL(it.blob);
      const a = document.createElement('a');
      a.href = url; a.download = it.name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      await new Promise((r) => setTimeout(r, 250));
    }
    toast(items.length > 1 ? `已下载 ${items.length} 张到默认下载目录` : `已下载 ${items[0].name}`);
  }

  function batchRemove() {
    const picked = selectedDeliveryTasks();
    if (!picked.length) return;
    openConfirm('打回质检', `将 ${picked.length} 张从交付库打回待质检，不影响原始结果。确认?`, async () => {
      const ids = picked.map((t) => t.id);
      await API.reviewBatch(ids, 'pending');
      state.tasks.forEach((t) => { if (ids.includes(t.id)) t.qc = 'pending'; });
      state.deliverySelected.clear();
      toast(`已打回 ${ids.length} 张到待质检`, 'warn');
      renderDelivery();
      if (currentRoute() === 'tasks') renderTasks();
    });
  }

  /* ================= 导出设置(cm 尺寸 + 刻度板/上身预览 + 参照表 + 批量) ================= */
  const SAT = { standard: 1, natural: 0.82, vivid: 1.3, rich: 1.6 };
  const CM_MIN = 0.2, DPI_MIN = 72, DPI_MAX = 400;   // 平台级约束(与 SPU 无关)
  const PROD_DPI = 75;   // 生产线要求的最低交付 DPI，低于此在导出预览软提示

  /* SPU(版型)配置:尺码适配公式按 SPU 维护,一处可扩展多套。见 docs/尺码适配公式.md
   * 每个 SPU 自带:尺码表(胸围驱动缩放 + 肩宽/衣长/袖长供画版型)、基准码、阻尼系数 k、各工艺基准框与平台上限。
   * 本地固定 常规 T-shirt;后续加卫衣/长袖等只需在此新增一项。k 待生产确认。 */
  const SPUS = {
    tshirt: {
      name: '常规 T-shirt', baseSize: 'XL', k: 0.35,
      sizes: {
        S: { chest: 92, shoulder: 43, length: 71, sleeve: 22 },
        M: { chest: 102, shoulder: 45, length: 74, sleeve: 22 },
        L: { chest: 112, shoulder: 48, length: 76, sleeve: 23 },
        XL: { chest: 122, shoulder: 51, length: 79, sleeve: 23 },
        '2XL': { chest: 132, shoulder: 53, length: 82, sleeve: 25 },
        '3XL': { chest: 142, shoulder: 56, length: 84, sleeve: 25 },
        '4XL': { chest: 152, shoulder: 58, length: 87, sleeve: 26 },
        '5XL': { chest: 162, shoulder: 61, length: 89, sleeve: 27 },
      },
      crafts: {
        inkjet: { name: '直喷', maxW: 45, maxH: 58, envW: 40, envH: 53 },
        transfer: { name: '烫画', maxW: 40, maxH: 58, envW: 38, envH: 58 },
      },
    },
  };
  const ACTIVE_SPU = 'tshirt';
  const SPU = SPUS[ACTIVE_SPU];
  window.PL_SPU = SPU;                                  // 供 fitpreview 画版型/工艺框
  // 从 SPU 派生的便捷量(其余代码沿用这些名字,改 SPU 即联动)
  const SIZE_ORDER = Object.keys(SPU.sizes);
  const CHEST_CM = Object.fromEntries(SIZE_ORDER.map((k) => [k, SPU.sizes[k].chest]));
  const BASE_CHEST = SPU.sizes[SPU.baseSize].chest, GRADE_K = SPU.k;
  const CRAFTS = SPU.crafts;
  // 允许旋转 → 长短边分别比对上限即可
  function fitsCraft(wCm, hCm, craftKey) {
    const c = CRAFTS[craftKey] || CRAFTS.inkjet;
    const lo = Math.min(wCm, hCm), hi = Math.max(wCm, hCm);
    const limLo = Math.min(c.maxW, c.maxH), limHi = Math.max(c.maxW, c.maxH);
    if (lo < CM_MIN || hi < CM_MIN) return { ok: false, why: '低于最小 0.2cm' };
    if (lo > limLo || hi > limHi) return { ok: false, why: `超工艺上限 ${c.maxW}×${c.maxH}cm` };
    return { ok: true };
  }
  let epImage = null;   // 当前预览用的印花图(已加载)

  const cmToPx = (cm, dpi) => Math.round(cm / 2.54 * dpi);
  function gcd(a, b) { a = Math.round(a); b = Math.round(b); while (b) { const t = b; b = a % b; a = t; } return a || 1; }
  // 母版长宽比(短边/长边);未加载时按竖版占位
  function srcAspect() {
    if (epImage && epImage.naturalWidth) return { w: epImage.naturalWidth, h: epImage.naturalHeight };
    return { w: 3, h: 4 };
  }
  // 尺码适配:设计自身比例套 XL 基准框 → 按胸围阻尼放大 → 超平台上限按自身比例封顶
  function gradePrint(sizeLabel, craftKey) {
    const c = CRAFTS[craftKey] || CRAFTS.inkjet, a = srcAspect();
    const sL = Math.min(c.envW / a.w, c.envH / a.h);   // XL 码:contain-fit 进基准框
    let w = a.w * sL, h = a.h * sL;
    const chest = CHEST_CM[sizeLabel] != null ? CHEST_CM[sizeLabel] : BASE_CHEST;
    const factor = 1 + GRADE_K * (chest - BASE_CHEST) / BASE_CHEST;
    w *= factor; h *= factor;
    const cs = Math.min(1, c.maxW / w, c.maxH / h);    // 仅超上限才 clamp,保持比例
    return { wCm: +(w * cs).toFixed(1), hCm: +(h * cs).toFixed(1), capped: cs < 1 };
  }
  // 当前配置下参与导出的尺寸列表:[{label, wCm, hCm, capped}]
  function exportSizes(cfg) {
    if (cfg.sizeMode === 'manual') return [{ label: '手动', wCm: cfg.wCm, hCm: cfg.hCm }];
    return SIZE_ORDER.filter((s) => cfg.sizes.includes(s)).map((code) => ({ label: code, ...gradePrint(code, cfg.craft) }));
  }
  function curExportId() { return state.exportIds[state.exportIdx]; }
  // 某文件参与导出的尺寸(尺码逐图独立;手动模式为全局单张自定义)
  function sizesForTask(id, cfg) {
    if (cfg.sizeMode === 'manual') return [{ label: '手动', wCm: cfg.wCm, hCm: cfg.hCm }];
    const sel = state.exportSizesById[id] || cfg.sizes || [];
    return SIZE_ORDER.filter((s) => sel.includes(s)).map((code) => ({ label: code, ...gradePrint(code, cfg.craft) }));
  }
  // cm → 像素:目标 cm×DPI,但不超采(不超过母版原生长边)也不超 4K。effDpi=实际精度
  function pxDims(wCm, hCm, dpi) {
    let w = cmToPx(wCm, +dpi), h = cmToPx(hCm, +dpi);
    const targetLong = Math.max(w, h);
    const srcLong = (epImage && epImage.naturalWidth) ? Math.max(epImage.naturalWidth, epImage.naturalHeight) : Infinity;
    const limit = Math.min(4096, srcLong);       // 4K 与母版取更小
    let effDpi = +dpi, cap4k = false, srcCap = false;
    if (targetLong > limit) {
      const s = limit / targetLong;
      w = Math.round(w * s); h = Math.round(h * s); effDpi = Math.round(effDpi * s);
      srcCap = srcLong < 4096 && limit === srcLong;  // 被母版限制(源不足)
      cap4k = !srcCap;
    }
    return { w, h, effDpi, cap4k, srcCap, capped: cap4k || srcCap, lowDpi: effDpi < DPI_MIN };
  }
  function ratioText(wCm, hCm) { const g = gcd(wCm * 10, hCm * 10); return `${Math.round(wCm * 10 / g)}:${Math.round(hCm * 10 / g)}`; }

  function initExport() {
    const mask = $('#exportMask');
    // bg 只影响画板(且在 fit 页隐藏);craft/dpi/sat 影响两个页 → 用 refreshExport 同步 Tab2
    [['#expDpi', 'dpi'], ['#expSaturation', 'saturation'], ['#expBg', 'bg'], ['#expCraft', 'craft']].forEach(([sel, key]) => {
      $(sel).querySelectorAll('button').forEach((btn) => btn.addEventListener('click', () => {
        $(sel).querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', 'false'));
        btn.setAttribute('aria-pressed', 'true');
        state.exportCfg[key] = btn.dataset.v;
        refreshExport();
      }));
    });
    // 尺码多选:至少保留一个(自定义模式下禁用)
    $('#expSizes').querySelectorAll('button').forEach((btn) => btn.addEventListener('click', () => {
      if (state.exportCfg.sizeMode === 'manual') return;
      const v = btn.dataset.v, cur = state.exportCfg.sizes;
      const next = cur.includes(v) ? cur.filter((x) => x !== v) : [...cur, v];   // 允许全部取消，全空时锁下载
      state.exportCfg.sizes = next;
      if (curExportId()) state.exportSizesById[curExportId()] = next.slice();   // 写回当前文件的尺码
      $('#expSizes').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(next.includes(b.dataset.v))));
      refreshExport();
    }));
    const applyAll = $('#expSizeApplyAll');
    if (applyAll) applyAll.addEventListener('click', () => {
      const cur = (state.exportSizesById[curExportId()] || state.exportCfg.sizes || []).slice();
      state.exportIds.forEach((id) => { state.exportSizesById[id] = cur.slice(); });
      toast(`已把当前尺码应用到全部 ${state.exportIds.length} 个文件`);
      renderExportPreview();
    });
    // 自定义尺寸:关=尺码自动(W×H 只读参考);开=手动输入,尺码停用
    $('#expCustom').addEventListener('change', (e) => {
      state.exportCfg.sizeMode = e.target.checked ? 'manual' : 'size';
      syncSizeInputs();
      refreshExport();
    });
    // 预览 Tab:打版尺寸 / 尺码预览
    $$('.ep-tab').forEach((t) => t.addEventListener('click', () => { switchExportTab(t.dataset.eptab); }));
    const clampCm = (v) => Math.max(1, Math.min(200, Math.round(+v || 1)));
    $('#expWCm').addEventListener('input', (e) => { state.exportCfg.wCm = clampCm(e.target.value); renderExportPreview(); });
    $('#expHCm').addEventListener('input', (e) => { state.exportCfg.hCm = clampCm(e.target.value); renderExportPreview(); });
    $('#exportClose').addEventListener('click', () => closeMask('#exportMask'));
    $('#exportCancel').addEventListener('click', () => closeMask('#exportMask'));
    $('#exportDownload').addEventListener('click', doExportDownload);
    $('#epStrip').addEventListener('click', (e) => {
      const b = e.target.closest('.ep-thumb'); if (!b) return;
      setExportPreview(+b.dataset.idx);
    });
    // 导出内容:三标准产物勾选
    $('#expOutputs').querySelectorAll('input').forEach((chk) => chk.addEventListener('change', () => {
      state.exportCfg.outputs[chk.dataset.out] = chk.checked;
      renderExportPreview();
    }));
    // 全屏放大镜(打版板 / 尺码预览)
    $$('.ep-zoom').forEach((b) => b.addEventListener('click', () => openZoom(b.dataset.zoom)));
    $('#epZoomClose').addEventListener('click', closeZoom);
    $('#epZoomMask').addEventListener('click', (e) => { if (e.target === $('#epZoomMask')) closeZoom(); });
    // 放大镜内的滚轮/触控板捏合只缩放预览内容,拦截事件不让它冒泡成浏览器页面缩放
    const zh = $('#epZoomHolder');
    zh.style.overflow = 'hidden';
    zh.addEventListener('wheel', (e) => {
      e.preventDefault();
      const rect = zh.getBoundingClientRect();
      const cx = e.clientX - rect.left - rect.width / 2;
      const cy = e.clientY - rect.top - rect.height / 2;
      const ns = Math.min(8, Math.max(1, epZoomView.s * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
      const r = ns / epZoomView.s;
      epZoomView.x = cx - (cx - epZoomView.x) * r;
      epZoomView.y = cy - (cy - epZoomView.y) * r;
      epZoomView.s = ns;
      if (ns <= 1.001) { epZoomView.s = 1; epZoomView.x = 0; epZoomView.y = 0; }
      applyEpZoom();
    }, { passive: false });
    zh.addEventListener('dblclick', resetEpZoom);
    zh.addEventListener('mousedown', (e) => {
      if (epZoomView.s <= 1.001) return;
      e.preventDefault();
      let lx = e.clientX, ly = e.clientY;
      zh.classList.add('grabbing');
      const move = (ev) => { epZoomView.x += ev.clientX - lx; epZoomView.y += ev.clientY - ly; lx = ev.clientX; ly = ev.clientY; applyEpZoom(); };
      const up = () => { zh.classList.remove('grabbing'); document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); };
      document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
    });
    // 尺码预览 pill:切换画板预览的尺码(不影响导出选择)
    $('#epBoardSizes').addEventListener('click', (e) => {
      const b = e.target.closest('.ep-spill'); if (!b) return;
      state.previewSize = b.dataset.size;
      renderExportPreview();
      if (state.exportTab === 'fit') openFitPreview();
    });
    mask.addEventListener('click', (e) => { if (e.target === mask) closeMask('#exportMask'); });
  }

  function currentExportTask() {
    return state.tasks.find((t) => t.id === state.exportIds[state.exportIdx]) ||
           state.tasks.find((t) => t.id === state.exportIds[0]);
  }
  // 加载当前预览任务的图,加载完刷新预览
  function loadEpImage() {
    const t = currentExportTask(); if (!t) return;
    epImage = new Image(); epImage.crossOrigin = 'anonymous';
    epImage.onload = () => { if ($('#exportMask').classList.contains('open')) { renderExportPreview(); if (state.exportTab === 'fit') openFitPreview(); } };
    epImage.src = t.result_url;
  }
  // 批量预览:切换到第 idx 张
  function setExportPreview(idx) {
    state.exportIdx = Math.max(0, Math.min(state.exportIds.length - 1, idx));
    // 切到该文件:载入它自己的尺码选择并同步 chips
    const sel = state.exportSizesById[curExportId()];
    if (sel && state.exportCfg.sizeMode === 'size') {
      state.exportCfg.sizes = sel.slice();
      const es = $('#expSizes'); if (es) es.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(sel.includes(b.dataset.v))));
    }
    renderStrip();
    loadEpImage();
    renderExportPreview();
    if (state.exportTab === 'fit') openFitPreview();
  }
  // 缩略图胶片条(仅多选时显示)
  function renderStrip() {
    const strip = $('#epStrip'); if (!strip) return;
    const scope = $('#expSizeScope'); if (scope) scope.hidden = state.exportIds.length <= 1;   // 尺码逐图提示仅多文件时显示
    if (state.exportIds.length <= 1) { strip.hidden = true; strip.innerHTML = ''; return; }
    strip.hidden = false;
    strip.innerHTML = state.exportIds.map((id, i) => {
      const t = state.tasks.find((x) => x.id === id);
      const src = t ? (t.thumb_url || t.result_url) : '';
      return `<button class="ep-thumb ${i === state.exportIdx ? 'on' : ''}" data-idx="${i}" title="${esc(t ? t.file_name : '')}"><img src="${esc(src)}" alt=""></button>`;
    }).join('');
  }

  function openExport(ids) {
    if (!ids.length) return;
    state.exportIds = ids;
    state.exportIdx = 0;
    // 每文件初始化尺码:已有则沿用,否则用当前默认 sizes
    ids.forEach((id) => { if (!state.exportSizesById[id]) state.exportSizesById[id] = (state.exportCfg.sizes || ['L']).slice(); });
    state.exportCfg.sizes = (state.exportSizesById[ids[0]] || ['L']).slice();
    const cfg0 = state.exportCfg;
    state.previewSize = (cfg0.sizeMode === 'size' && cfg0.sizes[0]) ? cfg0.sizes[0] : 'L';
    const first = state.tasks.find((t) => t.id === ids[0]);
    if (!first) return;
    $('#exportTitle').textContent = ids.length > 1 ? `导出设置 · ${ids.length} 张` : `导出设置 · ${first.file_name}`;
    $('#exportScope').textContent = ids.length > 1 ? `设置将应用到所选 ${ids.length} 张` : '';
    loadEpImage();
    const cfg = state.exportCfg;
    $('#expCustom').checked = cfg.sizeMode === 'manual';
    $('#expSizes').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(cfg.sizes.includes(b.dataset.v))));
    [['#expDpi', 'dpi'], ['#expSaturation', 'saturation'], ['#expBg', 'bg'], ['#expCraft', 'craft']].forEach(([sel, key]) => {
      $(sel).querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === cfg[key])));
    });
    $('#expOutputs').querySelectorAll('input').forEach((chk) => { chk.checked = !!cfg.outputs[chk.dataset.out]; });
    renderStrip();
    switchExportTab('board');
    syncSizeInputs();
    renderExportPreview();
    $('#exportMask').classList.add('open');
  }

  // 切换预览 Tab:打版尺寸(默认) / 尺码预览(全宽工作台)
  function switchExportTab(tab) {
    state.exportTab = tab;
    $$('.ep-tab').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.eptab === tab)));
    $('#epPaneBoard').hidden = tab !== 'board';
    $('#epPaneFit').hidden = tab !== 'fit';
    if (tab === 'fit') openFitPreview();
  }
  // 配置变更后刷新:重算预览,若在尺码预览页则重开试穿视图
  function refreshExport() {
    renderExportPreview();
    if (state.exportTab === 'fit') openFitPreview();
  }
  // 当前预览的主尺码(供全屏放大用)
  function currentPrim() {
    const cfg = state.exportCfg, sizes = exportSizes(cfg);
    if (!sizes.length) return null;
    const prim = (cfg.sizeMode === 'size' && sizes.find((s) => s.label === state.previewSize)) || sizes[0];
    return { prim, ok: fitsCraft(prim.wCm, prim.hCm, cfg.craft).ok };
  }
  // 全屏放大镜自有的缩放/平移态(与浏览器页面缩放隔离,不共享)
  const epZoomView = { s: 1, x: 0, y: 0 };
  function applyEpZoom() {
    const el = $('#epZoomHolder').firstElementChild;
    if (el) { el.style.transformOrigin = 'center center'; el.style.transform = `translate(${epZoomView.x}px,${epZoomView.y}px) scale(${epZoomView.s})`; }
  }
  function resetEpZoom() { epZoomView.s = 1; epZoomView.x = 0; epZoomView.y = 0; applyEpZoom(); }
  // 全屏放大:board=重绘大刻度板 / fit=克隆放大衣服 SVG(静态查看)
  function openZoom(kind) {
    const holder = $('#epZoomHolder'); holder.innerHTML = '';
    const cp = currentPrim(), cfg = state.exportCfg;
    if (kind === 'board') {
      const cv = document.createElement('canvas'); holder.appendChild(cv);
      const availW = Math.min(window.innerWidth - 100, 1100), availH = window.innerHeight - 200;
      renderBoard(cp ? cp.prim : null, cp ? cp.ok : false, cv, availW, availH);
      $('#epZoomTitle').textContent = '打版尺寸' + (cp && cfg.sizeMode === 'size' ? ` · ${cp.prim.label} 码` : '');
    } else {
      const clone = $('#fpStage').cloneNode(true); clone.removeAttribute('id');
      clone.style.width = Math.min(window.innerWidth - 100, 820) + 'px';
      clone.style.height = (window.innerHeight - 200) + 'px';
      holder.appendChild(clone);
      $('#epZoomTitle').textContent = '尺码预览' + (cp && cfg.sizeMode === 'size' ? ` · ${cp.prim.label} 码` : '');
    }
    resetEpZoom();
    $('#epZoomMask').classList.add('open');
  }
  function closeZoom() { $('#epZoomMask').classList.remove('open'); $('#epZoomHolder').innerHTML = ''; }

  // 用当前导出上下文启动尺码预览:主尺码衣型 + 打版 cm 尺寸 + 任务提取图
  function openFitPreview() {
    const cfg = state.exportCfg;
    const sizes = exportSizes(cfg);
    // 初始码 = 当前预览指针(和刻度板一致)
    const prim = (cfg.sizeMode === 'size' && sizes.find((s) => s.label === state.previewSize)) || sizes[0];
    const label = (cfg.sizeMode === 'size' && prim) ? prim.label : 'L';
    const wCm = prim ? prim.wCm : cfg.wCm, hCm = prim ? prim.hCm : cfg.hCm;
    const cur = currentExportTask();
    window.FitPreview.open({
      imgUrl: cur ? cur.result_url : '',
      imgPxW: epImage && epImage.naturalWidth ? epImage.naturalWidth : 0,
      imgPxH: epImage && epImage.naturalHeight ? epImage.naturalHeight : 0,
      craft: cfg.craft,
      sizeLabel: cfg.sizeMode === 'manual' ? 'XL' : label,   // 自定义时用 XL 基准版型当模特
      wCm, hCm, mannequin: cfg.sizeMode === 'manual', bg: cfg.bg,   // 衬底 → 衣服颜色
    });
  }

  // 尺码自动 ↔ 自定义:切换 W×H 输入可编辑性与尺码 chips 可点性
  function syncSizeInputs() {
    const custom = state.exportCfg.sizeMode === 'manual';
    $('#expWCm').disabled = !custom;
    $('#expHCm').disabled = !custom;
    $('#expSizes').classList.toggle('is-locked', custom);
    $('#expManualRow').classList.toggle('is-ref', !custom);
  }

  // 导出前的文件名清单(命名与 doExportDownload 一致,尺码写在名里)
  function exportFileNames() {
    const cfg = state.exportCfg, o = cfg.outputs;
    const names = [];
    for (const id of state.exportIds) {
      const t = state.tasks.find((x) => x.id === id); if (!t) continue;
      const base = designBase(t.file_name);
      const sizes = sizesForTask(id, cfg).filter((s) => fitsCraft(s.wCm, s.hCm, cfg.craft).ok);
      if (o.ecom) names.push(`${base}_电商图.png`);
      for (const s of sizes) {
        if (o.master) names.push(`${base}_生产图_${sizeTag(cfg, s)}.png`);
        if (o.preview) names.push(`${base}_预览图_${sizeTag(cfg, s)}.png`);
      }
    }
    return names;
  }
  function updateExportFileList() {
    const el = $('#epFileList'); if (!el) return;
    const names = exportFileNames();
    if ($('#epFileCount')) $('#epFileCount').textContent = `共 ${names.length} 个`;
    el.innerHTML = names.length ? names.map((n) => `<div>${esc(n)}</div>`).join('') : '<div>(未选产物或尺码)</div>';
  }
  function renderExportPreview() {
    const cfg = state.exportCfg;
    updateExportFileList();
    const craft = CRAFTS[cfg.craft] || CRAFTS.inkjet;
    const sizes = exportSizes(cfg);
    const warn = $('#exportWarn'), btn = $('#exportDownload');
    $('#expCraftHint').textContent = `${craft.name} · 0.2–${craft.maxW}×${craft.maxH}cm 可旋转`;

    // 未选尺码:清空预览 + 锁下载
    if (!sizes.length) {
      $('#epBoardSizes').hidden = true; $('#epBoardSizes').innerHTML = '';
      $('#epTable').innerHTML = '<tr><td>提示</td><td>请至少选择一个尺码</td></tr>';
      $('#epDim').textContent = '';
      $('#expWCm').value = ''; $('#expHCm').value = '';
      $('#expManualRatio').textContent = '未选尺码';
      warn.hidden = false; warn.textContent = '请至少选择一个尺码';
      btn.disabled = true;
      renderBoard(null, false);
      return;
    }

    // 换算参照表 + 逐尺寸工艺校验(越界)+ 实际 DPI(源不足告警)
    const bad = [], low = [];
    const rows = sizes.map((s) => {
      const d = pxDims(s.wCm, s.hCm, cfg.dpi);
      const grad = s.capped ? ' · 封顶' : '';
      const fit = fitsCraft(s.wCm, s.hCm, cfg.craft);
      if (!fit.ok) bad.push({ label: s.label, why: fit.why });
      if (d.effDpi < PROD_DPI) low.push(s.label);
      const dpiTag = ` · 实际~${d.effDpi}DPI` + (d.effDpi < PROD_DPI ? '⚠低于生产线75' : (d.srcCap ? '(源限)' : ''));
      const cls = (!fit.ok || d.effDpi < PROD_DPI) ? ' class="ep-row-bad"' : '';
      const flag = fit.ok ? '' : ` · ⚠${fit.why}`;
      return `<tr${cls}><td>${cfg.sizeMode === 'size' ? s.label : '目标'}</td><td>${s.wCm}×${s.hCm}cm · ${d.w}×${d.h}px${dpiTag}${grad}${flag}</td></tr>`;
    }).join('');
    // 预览指针:当前预览的尺码(默认第一个);选择变化后若失效则回落
    if (cfg.sizeMode === 'size' && !sizes.some((s) => s.label === state.previewSize)) state.previewSize = sizes[0].label;
    const prim = (cfg.sizeMode === 'size' && sizes.find((s) => s.label === state.previewSize)) || sizes[0];
    const primOk = fitsCraft(prim.wCm, prim.hCm, cfg.craft).ok;
    // 尺码预览 pill 排(多选时才出现,和胶片条对称)
    const pillWrap = $('#epBoardSizes');
    if (cfg.sizeMode === 'size' && sizes.length > 1) {
      pillWrap.hidden = false;
      pillWrap.innerHTML = sizes.map((s) => `<button class="ep-spill ${s.label === prim.label ? 'on' : ''}" data-size="${s.label}">${s.label}</button>`).join('');
    } else { pillWrap.hidden = true; pillWrap.innerHTML = ''; }
    const outNames = [cfg.outputs.ecom && '电商图', cfg.outputs.preview && '预览图', cfg.outputs.master && '生产图'].filter(Boolean).join(' · ') || '未选';
    $('#epTable').innerHTML = `${rows}
      <tr><td>比例</td><td>${ratioText(prim.wCm, prim.hCm)}(还原母版)</td></tr>
      <tr><td>目标精度</td><td>${cfg.dpi} DPI · 不超采</td></tr>
      <tr><td>产物</td><td>${outNames}</td></tr>`;
    const pd = pxDims(prim.wCm, prim.hCm, cfg.dpi);
    const many = cfg.sizeMode === 'size' && sizes.length > 1 ? ` · 共 ${sizes.length} 个尺码` : '';
    $('#epDim').textContent = `${cfg.sizeMode === 'size' ? prim.label + ' ' : ''}${prim.wCm}×${prim.hCm}cm · ${pd.w}×${pd.h}px${many}`;
    if (cfg.sizeMode === 'manual') {
      $('#expManualRatio').textContent = '比例 ≈ ' + ratioText(cfg.wCm, cfg.hCm);
    } else {
      // 尺码自动:把主尺码算出的 W×H 回填到只读输入框作参考
      $('#expWCm').value = prim.wCm; $('#expHCm').value = prim.hCm;
      $('#expManualRatio').textContent = `${prim.label} 自动算出 · 勾选可改`;
    }
    // 越界:提示 + 禁用下载
    if (bad.length) {
      warn.hidden = false;
      warn.textContent = cfg.sizeMode === 'manual'
        ? `尺寸超出 ${craft.name} 可印区(0.2–${craft.maxW}×${craft.maxH}cm)`
        : `${bad.map((b) => b.label).join('、')} 超 ${craft.name} 可印区`;
      btn.disabled = true;
    } else {
      const total = exportFileNames().length;   // 逐文件各自尺码,按真实清单计数(不再假设各文件尺码数相同)
      btn.disabled = total === 0;
      btn.textContent = total === 0 ? '选择导出内容' : (total > 1 ? `下载 ${total} 个文件` : '下载文件');
      // 源分辨率不足(实际 <72DPI):告警但不锁下载(是否接受由你定)
      if (low.length) {
        warn.hidden = false;
        warn.textContent = `${low.join('、')} 母版分辨率不足,实际不到 72DPI,印会糊——建议换高清母版或改小尺码`;
      } else { warn.hidden = true; }
    }
    renderBoard(prim, primOk);   // 主尺寸越界则不画印花
  }

  // 打版尺寸刻度板:棋盘/透明底 + cm 刻度网格 + 印花按母版比例摆上
  // ok=false(越界)或 prim=null(未选)时,只显示占位提示,不渲染打版
  function renderBoard(prim, ok, cv, availW, availH) {
    cv = cv || $('#epBoard'); if (!cv) return;
    availW = availW || 344; availH = availH || 380;
    const ctx = cv.getContext('2d');
    if (!prim || ok === false) {
      const dpr = window.devicePixelRatio || 1, cw = availW, ch = availH;
      cv.width = cw * dpr; cv.height = ch * dpr; cv.style.width = cw + 'px'; cv.style.height = ch + 'px';
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cw, ch);
      ctx.fillStyle = '#0d1017'; ctx.fillRect(0, 0, cw, ch);
      ctx.textAlign = 'center'; ctx.fillStyle = prim ? '#f87171' : '#6b7488';
      ctx.font = '13px ui-monospace, monospace';
      ctx.fillText(prim ? '超出可印区 · 不予渲染' : '请选择尺码', cw / 2, ch / 2 - 6);
      if (prim) { ctx.fillStyle = '#8b93a8'; ctx.font = '11px ui-monospace, monospace'; ctx.fillText(`${prim.wCm}×${prim.hCm}cm 超过工艺上限`, cw / 2, ch / 2 + 16); }
      ctx.textAlign = 'start';
      return;
    }
    const wCm = prim.wCm, hCm = prim.hCm;
    const pad = 24;
    const scale = Math.min((availW - pad * 2) / wCm, (availH - pad * 2) / hCm); // 屏幕 px / cm
    const bw = wCm * scale, bh = hCm * scale, cw = bw + pad * 2, ch = bh + pad * 2;
    const dpr = window.devicePixelRatio || 1;
    cv.width = cw * dpr; cv.height = ch * dpr; cv.style.width = cw + 'px'; cv.style.height = ch + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    const ox = pad, oy = pad;
    const bg = state.exportCfg.bg;
    const light = bg === 'checker-light';
    // 衬底铺满整块画布(不止印花矩形),切深/浅/纯一定可见;印花摆在其上
    const CHECK = { 'checker': ['#3a4258', '#232838'], 'checker-light': ['#ffffff', '#c9d0de'] };
    if (CHECK[bg]) {
      const [c1, c2] = CHECK[bg], cell = 14;
      for (let y = 0; y < ch; y += cell) for (let x = 0; x < cw; x += cell) {
        ctx.fillStyle = ((Math.round(x / cell) + Math.round(y / cell)) % 2 === 0) ? c1 : c2;
        ctx.fillRect(x, y, cell, cell);
      }
    } else { ctx.fillStyle = '#0d1017'; ctx.fillRect(0, 0, cw, ch); }
    if (epImage && epImage.complete && epImage.naturalWidth) {
      const s = Math.min(bw / epImage.naturalWidth, bh / epImage.naturalHeight);
      const iw = epImage.naturalWidth * s, ih = epImage.naturalHeight * s;
      ctx.save(); ctx.filter = `saturate(${SAT[state.exportCfg.saturation]})`;
      try { ctx.drawImage(epImage, ox + (bw - iw) / 2, oy + (bh - ih) / 2, iw, ih); } catch (e) {}
      ctx.restore();
    }
    // 刻度网格/文字随明暗自适应
    const gridStroke = light ? 'rgba(20,25,45,.20)' : 'rgba(255,255,255,.16)';
    const txtCol = light ? '#4a5168' : '#8b93a8';
    const step = (wCm > 40 || hCm > 40) ? 5 : (wCm > 15 || hCm > 15) ? 2 : 1;
    ctx.lineWidth = 1; ctx.font = '9px ui-monospace, monospace';
    ctx.strokeStyle = gridStroke; ctx.fillStyle = txtCol;
    for (let c = 0; c <= wCm + 0.001; c += step) {
      const x = ox + c * scale; ctx.beginPath(); ctx.moveTo(x, oy); ctx.lineTo(x, oy + bh); ctx.stroke();
      ctx.fillText(String(Math.round(c)), x - 3, oy - 7);
    }
    for (let c = 0; c <= hCm + 0.001; c += step) {
      const y = oy + c * scale; ctx.beginPath(); ctx.moveTo(ox, y); ctx.lineTo(ox + bw, y); ctx.stroke();
      ctx.fillText(String(Math.round(c)), 4, y + 3);
    }
    ctx.strokeStyle = light ? 'rgba(20,25,45,.5)' : 'rgba(255,255,255,.55)'; ctx.strokeRect(ox, oy, bw, bh);
    ctx.fillStyle = txtCol; ctx.fillText('cm', 4, oy - 7);
  }

  // 设计名:去扩展名 + 去掉尾部 _<尺码>_<n>dpi(样图命名带这段)
  function designBase(fileName) {
    return fileName.replace(/\.(png|jpe?g|webp)$/i, '').replace(/_(?:S|M|L|XL|[2-5]XL)_\d+dpi$/i, '');
  }
  function sizeTag(cfg, s) {
    return `${cfg.sizeMode === 'size' ? s.label + '_' : ''}${s.wCm}x${s.hCm}cm`;
  }
  // 给 canvas 导出的 PNG 注入 pHYs 块，写入物理 DPI(浏览器 toBlob 默认不写，打版软件据此读物理尺寸)
  const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c >>> 0; } return t; })();
  function crc32(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
  function pngWithDpi(bytes, dpi) {
    const ppm = Math.round(dpi / 0.0254);                    // 像素/米
    const chunk = new Uint8Array(21);                        // len(4)+type(4)+data(9)+crc(4)
    const dv = new DataView(chunk.buffer);
    dv.setUint32(0, 9);                                      // data 长度
    chunk.set([0x70, 0x48, 0x59, 0x73], 4);                  // "pHYs"
    dv.setUint32(8, ppm); dv.setUint32(12, ppm); chunk[16] = 1;   // ppuX, ppuY, unit=米
    dv.setUint32(17, crc32(chunk.subarray(4, 17)));          // crc(类型+data)
    const at = 33;                                           // 8B 签名 + 25B IHDR，插在 IHDR 之后
    const out = new Uint8Array(bytes.length + 21);
    out.set(bytes.subarray(0, at), 0); out.set(chunk, at); out.set(bytes.subarray(at), at + 21);
    return out;
  }
  // 生产图:透明母版 / 预览图:棋盘格合成。checker=true 则填深棋盘底
  function renderProductBlob(url, cfg, size, checker) {
    return new Promise((resolve) => {
      const { w, h, effDpi } = pxDims(size.wCm, size.hCm, cfg.dpi);
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = Math.max(1, h);      // 按 cm×DPI 出全分辨率(pxDims 已封顶母版源/4K)
      const ctx = canvas.getContext('2d');
      if (checker) {
        const cell = Math.max(6, Math.round(canvas.width / 40));
        for (let y = 0; y < canvas.height; y += cell) for (let x = 0; x < canvas.width; x += cell) {
          ctx.fillStyle = ((Math.round(x / cell) + Math.round(y / cell)) % 2 === 0) ? '#d7dce6' : '#ffffff';
          ctx.fillRect(x, y, cell, cell);
        }
      }
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        try {
          const scale = Math.min(canvas.width / img.width, canvas.height / img.height);
          const dw = img.width * scale, dh = img.height * scale;
          ctx.filter = `saturate(${SAT[cfg.saturation]})`;
          ctx.drawImage(img, (canvas.width - dw) / 2, (canvas.height - dh) / 2, dw, dh);
          canvas.toBlob(async (blob) => {
            if (!blob) return resolve(null);
            try { const buf = new Uint8Array(await blob.arrayBuffer()); resolve(new Blob([pngWithDpi(buf, effDpi)], { type: 'image/png' })); }
            catch (e) { resolve(blob); }
          }, 'image/png');
        } catch (e) { resolve(null); }   // 跨域污染 → 跳过
      };
      img.onerror = () => resolve(null);
      img.src = url;
    });
  }
  // 电商图:原图重编码为 PNG 并写入 DPI(与生产图/预览图统一格式;平台要求所有图带 DPI)
  function renderEcomBlob(url, dpi) {
    return new Promise((resolve) => {
      const img = new Image(); img.crossOrigin = 'anonymous';
      img.onload = () => {
        try {
          const c = document.createElement('canvas');
          c.width = img.naturalWidth; c.height = img.naturalHeight;
          c.getContext('2d').drawImage(img, 0, 0);
          c.toBlob(async (blob) => {
            if (!blob) return resolve(null);
            const buf = new Uint8Array(await blob.arrayBuffer());
            resolve(new Blob([pngWithDpi(buf, dpi)], { type: 'image/png' }));
          }, 'image/png');
        } catch (e) { resolve(null); }
      };
      img.onerror = () => resolve(null);
      img.src = url;
    });
  }
  // 电商图:直接取原图字节
  async function fetchBlob(url) {
    try { const r = await fetch(url); return await r.blob(); } catch (e) { return null; }
  }
  // 本次导出的文件总数(用于按钮计数)
  function exportFileCount(cfg, taskN, sizeN) {
    const o = cfg.outputs;
    return taskN * ((o.ecom ? 1 : 0) + sizeN * ((o.preview ? 1 : 0) + (o.master ? 1 : 0)));
  }

  async function doExportDownload() {
    const btn = $('#exportDownload');
    if (btn.disabled) return;                       // 越界时按钮禁用
    btn.disabled = true;
    const cfg = state.exportCfg, o = cfg.outputs;
    if (!(o.ecom || o.preview || o.master)) { btn.disabled = false; return; }
    const items = [];
    let attempted = 0, done = 0;
    for (const id of state.exportIds) {
      const t = state.tasks.find((x) => x.id === id);
      if (!t) continue;
      const base = designBase(t.file_name);
      const sizes = sizesForTask(id, cfg).filter((s) => fitsCraft(s.wCm, s.hCm, cfg.craft).ok);   // 每文件各自尺码
      if (o.ecom) {                                  // 电商图:重编码为 PNG + 写占位 DPI 72(平台要求带 DPI,但此图不用于打印)
        attempted++;
        const b = await renderEcomBlob(t.original_url || t.result_url, 72);
        if (b) { items.push({ name: `${base}_电商图.png`, blob: b }); done++; }
      }
      for (const s of sizes) {
        if (o.master) { attempted++; const b = await renderProductBlob(t.result_url, cfg, s, false); if (b) { items.push({ name: `${base}_生产图_${sizeTag(cfg, s)}.png`, blob: b }); done++; } }
        if (o.preview) { attempted++; const b = await renderProductBlob(t.result_url, cfg, s, true); if (b) { items.push({ name: `${base}_预览图_${sizeTag(cfg, s)}.png`, blob: b }); done++; } }
      }
    }
    closeMask('#exportMask');
    btn.disabled = false;
    const failed = attempted - done;
    if (items.length) await saveBlobs(items);
    if (failed > 0) toast(`${failed} 个文件导出失败(可能是跨域未授权)`, 'err');
  }

  /* ================= 对比放大查看器(两图各自独立，不做同步) ================= */
  const viewer = { a: { s: 1, x: 0, y: 0 }, b: { s: 1, x: 0, y: 0 } };
  function initViewer() {
    const mask = $('#viewerMask');
    const imgs = { a: $('#vImgA'), b: $('#vImgB') };
    const badges = { a: $('#vZoomA'), b: $('#vZoomB') };
    const stages = { a: mask.querySelector('[data-pane="a"] .vstage'), b: mask.querySelector('[data-pane="b"] .vstage') };

    function apply(p) {
      imgs[p].style.transform = `translate(${viewer[p].x}px,${viewer[p].y}px) scale(${viewer[p].s})`;
      badges[p].textContent = Math.round(viewer[p].s * 100) + '%';
    }
    function zoom(p, factor, cx, cy) {
      const v = viewer[p];
      const ns = Math.min(8, Math.max(1, v.s * factor));
      const r = ns / v.s;
      v.x = cx - (cx - v.x) * r;
      v.y = cy - (cy - v.y) * r;
      v.s = ns;
      if (ns <= 1.001) { v.s = 1; v.x = 0; v.y = 0; }
      apply(p);
    }
    function resetPane(p) { viewer[p] = { s: 1, x: 0, y: 0 }; apply(p); }
    function resetAll() { resetPane('a'); resetPane('b'); }

    ['a', 'b'].forEach((p) => {
      const stage = stages[p];
      stage.addEventListener('wheel', (e) => {
        e.preventDefault();
        const rect = stage.getBoundingClientRect();
        const cx = e.clientX - rect.left - rect.width / 2;
        const cy = e.clientY - rect.top - rect.height / 2;
        zoom(p, e.deltaY < 0 ? 1.15 : 1 / 1.15, cx, cy);
      }, { passive: false });
      stage.addEventListener('dblclick', () => resetPane(p));
      stage.addEventListener('mousedown', (e) => {
        e.preventDefault();
        let lx = e.clientX, ly = e.clientY;
        stage.classList.add('grabbing');
        const move = (ev) => {
          viewer[p].x += ev.clientX - lx; viewer[p].y += ev.clientY - ly;
          lx = ev.clientX; ly = ev.clientY;
          apply(p);
        };
        const up = () => { stage.classList.remove('grabbing'); document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); };
        document.addEventListener('mousemove', move);
        document.addEventListener('mouseup', up);
      });
    });

    mask.querySelectorAll('[data-vt]').forEach((b) => b.addEventListener('click', () => {
      if (b.dataset.vt === 'fit') resetAll();
      if (b.dataset.vt === 'close') closeMask('#viewerMask');
    }));
    mask.addEventListener('click', (e) => { if (e.target === mask) closeMask('#viewerMask'); });

    // 快速质检操作栏
    $('#vqcApprove').addEventListener('click', () => viewerJudge('approved'));
    $('#vqcReject').addEventListener('click', () => viewerJudge('rejected'));
    $('#vqcPatch').addEventListener('click', () => openPatch(state.viewerQueue[state.viewerIndex]));
    $('#vqcPrev').addEventListener('click', () => loadViewerTask(state.viewerIndex - 1));
    $('#vqcNext').addEventListener('click', () => loadViewerTask(state.viewerIndex + 1));

    initViewer._reset = resetAll;
  }

  function openViewer(id) {
    const t = state.tasks.find((x) => x.id === id);
    if (!t) return;
    // 队列 = 打开那刻的"待质检"快照;若从已判定结果进入则为单张
    const pending = state.tasks.filter((x) => x.status === 'done' && x.qc === 'pending').map((x) => x.id);
    state.viewerQueue = pending.includes(id) ? pending.slice() : [id];
    state.viewerIndex = Math.max(0, state.viewerQueue.indexOf(id));
    loadViewerTask(state.viewerIndex);
    $('#viewerMask').classList.add('open');
  }

  function loadViewerTask(idx) {
    const q = state.viewerQueue;
    if (!q.length) return;
    idx = Math.max(0, Math.min(idx, q.length - 1));
    state.viewerIndex = idx;
    const t = state.tasks.find((x) => x.id === q[idx]);
    if (!t) return;
    $('#vImgA').src = t.original_url;
    $('#vImgB').src = t.result_url + (t.result_url.indexOf('?') < 0 ? '?' : '&') + 'r=' + Date.now();   // 强制刷新,排除图片缓存
    const multi = q.length > 1;
    $('#viewerTitle').textContent = `${t.file_name} · ${t.model_name}` + (multi ? ` · 第 ${idx + 1} / ${q.length}` : '');
    if (initViewer._reset) initViewer._reset();
    // 质检态:状态文字明确"当前结论"，已判的按钮标"· 已选"、另一个变"改判…",
    // 让实心填充读作"已选中的结论"而非"待点击的操作"
    const approveCur = t.qc === 'approved', rejectCur = t.qc === 'rejected';
    const decided = approveCur || rejectCur;
    $('#vqcApprove').classList.toggle('current', approveCur);
    $('#vqcReject').classList.toggle('current', rejectCur);
    $('#vqcApproveLabel').textContent = approveCur ? '合格入库 · 已选' : (decided ? '改判合格' : '合格入库');
    $('#vqcRejectLabel').textContent = rejectCur ? '不合格 · 已选' : (decided ? '改判不合格' : '不合格');
    const st = $('#vqcStatus');
    st.className = 'vqc-status ' + (approveCur ? 'is-approved' : rejectCur ? 'is-rejected' : 'is-pending');
    st.textContent = approveCur ? '当前结论:已合格入库' : rejectCur ? '当前结论:已判不合格' : '待质检 · 请判定';
    $('#vqcPrev').disabled = !multi || idx <= 0;
    $('#vqcNext').disabled = !multi || idx >= q.length - 1;
  }

  // 修补:打开修补台载入结果图,导出后回传替换 result_url 并转回待质检
  // 任务中心详情 / 放大对比查看器 两处共用
  function openPatch(id) {
    const t = state.tasks.find((x) => x.id === id);
    if (!t || t.status !== 'done' || !t.result_url) return;
    PatchTool.open({
      url: t.result_url,
      fileName: t.file_name,
      refUrl: t.original_url,
      onExport: async (blob) => {
        try {
          const res = await API.patchTask(t.id, blob);
          t.result_url = res.result_url; t.thumb_url = res.thumb_url; t.qc = res.qc;
          console.log('[patch] 回传成功,新 result_url =', res.result_url);
          toast('✅ 修补回传成功 · 预览已刷新');   // 全新文案:看到它=你在跑最新 JS
          if ($('#viewerMask').classList.contains('open')) loadViewerTask(state.viewerIndex);
          if ($('#exportMask').classList.contains('open')) setExportPreview(state.exportIdx);
          renderTasks(); updateDeliveryCount();
          if (currentRoute() === 'dash') renderDash();
          if (currentRoute() === 'delivery') renderDelivery();
        } catch (err) {
          toast('回传失败:' + err.message, 'err');
        }
      },
    });
  }

  async function viewerJudge(verdict) {
    const q = state.viewerQueue;
    const id = q[state.viewerIndex];
    if (!id) return;
    await reviewTask(id, verdict, true); // 静默:靠按钮高亮 + 自动翻页反馈，不弹 toast
    // 环形流转:判定后跳到下一个「仍待质检」的(绕回开头),全判完才停下提示
    let next = -1;
    for (let step = 1; step <= q.length; step++) {
      const i = (state.viewerIndex + step) % q.length;
      const t = state.tasks.find((x) => x.id === q[i]);
      if (t && t.qc === 'pending') { next = i; break; }
    }
    if (next >= 0) loadViewerTask(next);
    else { loadViewerTask(state.viewerIndex); if (q.length > 1) toast('这批待质检已检完'); }
  }

  /* ================= 重跑 / 重试弹窗(同一弹窗，均可自主选模型) ================= */
  function openRerun(id, isRetry) {
    state.rerunTask = state.tasks.find((x) => x.id === id);
    state.rerunIsRetry = isRetry;
    // 失败重试:默认预选一个非本次模型作为备用(可改);结果重跑:不预选，用户自己挑
    // 扁平选择:auto / cv / <模型id>，默认自动分流
    state.rerunChoice = 'auto';
    state.rerunResolution = state.rerunTask.resolution || null;
    $('#rerunMask').querySelector('h3').textContent = isRetry ? '重试任务' : '重跑';
    $('#rerunFile').textContent = `${state.rerunTask.file_name}(${state.rerunTask.id})`;
    renderRerunModels();
    $('#rerunMask').classList.add('open');
  }

  function renderRerunModels() {
    const t = state.rerunTask;
    // 一个扁平列表:自动 / CV / 各生成模型，选一项即完整决定通道(+模型)
    const cards = [
      { k: 'auto', name: '自动(按算法)', desc: '系统按图形自动选 CV 或生成模型', chips: '' },
      { k: 'cv', name: 'CV 纯算法', desc: '仅适合干净纯色平涂，不耗额度；复杂图会留残留', chips: '<span class="chip">0 credits</span>' },
      ...state.models.map((m) => ({
        k: m.id, name: m.name, desc: m.desc,
        chips: `${m.id === t.model_id ? `<span class="chip chip-mark">${state.rerunIsRetry ? '上次失败' : '上次用的'}</span>` : ''}<span class="chip">~${m.eta_s}s</span><span class="chip">$${m.cost_usd}</span>`,
      })),
    ];
    $('#rerunModels').innerHTML = cards.map((c) => `
        <label class="model-card ${state.rerunChoice === c.k ? 'selected' : ''}" data-choice="${esc(c.k)}">
          <input type="radio" name="rerunChoice" ${state.rerunChoice === c.k ? 'checked' : ''}>
          <div><div class="m-name">${esc(c.name)}</div><div class="m-desc">${esc(c.desc)}</div></div>
          <div class="m-chips">${c.chips}</div>
        </label>`).join('');
    $$('#rerunModels .model-card').forEach((el) => el.addEventListener('click', () => {
      const changed = state.rerunChoice !== el.dataset.choice;
      state.rerunChoice = el.dataset.choice;
      const m = state.models.find((x) => x.id === state.rerunChoice);
      // 切到某生成模型 → 用该模型自己的默认档(nano2=2K、pro=4K);未换则保留用户选择
      if (m && changed) state.rerunResolution = m.default_res || (m.resolutions || [])[0] || null;
      renderRerunModels();
    }));
    renderRerunRes();  // 仅当选中某生成模型时显示分辨率
    const m = state.models.find((x) => x.id === state.rerunChoice);
    const mp = m ? ((m.prices && m.prices[state.rerunResolution] != null) ? m.prices[state.rerunResolution] : m.cost_usd) : null;
    $('#rerunCost').textContent = m ? `$${mp} · ${m.credits} credits`
      : (state.rerunChoice === 'cv' ? '0 credits · CV 纯算法' : '按算法分流');
    $('#rerunConfirm').disabled = false;   // 总有默认选中，可直接确认
  }
  // 重跑弹窗的分辨率二级联动，跟随所选模型
  function renderRerunRes() {
    const sel = $('#rerunResSelect'); if (!sel) return;
    const row = $('#rerunResRow');
    const m = state.models.find((x) => x.id === state.rerunChoice);
    const ids = (m && m.resolutions) || [];
    if (!ids.length) { sel.innerHTML = ''; if (row) row.hidden = true; return; }
    if (row) row.hidden = false;
    if (!ids.includes(state.rerunResolution)) state.rerunResolution = (m && m.default_res) || ids[ids.length - 1];
    const meta = (id) => state.resolutions.find((r) => r.id === id) || { id, name: id };
    sel.innerHTML = ids.map((id) => {
      const r = meta(id);
      const price = m && m.prices ? m.prices[id] : null;
      return `<option value="${esc(id)}" ${id === state.rerunResolution ? 'selected' : ''}>${esc(r.name)}${r.px ? ` · ~${r.px}px` : ''}${price != null ? ` · $${price}` : ''}${id === (m && m.default_res) ? ' · 默认' : ''}</option>`;
    }).join('');
  }

  async function confirmRerun() {
    if (!state.rerunTask) return;
    const t = state.rerunTask;
    const c = state.rerunChoice || 'auto';
    let route, modelId, res, label;
    if (c === 'auto') { route = 'auto'; modelId = t.model_id; res = t.resolution; label = '自动分流'; }
    else if (c === 'cv') { route = 'cv'; modelId = t.model_id; res = null; label = 'CV 纯算法'; }
    else {
      const m = state.models.find((x) => x.id === c);
      if (!m) return;
      route = 'generation'; modelId = m.id; res = state.rerunResolution; label = `${m.name}${res ? ' · ' + res : ''}`;
    }
    closeMask('#rerunMask');
    try {
      const task = await API.rerunTask(t.id, modelId, res, route);
      toast(`${task.file_name} 已用 ${label} 重新提交`);
      await refreshTasks();
      refreshStats();
    } catch (err) {
      toast('提交失败:' + err.message, 'err');
    }
  }

  /* ================= 通用确认弹窗 ================= */
  let confirmCb = null;
  function openConfirm(title, text, cb) {
    $('#confirmTitle').textContent = title;
    $('#confirmText').textContent = text;
    confirmCb = cb;
    $('#confirmMask').classList.add('open');
  }
  function closeMask(sel) { $(sel).classList.remove('open'); }

  function initModals() {
    $('#rerunClose').addEventListener('click', () => closeMask('#rerunMask'));
    $('#rerunCancel').addEventListener('click', () => closeMask('#rerunMask'));
    $('#rerunResSelect').addEventListener('change', (e) => { state.rerunResolution = e.target.value; });
    $('#rerunConfirm').addEventListener('click', confirmRerun);
    $('#confirmNo').addEventListener('click', () => closeMask('#confirmMask'));
    $('#confirmYes').addEventListener('click', async () => {
      closeMask('#confirmMask');
      if (confirmCb) await confirmCb();
      confirmCb = null;
    });
    ['#rerunMask', '#confirmMask'].forEach((sel) => $(sel).addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeMask(sel);
    }));
  }

  /* ================= 设置 ================= */
  function renderSettings() {
    if (!state.settings) return;
    const s = state.settings;
    const sel = $('#setDefaultModel');
    sel.innerHTML = state.models.map((m) => `<option value="${esc(m.id)}" ${m.id === s.default_model_id ? 'selected' : ''}>${esc(m.name)}</option>`).join('');
    $('#setNotify').setAttribute('aria-pressed', String(!!s.notify));
    $('#setAutoRetry').setAttribute('aria-pressed', String(!!s.auto_retry));
    // Key 仅在真实后端下可填(静态 mock 演示无意义)
    if (window.PL_USE_MOCK === false && $('#setApiKeyRow')) {
      $('#setApiKeyRow').hidden = false;
      const inp = $('#setApiKey');
      inp.value = '';
      inp.placeholder = s.has_api_key ? (s.api_key_masked || '已设置') : '未设置（真实提取必填）';
    }
    if (state.stats) {
      $('#setMembers').textContent = `${state.stats.members} 人`;
      $('#setQuota').textContent = `${state.stats.credits_left} / ${state.stats.credits_total} 张`;
    }
    renderSizeTable();
  }
  // 尺码管理:只读展示尺码→打版长边(编辑后续开放)
  function renderSizeTable() {
    const el = $('#sizeTable'); if (!el) return;
    if ($('#spuName')) $('#spuName').textContent = 'SPU:' + SPU.name;
    const head = `<tr><th>尺码</th><th>胸围(cm)</th><th>缩放系数(×${SPU.baseSize})</th></tr>`;
    const rows = Object.keys(CHEST_CM).map((code) => {
      const chest = CHEST_CM[code];
      const factor = 1 + GRADE_K * (chest - BASE_CHEST) / BASE_CHEST;
      const base = code === SPU.baseSize ? ' 基准' : '';
      return `<tr><td>${code}${base}</td><td>${chest}</td><td>${factor.toFixed(3)}</td></tr>`;
    }).join('');
    el.innerHTML = head + rows;
  }
  function initSettings() {
    $('#setDefaultModel').addEventListener('change', async (e) => {
      await API.updateSettings({ default_model_id: e.target.value });
      state.settings.default_model_id = e.target.value;
      state.selectedModelId = e.target.value;
      renderModelSelect();
      toast('默认模型已更新');
    });
    [['#setNotify', 'notify'], ['#setAutoRetry', 'auto_retry']].forEach(([sel, key]) => {
      $(sel).addEventListener('click', async function () {
        const next = this.getAttribute('aria-pressed') !== 'true';
        this.setAttribute('aria-pressed', String(next));
        await API.updateSettings({ [key]: next });
        state.settings[key] = next;
      });
    });
    const saveBtn = $('#setApiKeySave');
    if (saveBtn) saveBtn.addEventListener('click', async () => {
      const v = $('#setApiKey').value.trim();
      if (!v) { toast('请先填入 Key'); return; }
      state.settings = await API.updateSettings({ gemini_api_key: v });
      renderSettings();
      toast('API Key 已保存到本机');
    });
  }

  /* ================= 数据刷新与轮询 ================= */
  async function refreshTasks() {
    const prev = new Map(state.tasks.map((t) => [t.id, t.status]));
    state.tasks = await API.listTasks();
    // 完成事件:行高亮 + 彩片 + 铃铛(如开启通知)
    state.tasks.forEach((t) => {
      const was = prev.get(t.id);
      if (was && was !== 'done' && t.status === 'done') {
        if (state.settings && state.settings.notify === false) return;
        toast(`${t.file_name} 提取完成`);
        ringBell();
        requestAnimationFrame(() => {
          const row = document.querySelector(`[data-row="${t.id}"]`);
          if (row) {
            row.classList.add('flash');
            setTimeout(() => row.classList.remove('flash'), 900);
            const r = row.getBoundingClientRect();
            if (r.width) burst(r.left + 26, r.top + 22);
          }
        });
      }
    });
    if (currentRoute() === 'tasks') renderTasks();
    if (currentRoute() === 'dash') renderDash();
    if (currentRoute() === 'delivery') renderDelivery();
    updateDeliveryCount();
  }

  async function refreshNotices() {
    state.notices = await API.listNotifications();
    renderBell();
  }
  async function refreshStats() {
    state.stats = await API.getStats();
    $('#creditNum').textContent = state.stats.credits_left;
    if (currentRoute() === 'dash') renderDash();
    if (currentRoute() === 'settings') renderSettings();
  }
  function ringBell() {
    if (reduced) return;
    const btn = $('#bellBtn'), count = $('#bellCount');
    btn.classList.add('ring'); setTimeout(() => btn.classList.remove('ring'), 520);
    count.classList.add('pop'); setTimeout(() => count.classList.remove('pop'), 420);
  }

  let pollTimer = null;
  function startPolling() {
    stopPolling();
    pollTimer = setInterval(async () => {
      if (document.hidden) return;
      const hasActive = state.tasks.some((t) => t.status === 'queued' || t.status === 'processing');
      await refreshTasks();
      await refreshNotices();
      if (hasActive) refreshStats();
    }, 2500);
  }
  function stopPolling() { if (pollTimer) clearInterval(pollTimer); }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshTasks(); });

  /* ================= 环境动效 ================= */
  function initAmbient() {
    const canvas = $('#particles');
    const ctx = canvas.getContext('2d');
    let ps = [], raf = null;
    const mouse = { x: 0, y: 0, on: false };
    const dpr = () => window.devicePixelRatio || 1;

    function resize() {
      canvas.width = innerWidth * dpr();
      canvas.height = innerHeight * dpr();
      canvas.style.width = innerWidth + 'px';
      canvas.style.height = innerHeight + 'px';
    }
    function seed() {
      const n = Math.min(60, Math.floor(innerWidth * innerHeight / 26000));
      ps = Array.from({ length: n }, () => ({
        x: Math.random() * canvas.width, y: Math.random() * canvas.height,
        r: (Math.random() * 1.3 + 0.5) * dpr(),
        vx: (Math.random() - 0.5) * 0.15 * dpr(),
        vy: -(Math.random() * 0.18 + 0.04) * dpr(),
        a: Math.random() * 0.35 + 0.08,
        hue: Math.random() > 0.5,
      }));
    }
    function tick() {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      for (const p of ps) {
        p.x += p.vx; p.y += p.vy;
        if (mouse.on) {
          const dx = p.x - mouse.x, dy = p.y - mouse.y;
          const rad = 130 * dpr(), d2 = dx * dx + dy * dy;
          if (d2 < rad * rad && d2 > 0.01) {
            const d = Math.sqrt(d2), f = (1 - d / rad) * 0.7;
            p.x += dx / d * f; p.y += dy / d * f;
          }
        }
        if (p.y < -4) { p.y = canvas.height + 4; p.x = Math.random() * canvas.width; }
        if (p.x < -4) p.x = canvas.width + 4;
        if (p.x > canvas.width + 4) p.x = -4;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fillStyle = p.hue ? `rgba(139,92,246,${p.a})` : `rgba(34,211,238,${p.a * 0.8})`;
        ctx.fill();
      }
      raf = requestAnimationFrame(tick);
    }
    const start = () => { if (!raf && !reduced) { resize(); seed(); raf = requestAnimationFrame(tick); } };
    const stop = () => { if (raf) { cancelAnimationFrame(raf); raf = null; } };
    addEventListener('resize', () => { if (!reduced) { resize(); seed(); } });
    document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));
    addEventListener('mousemove', (e) => { mouse.x = e.clientX * dpr(); mouse.y = e.clientY * dpr(); mouse.on = true; });
    document.addEventListener('mouseleave', () => { mouse.on = false; });
    if (!reduced) start();

    // 光标跟随光晕 + 卡片聚光灯
    if (!reduced) {
      const glow = $('#cursorGlow');
      document.addEventListener('mousemove', (e) => {
        glow.style.opacity = '1';
        glow.style.transform = `translate3d(${e.clientX}px,${e.clientY}px,0) translate(-50%,-50%)`;
      });
      document.addEventListener('mouseleave', () => { glow.style.opacity = '0'; });
      $('#workspace').addEventListener('mousemove', (e) => {
        const card = e.target.closest && e.target.closest('.card');
        if (!card) return;
        const r = card.getBoundingClientRect();
        card.style.setProperty('--mx', (e.clientX - r.left) + 'px');
        card.style.setProperty('--my', (e.clientY - r.top) + 'px');
      });
    }
  }

  /* ================= 启动 ================= */
  async function boot() {
    initTopbar();
    initNewTask();
    initTasks();
    initDelivery();
    initExport();
    initViewer();
    initModals();
    initSettings();
    initUsage();
    if (window.PatchTool) PatchTool.init();
    initAmbient();

    const [user, models, resolutions, stats, settings, integ, tasks, notices] = await Promise.all([
      API.me(), API.listModels(), API.getResolutions(), API.getStats(), API.getSettings(), API.getIntegration(), API.listTasks(), API.listNotifications(),
    ]);
    state.user = user; state.models = models; state.resolutions = resolutions || []; state.stats = stats;
    state.settings = settings; state.tasks = tasks; state.notices = notices;
    state.selectedModelId = settings.default_model_id || (models[0] && models[0].id);
    const m0 = models.find((x) => x.id === state.selectedModelId);
    state.selectedResolution = (m0 && m0.default_res) || null;

    // 用户信息
    $('#userAvatar').textContent = user.initials;
    $('#userName').textContent = user.name;
    $('#userPlan').textContent = user.plan;
    $('#appVer').textContent = user.version || '';
    $('#avatarBtn').textContent = user.initials;
    $('#amName').textContent = user.name;
    $('#amMail').textContent = user.email;
    $('#creditNum').textContent = stats.credits_left;

    // 接口订阅面板
    $('#apiEndpoint').textContent = 'POST /api/v1/extract';
    $('#apiSecret').textContent = integ.secret_masked;
    $('#apiAutoToggle').setAttribute('aria-pressed', String(!!integ.auto_extract));
    $('#apiEvents').innerHTML = integ.events.map((e) => `
      <div class="evt"><span class="bi-dot" style="background:${e.ok ? 'var(--success)' : 'var(--danger)'}"></span>
      <div>${esc(e.event)} · ${esc(e.order)} → ${e.ok ? '已自动创建任务' : '处理失败'}<div class="mono">${esc(e.at)} · ${e.ok ? '200 OK' : 'ERR'}</div></div></div>`).join('');

    renderModelSelect();
    renderBell();
    renderRoute();
    renderTasks();
    updateDeliveryCount();
    startPolling();
  }

  boot().catch((err) => {
    console.error(err);
    toast('初始化失败:' + err.message, 'err');
  });
})();
