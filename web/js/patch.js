/* 印花修补台 —— 质检环节的像素级兜底(魔棒清孔 / 填色 / 橡皮涂擦 / 吸管)
 *
 * 两类操作:魔棒(点选相连同色)——色块擦除/色块填充;拖动涂抹——橡皮(擦透明),
 * 专治贴着设计的顽固/糊状污渍。导出透明 PNG,不做全功能编辑器。
 * 注:内部 mode 名 'brush'=橡皮,仅界面文案用中文。
 * 用法:PatchTool.init() 启动时调一次;PatchTool.open({url, fileName, onExport}) 载图打开。
 * onExport(blob) 收到修补后的透明 PNG。
 *
 * 针对 POD 大图(3600×4800≈1700万像素)的两处关键处理:
 *  - 撤销用「差分」而非全图快照(只存被改动像素的旧值),避免内存爆炸
 *  - 泛洪同步执行,点击时给 loading;Web Worker 列为后续优化
 */
window.PatchTool = (function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const UNDO_MAX = 30;

  let cv, ctx, stage, mask, imgData, W = 0, H = 0, zoom = 1, mode = 'erase';
  let onExport = null, fileName = 'result.png', dirty = false;
  const undoStack = [];
  let inited = false;

  /* ---------- toast(复用全局 #toastHost) ---------- */
  let toastT;
  function toast(msg, kind) {
    const host = $('toastHost'); if (!host) return;
    const el = document.createElement('div');
    el.className = 'toast';
    const color = kind === 'warn' ? 'var(--warning)' : kind === 'err' ? 'var(--danger)' : 'var(--success)';
    el.innerHTML = '<span class="tdot"></span><span></span>';
    el.firstChild.style.background = color;
    el.lastElementChild.textContent = msg;
    host.appendChild(el);
    clearTimeout(toastT);
    setTimeout(() => el.remove(), 3600);
  }

  /* ---------- 颜色工具 ---------- */
  const rgbHex = (r, g, b) => '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
  const hexRgb = (h) => ({ r: parseInt(h.slice(1, 3), 16), g: parseInt(h.slice(3, 5), 16), b: parseInt(h.slice(5, 7), 16) });

  /* ---------- 魔棒:泛洪填充(迭代式,防爆栈) ---------- */
  function magicWand(sx, sy, t, contiguous) {
    const d = imgData.data, N = W * H, s = (sy * W + sx) * 4;
    const tr = d[s], tg = d[s + 1], tb = d[s + 2], ta = d[s + 3];
    const m = new Uint8Array(N);
    const match = (i) => {
      const p = i * 4;
      return Math.abs(d[p] - tr) <= t && Math.abs(d[p + 1] - tg) <= t &&
             Math.abs(d[p + 2] - tb) <= t && Math.abs(d[p + 3] - ta) <= t;
    };
    if (contiguous) {
      const stack = [sy * W + sx];
      while (stack.length) {
        const i = stack.pop();
        if (m[i] || !match(i)) continue;
        m[i] = 1;
        const x = i % W, y = (i - x) / W;
        if (x > 0) stack.push(i - 1);
        if (x < W - 1) stack.push(i + 1);
        if (y > 0) stack.push(i - W);
        if (y < H - 1) stack.push(i + W);
      }
    } else {
      for (let i = 0; i < N; i++) if (match(i)) m[i] = 1;
    }
    return m;
  }

  /* ---------- 掩膜向外膨胀 1px(擦除收边去光晕) ---------- */
  function dilate(m) {
    const out = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (m[i]) { out[i] = 1; continue; }
      if ((x > 0 && m[i - 1]) || (x < W - 1 && m[i + 1]) ||
          (y > 0 && m[i - W]) || (y < H - 1 && m[i + W])) out[i] = 1;
    }
    return out;
  }

  /* ---------- 应用掩膜(擦除/填充)+ 差分撤销 ---------- */
  function applyMask(m, kind, fill) {
    const d = imgData.data;
    const idxs = [];
    for (let i = 0; i < W * H; i++) if (m[i]) idxs.push(i);
    if (!idxs.length) return 0;
    // 差分:只存被改动像素的旧 RGBA
    const prev = new Uint8ClampedArray(idxs.length * 4);
    for (let k = 0; k < idxs.length; k++) {
      const q = idxs[k] * 4;
      prev[k * 4] = d[q]; prev[k * 4 + 1] = d[q + 1]; prev[k * 4 + 2] = d[q + 2]; prev[k * 4 + 3] = d[q + 3];
    }
    undoStack.push({ idxs, prev });
    if (undoStack.length > UNDO_MAX) undoStack.shift();
    // 应用
    for (const i of idxs) {
      const q = i * 4;
      if (kind === 'erase') { d[q + 3] = 0; }
      else { d[q] = fill.r; d[q + 1] = fill.g; d[q + 2] = fill.b; d[q + 3] = 255; }
    }
    ctx.putImageData(imgData, 0, 0);
    dirty = true;
    refreshUndo();
    return idxs.length;
  }
  function doUndo() {
    const s = undoStack.pop();
    if (!s) return;
    const d = imgData.data;
    for (let k = 0; k < s.idxs.length; k++) {
      const q = s.idxs[k] * 4;
      d[q] = s.prev[k * 4]; d[q + 1] = s.prev[k * 4 + 1]; d[q + 2] = s.prev[k * 4 + 2]; d[q + 3] = s.prev[k * 4 + 3];
    }
    ctx.putImageData(imgData, 0, 0);
    refreshUndo();
    toast('已撤销');
  }
  function refreshUndo() { $('ptUndo').disabled = undoStack.length === 0; }

  /* ---------- 缩放 / 平移(以光标为锚,照参考实现) ---------- */
  const clampZoom = (z) => Math.max(0.05, Math.min(32, z));
  function applyZoom() {
    cv.style.width = (W * zoom) + 'px';
    cv.style.height = (H * zoom) + 'px';
    $('ptZoom').textContent = Math.round(zoom * 100) + '%';
    updateBrushCursor();
  }
  function zoomAt(clientX, clientY, factor) {
    if (!W) return;
    const r1 = cv.getBoundingClientRect();
    const ix = (clientX - r1.left) / r1.width * W;
    const iy = (clientY - r1.top) / r1.height * H;
    const nz = clampZoom(zoom * factor);
    if (nz === zoom) return;
    zoom = nz; applyZoom();
    const r2 = cv.getBoundingClientRect();
    stage.scrollLeft += (r2.left + ix / W * r2.width) - clientX;
    stage.scrollTop += (r2.top + iy / H * r2.height) - clientY;
  }
  function zoomCenter(factor) {
    const r = stage.getBoundingClientRect();
    zoomAt(r.left + r.width / 2, r.top + r.height / 2, factor);
  }
  function fitZoom() {
    if (!W) return;
    const pad = 56;
    zoom = clampZoom(Math.min((stage.clientWidth - pad) / W, (stage.clientHeight - pad) / H, 1));
    applyZoom();
  }

  /* ---------- 坐标换算(用 getBoundingClientRect 比例,不用 offsetX) ---------- */
  function pointerPx(e) {
    const r = cv.getBoundingClientRect();
    return { x: Math.floor((e.clientX - r.left) / r.width * W), y: Math.floor((e.clientY - r.top) / r.height * H) };
  }

  const isWand = (m) => m === 'erase' || m === 'fill';    // 色块擦除/填充都是魔棒点选
  function setMode(m) {
    mode = m;
    ['erase', 'fill', 'brush', 'pick'].forEach((k) => $('pt' + k.charAt(0).toUpperCase() + k.slice(1)).setAttribute('aria-pressed', String(k === m)));
    $('ptMode').textContent = { erase: '色块擦除', fill: '色块填充', brush: '橡皮', pick: '吸管' }[m];
    cv.style.cursor = m === 'pick' ? 'copy' : 'crosshair';
    // 魔棒参数(容差/只选相连/收边)只在色块擦除/填充时露；橡皮大小只在橡皮时露
    document.querySelectorAll('.patch-bar [data-tool="wand"]').forEach((el) => { el.style.display = isWand(m) ? '' : 'none'; });
    document.querySelectorAll('.patch-bar [data-tool="brush"]').forEach((el) => { el.style.display = m === 'brush' ? '' : 'none'; });
    updateBrushCursor();
  }

  /* ---------- 橡皮:按住拖动涂抹成透明,整段一笔一次撤销 ---------- */
  let painting = false, strokePrev = null, lastBx = 0, lastBy = 0;
  function brushRadius() { return Math.max(1, +$('ptBrushSize').value); }
  // 橡皮范围指示:跟随光标的圆圈(屏幕直径 = 半径×2×缩放),亮白+深色外圈,深浅底都可见
  let bcx = 0, bcy = 0;
  function updateBrushCursor() {
    const el = $('ptBrushCursor'); if (!el) return;
    if (mode !== 'brush' || !imgData) { el.style.display = 'none'; return; }
    const dpx = brushRadius() * 2 * zoom;
    el.style.width = el.style.height = dpx + 'px';
    el.style.left = bcx + 'px'; el.style.top = bcy + 'px';
    el.style.display = 'block';
  }
  function stampBrush(cx, cy) {                       // 在 (cx,cy) 盖一个实心圆,擦成透明
    const r = brushRadius(), r2 = r * r, d = imgData.data;
    const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(W - 1, Math.ceil(cx + r));
    const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(H - 1, Math.ceil(cy + r));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const dx = x - cx, dy = y - cy; if (dx * dx + dy * dy > r2) continue;
      const i = y * W + x, q = i * 4;
      if (!strokePrev.has(i)) strokePrev.set(i, [d[q], d[q + 1], d[q + 2], d[q + 3]]);  // 首次触及才记原值
      d[q + 3] = 0;
    }
  }
  function stampLine(x0, y0, x1, y1) {                // 沿两点连线密集盖章,避免快速拖动留缝
    const dist = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(1, Math.ceil(dist / Math.max(1, brushRadius() / 2)));
    for (let s = 0; s <= steps; s++) stampBrush(x0 + (x1 - x0) * s / steps, y0 + (y1 - y0) * s / steps);
  }
  function brushStart(x, y) { painting = true; strokePrev = new Map(); stampLine(x, y, x, y); lastBx = x; lastBy = y; ctx.putImageData(imgData, 0, 0); }
  function brushMoveTo(x, y) { if (!painting) return; stampLine(lastBx, lastBy, x, y); lastBx = x; lastBy = y; ctx.putImageData(imgData, 0, 0); }
  function brushEnd() {                                // 收笔:把整段涂抹合成一条撤销记录
    if (!painting) return;
    painting = false;
    const idxs = [...strokePrev.keys()];
    if (idxs.length) {
      const prev = new Uint8ClampedArray(idxs.length * 4);
      for (let k = 0; k < idxs.length; k++) {
        const v = strokePrev.get(idxs[k]);
        prev[k * 4] = v[0]; prev[k * 4 + 1] = v[1]; prev[k * 4 + 2] = v[2]; prev[k * 4 + 3] = v[3];
      }
      undoStack.push({ idxs, prev });
      if (undoStack.length > UNDO_MAX) undoStack.shift();
      dirty = true; refreshUndo();
      $('ptCount').textContent = idxs.length.toLocaleString();
    }
    strokePrev = null;
  }

  /* ---------- 一次性绑定 ---------- */
  function init() {
    if (inited) return;
    cv = $('ptCanvas'); ctx = cv.getContext('2d', { willReadFrequently: true }); stage = $('ptStage');
    if (!$('ptBrushCursor')) {   // 橡皮范围圈:亮白描边 + 深色内外圈,深浅底都清晰;不拦鼠标
      const bc = document.createElement('div');
      bc.id = 'ptBrushCursor';
      bc.style.cssText = 'position:fixed;border:2px solid #fff;box-shadow:0 0 0 1.5px rgba(0,0,0,.65),inset 0 0 0 1px rgba(0,0,0,.55);border-radius:50%;pointer-events:none;display:none;transform:translate(-50%,-50%);z-index:9999;';
      document.body.appendChild(bc);
    }
    if (!$('ptRef')) {   // 原图参照:悬浮小窗,可拖动/收起,帮助定位要修补的位置,不挡画布
      const ref = document.createElement('div');
      ref.id = 'ptRef';
      ref.style.cssText = 'position:fixed;top:96px;right:28px;width:230px;z-index:9998;background:#0d1017;border:1px solid #333a48;border-radius:10px;box-shadow:0 10px 34px rgba(0,0,0,.55);overflow:hidden;display:none';
      ref.innerHTML = '<div id="ptRefBar" style="display:flex;align-items:center;justify-content:space-between;padding:6px 10px;font-size:12px;color:#cfd6e6;background:#161b26;cursor:move;user-select:none"><span>原图参照</span><span id="ptRefMin" style="cursor:pointer;padding:0 6px">–</span></div><img id="ptRefImg" alt="原图" style="display:block;width:100%;max-height:58vh;object-fit:contain;background:#0d1017">';
      document.body.appendChild(ref);
      const pill = document.createElement('button');
      pill.id = 'ptRefPill'; pill.type = 'button'; pill.textContent = '🖼 原图';
      pill.style.cssText = 'position:fixed;top:96px;right:28px;z-index:9998;display:none;padding:6px 11px;border-radius:8px;border:1px solid #333a48;background:#161b26;color:#cfd6e6;font-size:12px;cursor:pointer';
      document.body.appendChild(pill);
      $('ptRefMin').onclick = () => { ref.style.display = 'none'; pill.style.display = 'block'; };
      pill.onclick = () => { pill.style.display = 'none'; ref.style.display = 'block'; };
      let rd = null;   // 拖动
      $('ptRefBar').addEventListener('pointerdown', (e) => {
        if (e.target === $('ptRefMin')) return;
        const r = ref.getBoundingClientRect();
        rd = { dx: e.clientX - r.left, dy: e.clientY - r.top };
        try { $('ptRefBar').setPointerCapture(e.pointerId); } catch (x) {}
        e.preventDefault();
      });
      $('ptRefBar').addEventListener('pointermove', (e) => {
        if (!rd) return;
        ref.style.left = (e.clientX - rd.dx) + 'px'; ref.style.top = (e.clientY - rd.dy) + 'px'; ref.style.right = 'auto';
      });
      $('ptRefBar').addEventListener('pointerup', (e) => { rd = null; try { $('ptRefBar').releasePointerCapture(e.pointerId); } catch (x) {} });
    }

    $('ptErase').onclick = () => setMode('erase');
    $('ptFill').onclick = () => setMode('fill');
    $('ptBrush').onclick = () => setMode('brush');
    $('ptPick').onclick = () => setMode('pick');

    const tol = $('ptTol'), tolNum = $('ptTolNum');
    tol.oninput = () => { tolNum.value = tol.value; };
    tolNum.oninput = () => { tol.value = tolNum.value; };
    const bsz = $('ptBrushSize'), bszNum = $('ptBrushSizeNum');
    bsz.oninput = () => { bszNum.value = bsz.value; updateBrushCursor(); };
    bszNum.oninput = () => { bsz.value = bszNum.value; updateBrushCursor(); };

    $('ptUndo').onclick = doUndo;
    $('ptZoomIn').onclick = () => zoomCenter(1.25);
    $('ptZoomOut').onclick = () => zoomCenter(1 / 1.25);
    $('ptZoomFit').onclick = fitZoom;
    $('ptCancel').onclick = () => close(false);
    $('ptClose').onclick = () => close(false);
    $('ptDone').onclick = doExport;

    // 缩放 / 平移手势
    stage.addEventListener('wheel', (e) => {
      if (!W) return;
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) { zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.0125)); return; }
      const looksLikeMouse = e.deltaMode !== 0 || (e.deltaX === 0 && Math.abs(e.deltaY) >= 40 && Number.isInteger(e.deltaY));
      if (looksLikeMouse) { zoomAt(e.clientX, e.clientY, e.deltaY < 0 ? 1.15 : 1 / 1.15); return; }
      stage.scrollLeft += e.deltaX; stage.scrollTop += e.deltaY;
    }, { passive: false });
    let gLast = 1;
    stage.addEventListener('gesturestart', (e) => { e.preventDefault(); gLast = e.scale; });
    stage.addEventListener('gesturechange', (e) => { e.preventDefault(); if (e.scale && gLast) zoomAt(e.clientX, e.clientY, e.scale / gLast); gLast = e.scale; });
    stage.addEventListener('gestureend', (e) => e.preventDefault());

    // 平移(空格/中键拖动)
    let panning = false, panSX = 0, panSY = 0, panL = 0, panT = 0, spaceDown = false, moved = false;
    document.addEventListener('keydown', (e) => {
      if ($('ptMask').classList.contains('open') && e.code === 'Space' && e.target.tagName !== 'INPUT') { spaceDown = true; cv.style.cursor = 'grab'; e.preventDefault(); }
      if ($('ptMask').classList.contains('open') && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); doUndo(); }
      if ($('ptMask').classList.contains('open') && e.key === 'Escape') { close(false); }
    });
    document.addEventListener('keyup', (e) => { if (e.code === 'Space') { spaceDown = false; cv.style.cursor = mode === 'pick' ? 'copy' : 'crosshair'; } });
    cv.addEventListener('mousedown', (e) => {
      moved = false;
      if (spaceDown || e.button === 1) { panning = true; panSX = e.clientX; panSY = e.clientY; panL = stage.scrollLeft; panT = stage.scrollTop; cv.style.cursor = 'grabbing'; e.preventDefault(); return; }
      if (mode === 'brush' && e.button === 0 && imgData) {   // 橡皮:按下起笔
        const { x, y } = pointerPx(e);
        if (x >= 0 && y >= 0 && x < W && y < H) { brushStart(x, y); e.preventDefault(); }
      }
    });
    document.addEventListener('mousemove', (e) => {
      if (panning) { stage.scrollLeft = panL - (e.clientX - panSX); stage.scrollTop = panT - (e.clientY - panSY); moved = true; return; }
      if (painting) { const { x, y } = pointerPx(e); brushMoveTo(x, y); moved = true; }   // 橡皮:拖动涂抹
    });
    document.addEventListener('mouseup', () => {
      if (panning) { panning = false; cv.style.cursor = spaceDown ? 'grab' : (mode === 'pick' ? 'copy' : 'crosshair'); }
      if (painting) brushEnd();   // 橡皮:收笔合并撤销
    });

    // 悬停取样显示
    cv.addEventListener('mousemove', (e) => {
      bcx = e.clientX; bcy = e.clientY; updateBrushCursor();   // 橡皮范围圈跟随
      if (!imgData) return;
      const { x, y } = pointerPx(e);
      if (x < 0 || y < 0 || x >= W || y >= H) { $('ptPos').textContent = '—'; return; }
      $('ptPos').textContent = x + ', ' + y;
      const p = (y * W + x) * 4, d = imgData.data;
      const transparent = d[p + 3] === 0;
      $('ptSwatch').style.background = transparent ? 'transparent' : rgbHex(d[p], d[p + 1], d[p + 2]);
      $('ptColor').textContent = transparent ? '透明' : rgbHex(d[p], d[p + 1], d[p + 2]);
    });
    cv.addEventListener('mouseleave', () => { const el = $('ptBrushCursor'); if (el) el.style.display = 'none'; });

    // 点击执行
    cv.addEventListener('click', (e) => {
      if (!imgData || moved || spaceDown || mode === 'brush') return;   // 橡皮靠 down/move/up 处理,不走点选
      const { x, y } = pointerPx(e);
      if (x < 0 || y < 0 || x >= W || y >= H) return;
      const d = imgData.data, p = (y * W + x) * 4;
      if (mode === 'pick') { $('ptFillc').value = rgbHex(d[p], d[p + 1], d[p + 2]); toast('已取色 ' + $('ptFillc').value); return; }

      const big = W * H > 8_000_000;   // 约 800 万像素以上给 loading;默认 1K–2K 无感
      const run = () => {
        let m = magicWand(x, y, +$('ptTol').value, $('ptContig').checked);
        if (!m.some((v) => v)) { toast('这一点没选中任何区域', 'warn'); return; }
        if (mode === 'erase' && $('ptFeather').checked) m = dilate(m);
        const n = applyMask(m, mode, hexRgb($('ptFillc').value));
        $('ptCount').textContent = n.toLocaleString();
      };
      if (big) { stage.classList.add('busy'); requestAnimationFrame(() => { run(); stage.classList.remove('busy'); }); }
      else run();
    });

    window.addEventListener('resize', () => { if (W && $('ptMask').classList.contains('open')) applyZoom(); });
    inited = true;
  }

  /* ---------- 打开:载入任务结果图 ---------- */
  function open(opts) {
    if (!inited) init();
    onExport = opts.onExport || null;
    fileName = opts.fileName || 'result.png';
    const refEl = $('ptRef'), refPill = $('ptRefPill');   // 原图参照
    if (refEl) {
      if (opts.refUrl) { $('ptRefImg').src = opts.refUrl; refEl.style.display = 'block'; if (refPill) refPill.style.display = 'none'; }
      else { refEl.style.display = 'none'; if (refPill) refPill.style.display = 'none'; }
    }
    const im = new Image();
    im.crossOrigin = 'anonymous';                 // 允许 getImageData(需同源或带 CORS 头)
    im.onload = () => {
      W = im.naturalWidth; H = im.naturalHeight;
      cv.width = W; cv.height = H;
      ctx.clearRect(0, 0, W, H);
      ctx.drawImage(im, 0, 0);
      try {
        imgData = ctx.getImageData(0, 0, W, H);   // 跨域未授权会在此抛错
      } catch (err) {
        toast('图片受跨域限制,无法读取像素(需同源或 CORS)', 'err');
        return;
      }
      undoStack.length = 0; refreshUndo();
      dirty = false;
      setMode('erase');
      $('ptFile').textContent = fileName;
      $('ptSize').textContent = W + ' × ' + H;
      // 分辨率守卫:系统默认 1K–2K、最高 4K;超 4K 只提示不阻断(保真优先)
      if (Math.max(W, H) > 4096) toast(`分辨率 ${W}×${H} 超过 4K,编辑可能偏慢`, 'warn');
      $('ptCount').textContent = '0';
      $('ptMask').classList.add('open');
      fitZoom();
    };
    im.onerror = () => toast('无法载入图片', 'err');
    im.src = opts.url;
  }

  function close(exported) {
    $('ptMask').classList.remove('open');
    imgData = null; W = H = 0; undoStack.length = 0;
    ['ptRef', 'ptRefPill', 'ptBrushCursor'].forEach((id) => { const el = $(id); if (el) el.style.display = 'none'; });
    if (!exported) onExport = null;
  }

  /* ---------- 导出:真透明校验 → 回传 Blob ---------- */
  function doExport() {
    if (!imgData) return;
    if (!dirty) { toast('还没有任何修改', 'warn'); return; }
    // 真透明校验:必须存在透明像素(否则可能不是有效抠图 / 假透明)
    const d = imgData.data;
    let transparent = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] === 0) { transparent++; if (transparent > 50) break; }
    if (transparent === 0) { toast('未检测到透明区域,可能不是有效透明图,请检查', 'err'); return; }

    const btn = $('ptDone'); btn.disabled = true;
    cv.toBlob((blob) => {
      btn.disabled = false;
      if (!blob) { toast('导出失败', 'err'); return; }
      const cb = onExport;
      close(true);
      if (cb) cb(blob);
    }, 'image/png');
  }

  return { init, open };
})();
