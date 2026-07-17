/* 尺码预览(导出弹窗 Tab2)——纯"试穿视图"
   尺码/工艺/自定义尺寸全部由左侧导出控件决定,这里不再自带这些控件。
   本模块只负责:按当前尺码画版型、叠工艺最大印花框、把印花按打版 cm 摆上(可拖动定位/居中/旋转)、实时校验。
   位置仅上身打样参考,不写入导出文件。 */
window.FitPreview = (function () {
  'use strict';
  var NS = 'http://www.w3.org/2000/svg';

  // 男 T 标准美码(cm):肩宽/胸围全围/衣长/袖长。数字化命名与全局一致
  var SIZES = [
    { name: 'S', shoulder: 43, chest: 92, length: 71, sleeve: 22 },
    { name: 'M', shoulder: 45, chest: 102, length: 74, sleeve: 22 },
    { name: 'L', shoulder: 48, chest: 112, length: 76, sleeve: 23 },
    { name: 'XL', shoulder: 51, chest: 122, length: 79, sleeve: 23 },
    { name: '2XL', shoulder: 53, chest: 132, length: 82, sleeve: 25 },
    { name: '3XL', shoulder: 56, chest: 142, length: 84, sleeve: 25 },
    { name: '4XL', shoulder: 58, chest: 152, length: 87, sleeve: 26 },
    { name: '5XL', shoulder: 61, chest: 162, length: 89, sleeve: 27 }
  ];
  var PROC = {
    inkjet: { name: '直喷', maxW: 45, maxH: 58 },
    transfer: { name: '烫画', maxW: 40, maxH: 58 }
  };
  var MIN_CM = 0.2, DPI_MIN = 72, DPI_MAX = 400;
  var VB = { x: -68, y: -8, w: 136, h: 106 };

  var C = {
    gridMinor: 'rgba(255,255,255,.05)', gridMid: 'rgba(255,255,255,.09)', gridMajor: 'rgba(255,255,255,.16)',
    accent: '#22d3ee', accentSoft: 'rgba(34,211,238,.10)',
    print: '#8b5cf6', bad: '#f87171', dim: '#22d3ee', muted: '#8b93a8'
  };
  // 衬底(深浅纯)→ 衣服颜色:深色衣 / 浅色衣 / 中性,配相应描边
  var SHIRT = {
    'checker': { fill: '#12151f', line: 'rgba(233,236,245,.5)' },
    'checker-light': { fill: '#eef1f7', line: 'rgba(20,25,45,.55)' },
    'solid': { fill: '#454b5e', line: 'rgba(255,255,255,.55)' }
  };
  function shirtColors() { return SHIRT[S && S.bg] || SHIRT.checker; }

  var stage, layers = {}, S = null, drag = null, inited = false;

  function el(tag, a) { var n = document.createElementNS(NS, tag); for (var k in a) n.setAttribute(k, a[k]); return n; }
  function fmt(v, d) { return v.toFixed(d === undefined ? 1 : d); }
  function $(id) { return document.getElementById(id); }
  function sizeIdxOf(label) { for (var i = 0; i < SIZES.length; i++) if (SIZES[i].name === label) return i; return 3; }

  /* ---------- 衣身几何 ---------- */
  function shirtGeom(s) {
    var a = 22 * Math.PI / 180;
    var armDepth = Math.round(s.length * 0.32 * 10) / 10;
    return {
      hs: s.shoulder / 2, hb: s.chest / 4, slope: 2.4, armDepth: armDepth,
      neckHalf: 8 + s.shoulder * 0.02, neckDrop: 7.5 + s.shoulder * 0.02,
      angle: a, cuff: armDepth * 0.62, length: s.length, sleeve: s.sleeve
    };
  }
  function shirtPath(g) {
    var shoulderR = [g.hs, g.slope];
    var sleeveEndR = [g.hs + g.sleeve * Math.cos(g.angle), g.slope + g.sleeve * Math.sin(g.angle)];
    var cuffR = [sleeveEndR[0] - g.cuff * Math.sin(g.angle), sleeveEndR[1] + g.cuff * Math.cos(g.angle)];
    var pitR = [g.hb, g.armDepth], hemR = [g.hb, g.length];
    function m(p) { return [-p[0], p[1]]; }
    var shoulderL = m(shoulderR), sleeveEndL = m(sleeveEndR), cuffL = m(cuffR), pitL = m(pitR), hemL = m(hemR);
    var neckR = [g.neckHalf, 0.6], neckL = [-g.neckHalf, 0.6];
    function pt(p) { return p[0].toFixed(2) + ' ' + p[1].toFixed(2); }
    return 'M ' + pt(neckL) + ' L ' + pt(shoulderL) + ' L ' + pt(sleeveEndL) + ' L ' + pt(cuffL) +
      ' Q ' + pt([pitL[0] - 2.5, g.armDepth - 1]) + ' ' + pt(pitL) + ' L ' + pt(hemL) + ' L ' + pt(hemR) +
      ' L ' + pt(pitR) + ' Q ' + pt([pitR[0] + 2.5, g.armDepth - 1]) + ' ' + pt(cuffR) +
      ' L ' + pt(sleeveEndR) + ' L ' + pt(shoulderR) + ' L ' + pt(neckR) + ' Q 0 2.2 ' + pt(neckL) + ' Z';
  }
  function frontNeckPath(g) {
    return 'M ' + (-g.neckHalf).toFixed(2) + ' 0.6 Q 0 ' + (g.neckDrop + 2).toFixed(2) + ' ' + g.neckHalf.toFixed(2) + ' 0.6';
  }

  /* ---------- 静态层 ---------- */
  function buildGrid(root) {
    var minor = '', mid = '', major = '', x, y;
    for (x = Math.ceil(VB.x); x <= VB.x + VB.w; x++) {
      var seg = 'M ' + x + ' ' + VB.y + ' V ' + (VB.y + VB.h) + ' ';
      if (x % 10 === 0) major += seg; else if (x % 5 === 0) mid += seg; else minor += seg;
    }
    for (y = Math.ceil(VB.y); y <= VB.y + VB.h; y++) {
      var s2 = 'M ' + VB.x + ' ' + y + ' H ' + (VB.x + VB.w) + ' ';
      if (y % 10 === 0) major += s2; else if (y % 5 === 0) mid += s2; else minor += s2;
    }
    root.appendChild(el('path', { d: minor, stroke: C.gridMinor, fill: 'none', 'stroke-width': 0.06 }));
    root.appendChild(el('path', { d: mid, stroke: C.gridMid, fill: 'none', 'stroke-width': 0.08 }));
    root.appendChild(el('path', { d: major, stroke: C.gridMajor, fill: 'none', 'stroke-width': 0.1 }));
    for (x = Math.ceil(VB.x / 10) * 10; x <= VB.x + VB.w; x += 10) {
      var t = el('text', { x: x + 0.5, y: VB.y + 2.4, 'font-size': 1.7, fill: C.muted, 'font-family': 'ui-monospace, Menlo, monospace' });
      t.textContent = x; root.appendChild(t);
    }
    for (y = 0; y <= VB.y + VB.h; y += 10) {
      var t2 = el('text', { x: VB.x + 0.6, y: y - 0.5, 'font-size': 1.7, fill: C.muted, 'font-family': 'ui-monospace, Menlo, monospace' });
      t2.textContent = y; root.appendChild(t2);
    }
  }
  function dimLine(root, x1, y1, x2, y2, label, opts) {
    opts = opts || {};
    var gr = el('g', {}), tick = 0.9;
    gr.appendChild(el('line', { x1: x1, y1: y1, x2: x2, y2: y2, stroke: C.dim, 'stroke-width': 0.12, 'stroke-dasharray': opts.dash || 'none' }));
    if (y1 === y2) {
      gr.appendChild(el('line', { x1: x1, y1: y1 - tick, x2: x1, y2: y1 + tick, stroke: C.dim, 'stroke-width': 0.12 }));
      gr.appendChild(el('line', { x1: x2, y1: y2 - tick, x2: x2, y2: y2 + tick, stroke: C.dim, 'stroke-width': 0.12 }));
    } else {
      gr.appendChild(el('line', { x1: x1 - tick, y1: y1, x2: x1 + tick, y2: y1, stroke: C.dim, 'stroke-width': 0.12 }));
      gr.appendChild(el('line', { x1: x2 - tick, y1: y2, x2: x2 + tick, y2: y2, stroke: C.dim, 'stroke-width': 0.12 }));
    }
    var t = el('text', {
      x: opts.tx !== undefined ? opts.tx : (x1 + x2) / 2, y: opts.ty !== undefined ? opts.ty : (y1 + y2) / 2 - 0.8,
      'font-size': 2, fill: C.dim, 'text-anchor': opts.anchor || 'middle', 'font-family': 'ui-monospace, Menlo, monospace', 'font-weight': '600'
    });
    t.textContent = label; gr.appendChild(t); root.appendChild(gr);
  }
  function buildStage() {
    stage.setAttribute('viewBox', VB.x + ' ' + VB.y + ' ' + VB.w + ' ' + VB.h);
    stage.innerHTML = '';
    var grid = el('g', {}); buildGrid(grid); stage.appendChild(grid);
    layers.shirt = el('g', {}); stage.appendChild(layers.shirt);
    layers.limit = el('g', {}); stage.appendChild(layers.limit);
    layers.print = el('g', {}); stage.appendChild(layers.print);
    layers.dims = el('g', { 'pointer-events': 'none' }); stage.appendChild(layers.dims);
  }

  function renderShirt() {
    var s = SIZES[S.sizeIdx], g = shirtGeom(s), root = layers.shirt, sc = shirtColors();
    root.innerHTML = '';
    root.appendChild(el('path', { d: shirtPath(g), fill: sc.fill, stroke: sc.line, 'stroke-width': 0.28, 'stroke-linejoin': 'round' }));
    root.appendChild(el('path', { d: frontNeckPath(g), fill: 'none', stroke: sc.line, 'stroke-width': 0.22 }));
    root.appendChild(el('line', { x1: 0, y1: g.neckDrop + 2, x2: 0, y2: g.length, stroke: C.gridMajor, 'stroke-width': 0.1, 'stroke-dasharray': '1 1' }));
    var dims = el('g', {});
    dimLine(dims, -g.hs, -3.4, g.hs, -3.4, '肩宽 ' + s.shoulder);
    dimLine(dims, -g.hb, g.armDepth + 4, g.hb, g.armDepth + 4, '胸宽 ' + (s.chest / 2) + '(胸围 ' + s.chest + ')');
    dimLine(dims, g.hb + 3.5, g.slope, g.hb + 3.5, g.length, '衣长 ' + s.length, { anchor: 'start', tx: g.hb + 4.6, ty: (g.slope + g.length) / 2 });
    root.appendChild(dims);
    var tag = el('text', { x: -g.hb, y: g.length + 4.6, 'font-size': 3, 'font-weight': '700', fill: C.muted });
    tag.textContent = s.name + ' 码 · 男 T' + (S.mannequin ? '(基准版型)' : ''); root.appendChild(tag);
    renderLimit(g);
  }
  function renderLimit(g) {
    var root = layers.limit; root.innerHTML = '';
    if (!S.showLimit) return;
    var p = PROC[S.craft], top = g.neckDrop + 3;
    root.appendChild(el('rect', { x: -p.maxW / 2, y: top, width: p.maxW, height: p.maxH, fill: C.accentSoft, stroke: C.accent, 'stroke-width': 0.14, 'stroke-dasharray': '1.4 1', 'pointer-events': 'none' }));
    var t = el('text', { x: -p.maxW / 2 + 1, y: top + p.maxH - 1.2, 'font-size': 1.9, fill: C.accent, 'font-family': 'ui-monospace, Menlo, monospace', 'font-weight': '600' });
    t.textContent = p.name + ' 最大 ' + p.maxW + ' × ' + p.maxH; root.appendChild(t);
  }

  /* ---------- 校验 ---------- */
  function fitCheck() {
    var p = PROC[S.craft], w = S.print.w, h = S.print.h;
    if (w < MIN_CM || h < MIN_CM) return { cls: 'bad', text: '小于最小 0.2cm' };
    if (w <= p.maxW && h <= p.maxH) return { cls: 'ok', text: '符合 ' + p.name };
    if (h <= p.maxW && w <= p.maxH) return { cls: 'warn', text: '旋转 90° 后可印' };
    return { cls: 'bad', text: '超出 ' + p.maxW + ' × ' + p.maxH };
  }
  function currentDpi() {
    if (!S.img || !S.img.pxW) return null;
    var along = S.print.rot ? S.print.h : S.print.w;
    return S.img.pxW / (along / 2.54);
  }

  /* ---------- 印花层(只可拖动定位,不可缩放) ---------- */
  function renderPrint() {
    var root = layers.print; root.innerHTML = '';
    if (!S.img) return;
    var pr = S.print, fit = fitCheck();
    var border = fit.cls === 'bad' ? C.bad : C.print;
    var img = el('image', { preserveAspectRatio: 'none' });
    img.setAttributeNS('http://www.w3.org/1999/xlink', 'href', S.img.src);
    img.setAttribute('href', S.img.src);
    if (pr.rot) {
      var cx = pr.x + pr.w / 2, cy = pr.y + pr.h / 2;
      img.setAttribute('x', cx - pr.h / 2); img.setAttribute('y', cy - pr.w / 2);
      img.setAttribute('width', pr.h); img.setAttribute('height', pr.w);
      img.setAttribute('transform', 'rotate(90 ' + cx + ' ' + cy + ')');
    } else {
      img.setAttribute('x', pr.x); img.setAttribute('y', pr.y);
      img.setAttribute('width', pr.w); img.setAttribute('height', pr.h);
    }
    root.appendChild(img);
    root.appendChild(el('rect', { x: pr.x, y: pr.y, width: pr.w, height: pr.h, fill: 'transparent', stroke: border, 'stroke-width': 0.16, 'stroke-dasharray': '0.9 0.7', cursor: 'move', id: 'fpBox' }));
    var tw = el('text', { x: pr.x + pr.w / 2, y: pr.y - 0.8, 'font-size': 2, 'text-anchor': 'middle', fill: border, 'font-weight': '600', 'font-family': 'ui-monospace, Menlo, monospace', 'pointer-events': 'none' });
    tw.textContent = fmt(pr.w) + ' cm'; root.appendChild(tw);
    var th = el('text', { x: pr.x + pr.w + 0.8, y: pr.y + pr.h / 2, 'font-size': 2, fill: border, 'font-weight': '600', 'font-family': 'ui-monospace, Menlo, monospace', 'pointer-events': 'none' });
    th.textContent = fmt(pr.h) + ' cm'; root.appendChild(th);
    var g = shirtGeom(SIZES[S.sizeIdx]), neckY = g.neckDrop + 2;
    layers.dims.innerHTML = '';
    if (pr.y > neckY + 1.5) dimLine(layers.dims, pr.x + 2.5, neckY, pr.x + 2.5, pr.y, fmt(pr.y - neckY), { dash: '0.6 0.6', anchor: 'start', tx: pr.x + 3.4 });
    bindPrint();
  }

  function renderStats() {
    var s = SIZES[S.sizeIdx], g = shirtGeom(s), fit = fitCheck();
    $('fpSizeStatus').innerHTML = '<span class="fp-pill ' + fit.cls + '">' + fit.text + '</span>';
    var dpi = currentDpi();
    if (dpi === null) { $('fpDpiStatus').textContent = '—'; }
    else {
      var cls = dpi < DPI_MIN ? 'bad' : (dpi > DPI_MAX ? 'warn' : 'ok');
      $('fpDpiStatus').innerHTML = '<span class="fp-pill ' + cls + '">' + Math.round(dpi) + ' DPI</span>';
    }
    $('fpChest').textContent = S.img ? fmt(S.print.w / (s.chest / 2) * 100, 0) + '%' : '—';
    var neckY = g.neckDrop + 2;
    $('fpNeck').textContent = S.img ? fmt(S.print.y - neckY) + 'cm' : '—';
    var cx = S.print.x + S.print.w / 2;
    $('fpXoff').textContent = S.img ? (Math.abs(cx) < 0.5 ? '居中' : (cx > 0 ? '右' : '左') + fmt(Math.abs(cx)) + 'cm') : '—';
  }
  function renderAll() { renderShirt(); renderPrint(); renderStats(); }

  /* ---------- 交互:仅拖动定位 ---------- */
  function svgPoint(evt) {
    var pt = stage.createSVGPoint(); pt.x = evt.clientX; pt.y = evt.clientY;
    return pt.matrixTransform(stage.getScreenCTM().inverse());
  }
  function bindPrint() {
    var box = $('fpBox');
    if (box) box.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      var p = svgPoint(e);
      drag = { sx: p.x, sy: p.y, ox: S.print.x, oy: S.print.y };
      try { stage.setPointerCapture(e.pointerId); } catch (err) {}
    });
  }
  function bindStage() {
    stage.addEventListener('pointermove', function (e) {
      if (!drag) return;
      var p = svgPoint(e);
      S.print.x = drag.ox + (p.x - drag.sx);
      S.print.y = drag.oy + (p.y - drag.sy);
      renderPrint(); renderStats();
    });
    function end(e) { if (drag) { drag = null; try { stage.releasePointerCapture(e.pointerId); } catch (err) {} } }
    stage.addEventListener('pointerup', end);
    stage.addEventListener('pointercancel', end);
  }
  function bindControls() {
    $('fpShowLimit').addEventListener('change', function (e) { S.showLimit = e.target.checked; renderAll(); });
    $('fpCenter').addEventListener('click', function () { S.print.x = -S.print.w / 2; renderPrint(); renderStats(); });
    $('fpReset').addEventListener('click', function () { resetPrint(); renderAll(); });
  }
  function resetPrint() {
    var g = shirtGeom(SIZES[S.sizeIdx]);
    S.print = { x: -S.baseW / 2, y: g.neckDrop + 7, w: S.baseW, h: S.baseH, rot: false };
  }

  return {
    // ctx: { imgUrl, imgPxW, imgPxH, craft, sizeLabel, wCm, hCm, mannequin }
    open: function (ctx) {
      stage = $('fpStage'); if (!stage) return;
      if (!inited) { bindControls(); bindStage(); inited = true; }
      // 版型/工艺来自当前 SPU(app.js 注入 window.PL_SPU),缺失时用内置默认
      if (window.PL_SPU && window.PL_SPU.sizes) {
        SIZES = Object.keys(window.PL_SPU.sizes).map(function (name) {
          var m = window.PL_SPU.sizes[name];
          return { name: name, shoulder: m.shoulder, chest: m.chest, length: m.length, sleeve: m.sleeve };
        });
        if (window.PL_SPU.crafts) PROC = window.PL_SPU.crafts;
      }
      var w = ctx.wCm > 0 ? ctx.wCm : 30, h = ctx.hCm > 0 ? ctx.hCm : 30;
      S = {
        sizeIdx: sizeIdxOf(ctx.sizeLabel), craft: PROC[ctx.craft] ? ctx.craft : 'inkjet',
        showLimit: $('fpShowLimit') ? $('fpShowLimit').checked : true,
        img: ctx.imgUrl ? { src: ctx.imgUrl, pxW: ctx.imgPxW || 0, pxH: ctx.imgPxH || 0 } : null,
        baseW: w, baseH: h, print: null, mannequin: !!ctx.mannequin, bg: ctx.bg || 'checker'
      };
      resetPrint();
      buildStage(); renderAll();
    }
  };
})();
