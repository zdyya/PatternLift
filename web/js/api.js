/* PatternLift API 客户端
 *
 * 这份文件同时是「前后端接口契约」:下方 REAL 实现里的每个 endpoint
 * 就是后端需要提供的接口。联调时把 USE_MOCK 改为 false 即可。
 *
 * 任务对象契约:
 * {
 *   id: "T-0714",
 *   file_name: "pod_3.png",
 *   source: "manual" | "api",
 *   model_id: "google/nano-banana-pro/edit",
 *   model_name: "Nano Banana Pro",
 *   status: "queued" | "processing" | "done" | "failed",
 *   progress: 0~1,             // processing 时有效，后端上报
 *   stage: "模型生成中",        // processing 时有效
 *   eta_s: 36,                 // 预估总耗时(秒)
 *   submitted_at: "...", completed_at: "...", approved_at: "...",  // 提交/完成/入库时间;交付库按完成时间展示区分
 *   duration_s: 35.7,          // done 时有效
 *   width: 3600, height: 4800, // done 时有效
 *   cost_usd: 0.126,
 *   error: "模型响应超时(240s)，未扣除额度",  // failed 时有效
 *   original_url: "...", result_url: "...", thumb_url: "...",
 *   rerun_of: "T-0713" | null
 * }
 */

// 由后端托管时会注入 window.PL_USE_MOCK=false 切到真接口；直接打开 web/ 静态文件则默认 mock 演示
const USE_MOCK = (typeof window !== 'undefined' && typeof window.PL_USE_MOCK === 'boolean') ? window.PL_USE_MOCK : true;
const API_BASE = '/api/v1';

/* ============================================================
 * 真实实现:后端就绪后使用
 * ============================================================ */
const RealAPI = {
  async _req(path, opts = {}) {
    const resp = await fetch(API_BASE + path, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      credentials: 'include',
      ...opts,
      body: opts.body && !(opts.body instanceof FormData) ? JSON.stringify(opts.body) : opts.body,
    });
    if (!resp.ok) {
      if (resp.status === 401 && typeof location !== 'undefined' && location.pathname !== '/login') {
        location.href = '/login';   // 未登录/会话过期，回登录页
      }
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.message || `请求失败(${resp.status})`);
    }
    return resp.json();
  },

  me() { return this._req('/me'); },
  logout() { return this._req('/logout', { method: 'POST' }); },
  listModels() { return this._req('/models'); },
  getStats() { return this._req('/stats'); },
  getUsage(period) { return this._req('/usage?period=' + (period || 'month')); },
  getSettings() { return this._req('/settings'); },
  updateSettings(patch) { return this._req('/settings', { method: 'PATCH', body: patch }); },
  getIntegration() { return this._req('/integration'); },
  updateIntegration(patch) { return this._req('/integration', { method: 'PATCH', body: patch }); },

  getResolutions() { return this._req('/resolutions'); },
  listTasks() { return this._req('/tasks'); },
  createTask({ file, imageUrl, source, modelId, resolution, dpi, bg }) {
    if (file) {
      const fd = new FormData();
      fd.append('image', file);
      fd.append('source', source);
      fd.append('model_id', modelId);
      if (resolution) fd.append('resolution', resolution);
      fd.append('dpi', dpi);
      fd.append('bg', bg);
      return this._req('/tasks', { method: 'POST', body: fd, headers: {} });
    }
    return this._req('/tasks', { method: 'POST', body: { image_url: imageUrl, source, model_id: modelId, resolution, dpi, bg } });
  },
  async createBatch(items) { const out = []; for (const it of items) out.push(await this.createTask(it)); return out; },
  cancelTask(id) { return this._req(`/tasks/${id}`, { method: 'DELETE' }); },
  rerunTask(id, modelId, resolution, route) { return this._req(`/tasks/${id}/rerun`, { method: 'POST', body: { model_id: modelId, resolution, route } }); },
  // 质检:verdict = 'approved'(合格，进交付库) | 'rejected'(排除) | 'pending'(撤回质检)
  reviewTask(id, verdict) { return this._req(`/tasks/${id}/review`, { method: 'POST', body: { verdict } }); },
  reviewBatch(ids, verdict) { return this._req('/tasks/review-batch', { method: 'POST', body: { ids, verdict } }); },
  // 修补回传:上传修补后的透明 PNG 替换结果,任务转回待质检
  patchTask(id, blob) { const fd = new FormData(); fd.append('image', blob, 'patched.png'); return this._req(`/tasks/${id}/patch`, { method: 'POST', body: fd, headers: {} }); },

  listNotifications() { return this._req('/notifications'); },
  readAllNotifications() { return this._req('/notifications/read-all', { method: 'POST' }); },
};

/* ============================================================
 * Mock 实现:后端就绪前，前端可独立运行、演示、验收交互
 * ============================================================ */
function svgThumb(hue, glyph) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320">
    <rect width="320" height="320" fill="hsl(${hue},22%,16%)"/>
    <circle cx="160" cy="140" r="72" fill="hsl(${hue},60%,52%)" opacity=".85"/>
    <rect x="96" y="196" width="128" height="18" rx="9" fill="hsl(${(hue + 40) % 360},55%,60%)" opacity=".8"/>
    <text x="160" y="152" font-family="monospace" font-size="34" fill="#fff" text-anchor="middle">${glyph}</text>
  </svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

const MockDB = {
  user: { name: 'Yiming', email: 'zhangyiming@best-short.com', initials: 'YM', plan: 'Team · 内部版' },
  models: [
    // TODO 评测结论落定后替换:飞书 SBS 评分出来前，清单按冒烟测试表现占位
    { id: 'google/nano-banana-pro/edit', name: 'Nano Banana Pro', desc: '精度均衡，多数场景首选', eta_s: 36, cost_usd: 0.126, credits: 2, recommended: true, resolutions: ['1K', '2K', '4K'], default_res: '4K' },
    { id: 'bytedance/seedream-v5.0-lite/edit', name: 'Seedream 5.0 Lite', desc: '速度快、成本低，图形类印花优先', eta_s: 39, cost_usd: 0.035, credits: 1, recommended: false, resolutions: ['1K', '2K'], default_res: '2K' },
    { id: 'wavespeed-ai/qwen-image-2.0-pro/edit', name: 'Qwen Image 2.0 Pro', desc: '文字 / 字体还原更稳', eta_s: 45, cost_usd: 0.07, credits: 1, recommended: false, resolutions: ['1K', '2K', '4K'], default_res: '4K' },
  ],
  resolutions: [
    { id: '1K', name: '1K', px: 1024, desc: '~1024px · 最省，仅小图/预览' },
    { id: '2K', name: '2K', px: 2048, desc: '~2048px · 均衡' },
    { id: '4K', name: '4K', px: 4096, desc: '~4096px · 最大，大幅印花首选' },
  ],
  stats: { credits_left: 612, credits_total: 1000, members: 5 },
  settings: { default_model_id: 'google/nano-banana-pro/edit', notify: true, auto_retry: true },
  integration: {
    endpoint: 'https://patternlift.internal/api/v1/extract',
    secret: 'DEMO-NOT-A-REAL-SECRET',
    secret_masked: 'pl_wh_••••••3f9c',
    auto_extract: true,
    events: [
      { event: 'presale.succeeded', order: 'SO-20260708-1129', at: '今天 14:16', ok: true },
      { event: 'presale.succeeded', order: 'SO-20260708-1094', at: '今天 11:03', ok: true },
    ],
  },
  tasks: [],
  notifications: [],
  seq: 716,
};

function mockSeed() {
  const t = (n) => svgThumb(n * 47 % 360, '❋');
  MockDB.tasks = [
    { id: 'T-0715', file_name: 'pod_4.png', source: 'manual', model_name: 'GPT Image 2', model_id: 'openai/gpt-image-2/edit', resolution: '4K', status: 'processing', progress: 0.1, stage: '模型生成中', eta_s: 60, submitted_at: '07-08 14:16', cost_usd: 0.057, original_url: t(4), result_url: t(4), thumb_url: null, rerun_of: null, _t0: Date.now(), _dur: 20000 },
    { id: 'T-0714', file_name: 'pod_3.png', source: 'manual', model_name: 'Nano Banana Pro', model_id: 'google/nano-banana-pro/edit', resolution: '4K', status: 'done', qc: 'pending', submitted_at: '07-08 14:10', completed_at: '07-08 14:11', width: 3600, height: 4800, duration_s: 35.7, cost_usd: 0.126, original_url: t(3), result_url: t(13), thumb_url: t(13), rerun_of: null },
    { id: 'T-0712', file_name: 'sku_88291_main.jpg', source: 'api', model_name: 'Qwen Image 2.0 Pro', model_id: 'wavespeed-ai/qwen-image-2.0-pro/edit', resolution: '2K', status: 'done', qc: 'approved', submitted_at: '07-08 13:41', completed_at: '07-08 13:42', width: 2048, height: 2048, duration_s: 45.2, cost_usd: 0.07, original_url: t(7), result_url: t(17), thumb_url: t(17), rerun_of: null },
    { id: 'T-0711', file_name: 'pod_2.jpg', source: 'manual', model_name: 'Nano Banana 2', model_id: 'google/nano-banana-2/edit', resolution: '2K', status: 'failed', submitted_at: '07-08 13:58', cost_usd: 0, error: '模型响应超时(240s)，未扣除额度', original_url: t(2), result_url: null, thumb_url: null, rerun_of: null },
  ];
  MockDB.notifications = [
    { id: 1, text: 'pod_3.png 提取完成 · Nano Banana Pro', at: '2 分钟前', kind: 'ok', task_id: 'T-0714' },
    { id: 2, text: 'sku_88291_main.jpg 提取完成 · Qwen Image 2.0 Pro', at: '9 分钟前', kind: 'ok', task_id: 'T-0712' },
  ];
  // 本地样图(POD_orders 各设计 300dpi 母版)——真实宽高比,用于测尺码缩放
  const SAMPLES = [
    ['Custer_Uh-Oh_2XL_300dpi.png', 3879, 3556], ['Huckleberry_2XL_300dpi.png', 2416, 2989],
    ['If_You_Want_Our_Weapons_2XL_300dpi.png', 1303, 800], ['Pluto_Never_Forget_2XL_300dpi.png', 4488, 4172],
    ['Real_Goths_2XL_300dpi.png', 3145, 3435], ['Roman_Walks_Into_a_Bar_2XL_300dpi.png', 1482, 720],
    ['Stand_and_Fight_2XL_300dpi.png', 5020, 4546], ['Study_History_2XL_300dpi.png', 4488, 2494],
    ['Trojan_Horse_Pinata_2XL_300dpi.png', 3211, 2996], ['Two_Pair_2XL_300dpi.png', 3284, 3536],
    ['Voltaire_Absurdities_2XL_300dpi.png', 3196, 3202], ['We_the_People_2XL_300dpi.png', 4488, 1135],
    ['tank_3XL_300dpi.png', 3806, 4323],
  ];
  const model = MockDB.models[0];
  const sampleTasks = SAMPLES.map(([name, w, h], i) => {
    const url = 'samples/' + name;
    return {
      id: 'T-08' + (i + 1), file_name: name, source: 'manual',
      model_name: model.name, model_id: model.id, resolution: model.default_res, status: 'done', qc: 'pending',
      submitted_at: '刚刚', completed_at: '刚刚', width: w, height: h, duration_s: 0.2,
      cost_usd: model.cost_usd, original_url: url, result_url: url, thumb_url: url, rerun_of: null,
    };
  });
  MockDB.tasks = sampleTasks.concat(MockDB.tasks);
}
mockSeed();

/* 经营指标日序列(60 天,一次生成;聚合与趋势都从它算出,内部一致、非编造)
 * 这是后端要"记录"的数据:每天有多少完成(done)、其中合格(output)、总耗时、总成本 */
function buildUsageSeries() {
  let seed = 20260501;                       // 确定性伪随机,保证每次加载数值稳定
  const rnd = () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
  const out = [];
  for (let i = 0; i < 60; i++) {
    const done = Math.max(3, Math.round(11 + 6 * Math.sin(i / 6) + rnd() * 6));
    const output = Math.round(done * (0.84 + rnd() * 0.13));   // 质检合格数
    const dur_sum = done * (35 + rnd() * 15);                  // 总出稿耗时(秒)
    const cost = done * (0.05 + rnd() * 0.06);                 // 总模型成本(美元)
    out.push({ done, output, dur_sum, cost });
  }
  return out;
}
function aggUsage(slice) {
  const done = slice.reduce((a, d) => a + d.done, 0);
  const output = slice.reduce((a, d) => a + d.output, 0);
  const cost = slice.reduce((a, d) => a + d.cost, 0);
  const durSum = slice.reduce((a, d) => a + d.dur_sum, 0);
  return {
    output_count: output,                                     // 产量:合格交付稿数
    total_cost_usd: +cost.toFixed(2),
    avg_price_usd: output ? +(cost / output).toFixed(3) : 0,  // 平均单价 = 总成本/产量
    avg_duration_s: done ? +(durSum / done).toFixed(1) : 0,   // 平均出稿耗时
    qc_pass_rate: done ? +(output / done).toFixed(3) : 0,     // 质检合格率
  };
}
MockDB.usageSeries = buildUsageSeries();

/* 测试开关:开=任务秒出结果(测导出/缩放用);关=拟真进度流转(演示/上线用) */
const INSTANT_MOCK = false;

function finishTask(t) {
  t.status = 'done';
  t.qc = 'pending';               // 完成即进入待质检
  t.progress = 1;
  t.completed_at = '刚刚';
  t.duration_s = INSTANT_MOCK ? 0.2 : Math.round((t._dur / 1000) * 10) / 10;
  t.width = 3600; t.height = 4800;
  t.result_url = t.result_url || t.original_url;
  t.thumb_url = t.result_url;
  MockDB.notifications.unshift({ id: Date.now(), text: `${t.file_name} 提取完成 · ${t.model_name}`, at: '刚刚', kind: 'ok', task_id: t.id });
}

/* mock 任务流转:queued → processing(progress 推进) → done */
function mockAdvance() {
  const now = Date.now();
  MockDB.tasks.forEach((t) => {
    if (INSTANT_MOCK) {
      if (t.status === 'queued' || t.status === 'processing') finishTask(t);
      return;
    }
    if (t.status === 'queued' && now - t._t0 > 1500) {
      t.status = 'processing'; t._t0 = now; t.progress = 0.02;
      t.stage = '排队确认';
    } else if (t.status === 'processing' && t._t0) {
      const f = (now - t._t0) / (t._dur || 20000);
      t.progress = Math.min(0.97, f);
      t.stage = f < 0.18 ? '排队确认' : f < 0.72 ? '模型生成中' : f < 0.92 ? '后处理 · 转透明底' : '即将完成';
      if (f >= 1) finishTask(t);
    }
  });
}
setInterval(mockAdvance, 500);

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (x) => JSON.parse(JSON.stringify(x));

const MockAPI = {
  async me() { await delay(60); return clone(MockDB.user); },
  async logout() { await delay(100); return { ok: true }; },
  async listModels() { await delay(60); return clone(MockDB.models); },
  async getResolutions() { await delay(30); return clone(MockDB.resolutions); },
  async getStats() {
    await delay(80);
    const s = MockDB.usageSeries;
    const month = aggUsage(s.slice(30));      // 近30天
    const prev = aggUsage(s.slice(0, 30));    // 前30天(真实环比基准)
    return clone({ ...MockDB.stats, ...month, prev });
  },
  async getUsage(period = 'month') {
    await delay(90);
    const s = MockDB.usageSeries;
    const n = period === 'week' ? 7 : 30;
    const cur = s.slice(60 - n);
    const prev = s.slice(60 - 2 * n, 60 - n);
    const agg = aggUsage(cur), prevAgg = aggUsage(prev);
    const series = cur.map((d, k) => ({ label: `${k + 1}`, output: d.output, cost: +d.cost.toFixed(2) }));
    const by_model = MockDB.models.map((m, idx) => {
      const share = [0.5, 0.3, 0.2][idx] || 0.1;
      const count = Math.round(agg.output_count * share);
      return { name: m.name, count, avg_s: m.eta_s, cost: +(count * m.cost_usd).toFixed(2) };
    });
    return clone({ period, ...agg, prev: prevAgg, series, by_model });
  },
  async getSettings() { await delay(60); return clone(MockDB.settings); },
  async updateSettings(patch) { Object.assign(MockDB.settings, patch); await delay(80); return clone(MockDB.settings); },
  async getIntegration() { await delay(60); return clone(MockDB.integration); },
  async updateIntegration(patch) { Object.assign(MockDB.integration, patch); await delay(80); return clone(MockDB.integration); },

  async listTasks() {
    await delay(50);
    return MockDB.tasks.map((t) => { const { _t0, _dur, ...pub } = t; return clone(pub); });
  },

  async createTask({ file, imageUrl, source, modelId, resolution, dpi, bg, ratio, coverage, saturation }) {
    await delay(250);
    const model = MockDB.models.find((m) => m.id === modelId) || MockDB.models[0];
    const url = imageUrl || (file && file._dataUrl) || svgThumb(Math.floor(Math.random() * 360), '❋');
    const task = {
      id: 'T-0' + MockDB.seq++,
      file_name: file ? file.name : 'sku_item_main.jpg',
      source, model_name: model.name, model_id: model.id, resolution,
      status: 'queued', submitted_at: '刚刚', cost_usd: model.cost_usd,
      original_url: url, result_url: url, thumb_url: null, rerun_of: null,
      eta_s: model.eta_s, _t0: Date.now(), _dur: 12000 + Math.random() * 8000,
      dpi, bg, ratio, coverage, saturation,
    };
    MockDB.tasks.unshift(task);
    MockDB.stats.credits_left -= model.credits;
    if (INSTANT_MOCK) finishTask(task);   // 秒出结果，直接返回 done
    return clone(task);
  },

  async createBatch(items) {
    const out = [];
    for (const it of items) out.push(await this.createTask(it));
    return out;
  },

  async cancelTask(id) {
    await delay(100);
    const t = MockDB.tasks.find((x) => x.id === id);
    if (t && (t.status === 'queued' || t.status === 'processing')) {
      MockDB.tasks = MockDB.tasks.filter((x) => x.id !== id);
    }
    return { ok: true };
  },

  async rerunTask(id, modelId, resolution, route) {
    await delay(200);
    const o = MockDB.tasks.find((x) => x.id === id);
    const model = MockDB.models.find((m) => m.id === modelId);
    const task = {
      id: 'T-0' + MockDB.seq++,
      file_name: o.file_name, source: o.source, route: route === 'cv' ? 'cv' : undefined,
      model_name: model.name, model_id: model.id, resolution: resolution || o.resolution,
      status: 'queued', submitted_at: '刚刚', cost_usd: model.cost_usd,
      original_url: o.original_url,
      result_url: svgThumb(Math.floor(Math.random() * 360), '❋'),
      thumb_url: null, rerun_of: o.id,
      eta_s: model.eta_s, _t0: Date.now(), _dur: 12000 + Math.random() * 6000,
    };
    // 原任务标记已重试(失败任务重试后移出失败列表)
    o.retried_by = task.id; o.retried_at = '刚刚';
    MockDB.tasks.unshift(task);
    MockDB.stats.credits_left -= model.credits;
    if (INSTANT_MOCK) finishTask(task);   // 重跑同样秒出
    return clone(task);
  },

  async reviewTask(id, verdict) {
    await delay(80);
    const t = MockDB.tasks.find((x) => x.id === id);
    if (t && t.status === 'done') t.qc = verdict;
    return clone({ id, verdict });
  },

  async reviewBatch(ids, verdict) {
    await delay(120);
    ids.forEach((id) => {
      const t = MockDB.tasks.find((x) => x.id === id);
      if (t && t.status === 'done') t.qc = verdict;
    });
    return { ok: true, count: ids.length };
  },

  async patchTask(id, blob) {
    await delay(200);
    const t = MockDB.tasks.find((x) => x.id === id);
    const url = URL.createObjectURL(blob);   // mock:用 objectURL 就地替换;真实后端会存盘返回新 URL
    if (t && t.status === 'done') { t.result_url = url; t.thumb_url = url; t.qc = 'pending'; }
    return { id, result_url: url, thumb_url: url, qc: 'pending' };
  },

  async listNotifications() { await delay(50); return clone(MockDB.notifications); },
  async readAllNotifications() { MockDB.notifications = []; await delay(60); return { ok: true }; },
};

window.API = USE_MOCK ? MockAPI : RealAPI;
