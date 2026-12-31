'use strict';
/**
 * Barcode / QR labels. One layout engine produces drawing primitives in mm,
 * snapped to the printer's dot grid; PDF (A4 sheets or thermal rolls) and ZPL
 * are rendered from it, and the tests rasterise the same primitives to prove
 * the printed codes decode at the chosen size.
 *
 * Label data is built from an explicit whitelist: purchase cost, margin and
 * vendor are never read here.
 */
const QRCode = require('qrcode');
const PDFDocument = require('pdfkit');
const { code128Bars, code128Modules } = require('./codes');
const { dims } = require('./catalog');
const { discountPct } = require('./pricing');
const ZX = require('@zxing/library');

/**
 * QR matrix that is verified to decode with ZXing (used by the staff scanner on
 * phones without a native barcode detector). A small share of valid codes are not
 * read by ZXing at some module sizes depending on the mask pattern, so each code is
 * test-decoded at several sizes and another mask (all are valid per ISO 18004) is
 * chosen when needed.
 */
const qrCache = new Map();
const CHECK_SCALES = [3, 6, 10, 14];
function zxingReads(qr, text) {
  return CHECK_SCALES.every((s) => zxingReadsAt(qr, text, s));
}
function zxingReadsAt(qr, text, s) {
  const n = qr.modules.size, qz = 4, W = (n + 2 * qz) * s;
  const px = new Uint8ClampedArray(W * W).fill(255);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (qr.modules.data[r * n + c]) for (let y = 0; y < s; y++) px.fill(0, ((r + qz) * s + y) * W + (c + qz) * s, ((r + qz) * s + y) * W + (c + qz + 1) * s);
  }
  try { return new ZX.QRCodeReader().decode(new ZX.BinaryBitmap(new ZX.HybridBinarizer(new ZX.RGBLuminanceSource(px, W, W)))).getText() === text; } catch { return false; }
}
function makeQr(text) {
  if (qrCache.has(text)) return qrCache.get(text);
  let qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
  if (!zxingReads(qr, text)) {
    for (let mask = 0; mask < 8; mask++) {
      if (mask === qr.maskPattern) continue;
      const alt = QRCode.create(text, { errorCorrectionLevel: 'M', maskPattern: mask });
      if (zxingReads(alt, text)) { qr = alt; break; }
    }
  }
  if (qrCache.size > 5000) qrCache.clear();
  qrCache.set(text, qr);
  return qr;
}

const PT = 72 / 25.4;        // points per mm
const PT_MM = 25.4 / 72;     // mm per point
const MIN_X_MM = 0.25;       // smallest reliable Code 128 module for handheld scanners
const MIN_QR_MODULE_MM = 0.33;
const MIN_BAR_H_MM = 5;

const DEFAULT_TEMPLATES = [
  { name: 'A4 price tags — 99.1 × 67.7 mm (8 per sheet, 2 × 4)', layout: 'a4', width_mm: 99.1, height_mm: 67.7, cols: 2, rows: 4, margin_top_mm: 13.1, margin_left_mm: 4.65, gap_x_mm: 2.5, gap_y_mm: 0, dpi: 600 },
  { name: 'A4 QR stickers — 48.5 × 55 mm (20 per sheet, 4 × 5)', layout: 'a4', width_mm: 48.5, height_mm: 55, cols: 4, rows: 5, margin_top_mm: 6, margin_left_mm: 4.25, gap_x_mm: 2.5, gap_y_mm: 2.5, dpi: 600 },
  { name: 'A4 sheet — 63.5 × 38.1 mm (21 per sheet)', layout: 'a4', width_mm: 63.5, height_mm: 38.1, cols: 3, rows: 7, margin_top_mm: 15.15, margin_left_mm: 7.2, gap_x_mm: 2.5, gap_y_mm: 0, dpi: 600 },
  { name: 'A4 sheet — 99.1 × 38.1 mm (14 per sheet)', layout: 'a4', width_mm: 99.1, height_mm: 38.1, cols: 2, rows: 7, margin_top_mm: 15.15, margin_left_mm: 4.65, gap_x_mm: 2.5, gap_y_mm: 0, dpi: 600 },
  { name: 'A4 small price tags — 38.1 × 21.2 mm (65 per sheet)', layout: 'a4', width_mm: 38.1, height_mm: 21.2, cols: 5, rows: 13, margin_top_mm: 10.7, margin_left_mm: 4.65, gap_x_mm: 2.5, gap_y_mm: 0, dpi: 600 },
  { name: 'Thermal roll — 50 × 25 mm (203 dpi, barcode or QR)', layout: 'thermal', width_mm: 50, height_mm: 25, dpi: 203 },
  { name: 'Thermal roll — 75 × 50 mm (203 dpi)', layout: 'thermal', width_mm: 75, height_mm: 50, dpi: 203 },
  { name: 'Thermal roll — 100 × 50 mm (300 dpi)', layout: 'thermal', width_mm: 100, height_mm: 50, dpi: 300 },
];

const fmtPrice = (n) => `Rs. ${Math.round(n).toLocaleString('en-IN')}`;

/** Price fields for a label. MRP and discount only when something is actually taken off. */
function prices(opts, mrp, price) {
  const off = opts.show_price ? discountPct(mrp, price) : null;
  return { price: opts.show_price ? price : null, mrp: off ? mrp : null, discount: off };
}

// Approximate Helvetica-Bold width in em, to keep one-line prices from being cut off.
const emWidth = (s) => [...s].reduce((w, c) => w + (/[0-9]/.test(c) ? 0.556 : /[A-Z%]/.test(c) ? 0.8 : /[ .,]/.test(c) ? 0.28 : 0.56), 0);
const fitSize = (s, size, widthMm) => Math.min(size, widthMm / (emWidth(s) * PT_MM));

/** "MRP Rs. 20,000  -20%" above the price after discount; just the price when there is no discount. */
function priceLines(data, scale, widthMm) {
  if (data.price == null) return [];
  const line = (key, s, size) => ({ key, text: s, size: fitSize(s, size * scale, widthMm), bold: true });
  return [
    data.discount ? line('mrp', `MRP ${fmtPrice(data.mrp)}  -${data.discount}%`, 7) : null,
    line('price', fmtPrice(data.price), 9),
  ].filter(Boolean);
}

/** Whitelisted label content for a product or piece. */
async function labelData(db, { type, id }, opts, baseUrl, businessName) {
  if (type === 'piece') {
    const pc = await db.one('SELECT id, piece_code, public_token, mfr_barcode, selling_price, product_id, finish_note FROM pieces WHERE id = $1', [id]);
    if (!pc) throw Object.assign(new Error(`Piece ${id} not found`), { status: 404 });
    const p = await db.one('SELECT name, variant_label, sku, mrp, selling_price, short_specs, length_cm, width_cm, height_cm, material, finish FROM products WHERE id = $1', [pc.product_id]);
    return {
      business: businessName, name: p.variant_label ? `${p.name} — ${p.variant_label}` : p.name, sku: p.sku,
      piece_code: opts.show_piece_id === false ? null : pc.piece_code,
      barcode: (opts.use_mfr && pc.mfr_barcode) || pc.piece_code,
      qr: `${baseUrl}/p/${pc.public_token}`,
      ...prices(opts, p.mrp, pc.selling_price ?? p.selling_price),
      specs: opts.show_specs ? (p.short_specs || [dims(p), p.material, pc.finish_note || p.finish].filter(Boolean).join(' · ')) : null,
    };
  }
  const p = await db.one('SELECT name, variant_label, sku, internal_code, public_token, mfr_barcode, mrp, selling_price, short_specs, length_cm, width_cm, height_cm, material, finish FROM products WHERE id = $1', [id]);
  if (!p) throw Object.assign(new Error(`Product ${id} not found`), { status: 404 });
  return {
    business: businessName, name: p.variant_label ? `${p.name} — ${p.variant_label}` : p.name, sku: p.sku, piece_code: null,
    barcode: (opts.use_mfr && p.mfr_barcode) || p.internal_code,
    qr: `${baseUrl}/p/${p.public_token}`,
    ...prices(opts, p.mrp, p.selling_price),
    specs: opts.show_specs ? (p.short_specs || [dims(p), p.material, p.finish].filter(Boolean).join(' · ')) : null,
  };
}

/** Lay out one label. Returns primitives in mm (origin top-left) plus print-size checks. */
function layoutLabel(data, tpl, opts = {}) {
  const content = opts.content || 'both';     // 'barcode' | 'qr' | 'both'
  if (content === 'barcode' && data.price != null && tpl.width_mm >= 35 && tpl.height_mm >= 20) return layoutPriceTag(data, tpl);
  if (content === 'qr' && tpl.height_mm >= tpl.width_mm * 0.9) return layoutStacked(data, tpl);
  const w = tpl.width_mm, h = tpl.height_mm;
  const dpmm = tpl.dpi / 25.4;
  const snap = (mm) => Math.round(mm * dpmm) / dpmm;
  const pad = Math.max(1.2, Math.min(w, h) * 0.05);
  const innerW = w - 2 * pad, innerH = h - 2 * pad;
  const items = [];
  const checks = { warnings: [] };
  let leftW = innerW;

  if (content !== 'barcode') {
    const qr = makeQr(data.qr);
    const n = qr.modules.size;
    // big enough for phones, small enough to leave room for text
    let maxSize = Math.min(innerH, innerW * (content === 'qr' ? 0.5 : 0.45), n * (content === 'both' ? 0.75 : 1.0));
    if (content === 'both') {
      // leave enough width for the barcode at the minimum reliable bar width
      const minDots = Math.ceil(MIN_X_MM * dpmm - 1e-9);
      const barcodeW = (code128Bars(data.barcode).modules + 20) * (minDots / dpmm);
      const gapFactor = 1 + Math.max(4 / n, 1.5 / maxSize);   // QR quiet gap of 4 modules (min 1.5 mm)
      maxSize = Math.max(Math.min(maxSize, (innerW - barcodeW) / gapFactor), innerW * 0.25);
    }
    const modDots = Math.floor((maxSize * dpmm) / n);
    const mod = modDots / dpmm;
    const size = mod * n;
    const x0 = snap(w - pad - size), y0 = snap(pad + (innerH - size) / 2);
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (!qr.modules.data[r * n + c]) continue;
        let run = 1;
        while (c + run < n && qr.modules.data[r * n + c + run]) run++;
        items.push({ t: 'rect', x: x0 + c * mod, y: y0 + r * mod, w: run * mod, h: mod, qr: true });
        c += run - 1;
      }
    }
    checks.qr = { modules: n, module_mm: +mod.toFixed(3), module_dots: modDots, size_mm: +size.toFixed(2), x: x0, y: y0 };
    if (modDots < 2 || mod < MIN_QR_MODULE_MM) checks.warnings.push(`QR modules are ${mod.toFixed(2)} mm — too small for reliable phone scanning; use a larger label`);
    leftW = innerW - size - Math.max(4 * mod, 1.5);
  }

  let textBottom = h - pad;
  if (content !== 'qr') {
    const { bars, modules } = code128Bars(data.barcode);
    const total = modules + 20;                       // 10-module quiet zone each side
    const xDots = Math.floor((leftW * dpmm) / total);
    const X = xDots / dpmm;
    const hrSize = Math.min(7, Math.max(5, h * 0.2));  // human-readable text (pt)
    const hrH = hrSize * PT_MM * 1.15;
    const barH = Math.min(15, Math.max(MIN_BAR_H_MM, innerH * 0.36));
    const by = snap(h - pad - hrH - barH);
    const bx = snap(pad + 10 * X);
    for (const b of bars) items.push({ t: 'rect', x: bx + b.x * X, y: by, w: b.w * X, h: barH, barcode: true });
    items.push({ t: 'text', x: pad, y: by + barH + 0.2, w: leftW, size: hrSize, text: data.barcode, align: 'center', mono: true, lines: 1, hr: true });
    checks.barcode = { value: data.barcode, modules, x_mm: +X.toFixed(4), x_dots: xDots, width_mm: +(modules * X).toFixed(2), height_mm: +barH.toFixed(2), x: bx, y: by, quiet_mm: +(10 * X).toFixed(2) };
    if (xDots < 1 || X < MIN_X_MM - 0.001) checks.warnings.push(`Barcode bars are ${X.toFixed(3)} mm wide (minimum ${MIN_X_MM} mm) — scanners may fail; use QR only or a wider label`);
    textBottom = by - 0.6;
  }

  // Text block, top to bottom; optional lines are dropped if they do not fit.
  const scale = Math.min(1.5, Math.max(0.75, h / 30));
  const lines = [
    { key: 'business', text: data.business.toUpperCase(), size: 5.5 * scale, bold: true, brand: true },
    { key: 'name', text: data.name, size: 8 * scale, bold: true, lines: 2 },
    { key: 'sku', text: `SKU ${data.sku}`, size: 6 * scale },
    data.piece_code ? { key: 'piece', text: `Piece ID ${data.piece_code}`, size: 6 * scale, bold: true } : null,
    ...priceLines(data, scale, leftW),
    data.specs ? { key: 'specs', text: data.specs, size: 5.5 * scale, lines: 2, optional: true } : null,
  ].filter(Boolean);
  const height = (l, n) => l.size * PT_MM * 1.22 * n;
  const avail = textBottom - pad;
  let used = lines.reduce((s, l) => s + height(l, l.lines || 1), 0);
  // shrink: drop specs, then single-line name, then scale everything down
  if (used > avail) { const i = lines.findIndex((l) => l.optional); if (i >= 0) { used -= height(lines[i], lines[i].lines); lines.splice(i, 1); } }
  const nameLine = lines.find((l) => l.key === 'name');
  if (used > avail && nameLine.lines === 2) { used -= height(nameLine, 1); nameLine.lines = 1; }
  if (used > avail) {
    const f = Math.max(0.55, avail / used);
    lines.forEach((l) => { l.size *= f; });
    if (avail / used < 0.55) checks.warnings.push('Label is too small for all text; some text may be clipped');
  }
  let y = pad;
  for (const l of lines) {
    const n = l.lines || 1;
    items.push({ t: 'text', x: pad, y, w: leftW, size: +l.size.toFixed(2), bold: !!l.bold, brand: !!l.brand, text: l.text, lines: n, key: l.key });
    y += height(l, n);
  }
  return { w, h, items, checks };
}

let measureDoc = null;
/** Exact printed width (mm) of one line of Helvetica. */
function textWidth(s, size, bold) {
  measureDoc = measureDoc || new PDFDocument({ autoFirstPage: false });
  return measureDoc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).widthOfString(s) * PT_MM;
}

/**
 * Price tag: shop name on a red badge, product, SKU, MRP and discount, a red rule,
 * then the price as large as the tag allows above a full-width barcode.
 */
function layoutPriceTag(data, tpl) {
  const w = tpl.width_mm, h = tpl.height_mm;
  const dpmm = tpl.dpi / 25.4;
  const snap = (mm) => Math.round(mm * dpmm) / dpmm;
  // Share of the tag height for each part. Small tags (65 per sheet) use tighter spacing and
  // relatively larger, bolder small print, so it is still readable on paper.
  const small = h < 30;
  const k = small
    ? { pad: 0.036, badge: 0.095, biz: 0.78, gap: 0.012, name: 0.098, sku: 0.078, mrp: 0.095, code: 0.065, bar: 0.2, lead: 1 }
    : { pad: 0.045, badge: 0.095, biz: 0.68, gap: 0.022, name: 0.085, sku: 0.056, mrp: 0.066, code: 0.052, bar: 0.2, lead: 1.15 };
  const pad = small ? h * k.pad : Math.max(1.5, h * k.pad), innerW = w - 2 * pad;
  const items = [], checks = { warnings: [] };
  const pt = (mm) => mm / PT_MM;
  // largest size (pt) up to maxMm tall at which the text fits the width
  const fit = (s, maxMm, bold, width = innerW) => Math.min(pt(maxMm), (width * 0.99) / textWidth(s, 1, bold));
  const line = (key, s, y, size, extra = {}) => items.push({ t: 'text', key, x: pad, y, w: innerW, size: +size.toFixed(2), text: s, lines: 1, ...extra });

  // badge
  const biz = data.business.toUpperCase();
  const badgeH = h * k.badge, side = badgeH * 0.6;
  const bizSize = fit(biz, badgeH * k.biz, true, innerW - 2 * side);
  const bizW = textWidth(biz, bizSize, true);
  items.push({ t: 'box', x: pad, y: pad, w: bizW + 2 * side, h: badgeH, r: badgeH * 0.45, red: true });
  line('business', biz, pad + (badgeH - bizSize * PT_MM * 0.72) / 2, bizSize, { x: pad + side, w: bizW + side, bold: true, white: true });
  let y = pad + badgeH + h * k.gap;

  // product name: one line, or two smaller ones when it is long
  const nameMm = h * k.name;
  const one = fit(data.name, nameMm, true);
  if (one >= pt(nameMm) * 0.7 || small) { const s = Math.max(one, pt(nameMm) * 0.7); line('name', data.name, y, s, { bold: true }); y += s * PT_MM * k.lead; }
  else { const s = pt(nameMm) * 0.7; line('name', data.name, y, s, { bold: true, lines: 2 }); y += s * PT_MM * 1.2 * 2; }
  const sku = `SKU: ${data.sku}${data.piece_code ? `  ·  ${data.piece_code}` : ''}`;
  const skuSize = fit(sku, h * k.sku, small);
  line('sku', sku, y, skuSize, { bold: small }); y += skuSize * PT_MM * (small ? k.lead : 1.2);
  if (data.specs && !small) { const s = fit(data.specs, h * 0.045, false); line('specs', data.specs, y, s); y += s * PT_MM * 1.2; }
  if (data.discount) {
    const m = `MRP ${fmtPrice(data.mrp)}  -${data.discount}%`, s = fit(m, h * k.mrp, true);
    line('mrp', m, y, s, { bold: true }); y += s * PT_MM * (small ? 0.95 : k.lead);
  }
  y += h * 0.008;
  const rule = Math.max(0.3, h * 0.007);
  items.push({ t: 'box', x: pad, y, w: innerW, h: rule, red: true });
  y += rule;

  // barcode, anchored to the bottom
  const { bars, modules } = code128Bars(data.barcode);
  // 10-module quiet zone each side; on small tags the side margin is part of it
  const xDots = Math.floor(((small ? w - 1 : innerW) * dpmm) / (modules + 20));
  const X = xDots / dpmm;
  const hrSize = small ? pt(h * k.code) : Math.max(5, pt(h * k.code)), hrH = hrSize * PT_MM * 1.05;
  const barH = Math.max(MIN_BAR_H_MM, h * k.bar);
  const by = snap(h - pad * (small ? 0.5 : 0.8) - hrH - barH), bx = snap((w - modules * X) / 2);
  for (const b of bars) items.push({ t: 'rect', x: bx + b.x * X, y: by, w: b.w * X, h: barH, barcode: true });
  line('code', data.barcode, by + barH + hrSize * PT_MM * 0.12, hrSize, { align: 'center', hr: true });
  checks.barcode = { value: data.barcode, modules, x_mm: +X.toFixed(4), x_dots: xDots, width_mm: +(modules * X).toFixed(2), height_mm: +barH.toFixed(2), x: bx, y: by, quiet_mm: +(10 * X).toFixed(2) };
  if (xDots < 1 || X < MIN_X_MM - 0.001) checks.warnings.push(`Barcode bars are ${X.toFixed(3)} mm wide (minimum ${MIN_X_MM} mm) — scanners may fail; use a wider label`);

  // price fills what is left between the rule and the barcode (digits are 0.72 em tall, the comma hangs 0.15 em below)
  const room = by - y, price = fmtPrice(data.price);
  const size = fit(price, room / (small ? 0.98 : 1.1), true, innerW * 0.94);
  line('price', price, y + (room - size * PT_MM * 0.88) / 2, size, { align: 'center', bold: true, heavy: true });
  return { w, h, items, checks };
}

/**
 * Tall sticker (e.g. 4 × 5 on A4): shop name on top, a large QR in the middle,
 * then name, SKU / piece ID and price, all centred.
 */
function layoutStacked(data, tpl) {
  const w = tpl.width_mm, h = tpl.height_mm;
  const dpmm = tpl.dpi / 25.4;
  const snap = (mm) => Math.round(mm * dpmm) / dpmm;
  const pad = Math.max(1.5, Math.min(w, h) * 0.05);
  const innerW = w - 2 * pad, innerH = h - 2 * pad;
  const items = [];
  const checks = { warnings: [] };
  const scale = Math.min(1.25, Math.max(0.75, w / 45));
  const lh = (size, n = 1) => size * PT_MM * 1.22 * n;
  const top = { text: data.business.toUpperCase(), size: 5.5 * scale, bold: true, brand: true };
  const below = [
    { key: 'name', text: data.name, size: 7.5 * scale, bold: true, lines: 2 },
    { key: 'sku', text: data.piece_code ? `${data.sku} · ${data.piece_code}` : `SKU ${data.sku}`, size: 6 * scale, bold: !!data.piece_code },
    ...priceLines(data, scale, innerW),
  ].filter(Boolean);
  const gap = 2;   // white space between the QR and the text (quiet zone)
  const textH = lh(top.size) + below.reduce((s, l) => s + lh(l.size, l.lines || 1), 0) + 2 * gap;
  const qr = makeQr(data.qr);
  const n = qr.modules.size;
  const maxSize = Math.min(innerW, innerH - textH);
  const modDots = Math.floor((maxSize * dpmm) / n);
  const mod = modDots / dpmm, size = mod * n;
  let y = pad;
  items.push({ t: 'text', x: pad, y, w: innerW, size: +top.size.toFixed(2), bold: true, brand: true, text: top.text, lines: 1, align: 'center', key: 'business' });
  y += lh(top.size) + gap;
  const x0 = snap(pad + (innerW - size) / 2), y0 = snap(y);
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!qr.modules.data[r * n + c]) continue;
      let run = 1;
      while (c + run < n && qr.modules.data[r * n + c + run]) run++;
      items.push({ t: 'rect', x: x0 + c * mod, y: y0 + r * mod, w: run * mod, h: mod, qr: true });
      c += run - 1;
    }
  }
  checks.qr = { modules: n, module_mm: +mod.toFixed(3), module_dots: modDots, size_mm: +size.toFixed(2), x: x0, y: y0 };
  if (modDots < 2 || mod < MIN_QR_MODULE_MM) checks.warnings.push(`QR modules are ${mod.toFixed(2)} mm — too small for reliable phone scanning; use a larger label`);
  y = y0 + size + gap;
  for (const l of below) {
    const k = l.lines || 1;
    items.push({ t: 'text', x: pad, y, w: innerW, size: +l.size.toFixed(2), bold: !!l.bold, text: l.text, lines: k, align: 'center', key: l.key });
    y += lh(l.size, k);
  }
  return { w, h, items, checks };
}

function placements(tpl, count, startAt = 1) {
  const out = [];
  if (tpl.layout === 'thermal') {
    for (let i = 0; i < count; i++) out.push({ page: i, x: 0, y: 0 });
    return out;
  }
  const perPage = tpl.cols * tpl.rows;
  for (let i = 0; i < count; i++) {
    const slot = i + (startAt - 1);
    const page = Math.floor(slot / perPage), k = slot % perPage;
    const col = k % tpl.cols, row = Math.floor(k / tpl.cols);
    out.push({ page, x: tpl.margin_left_mm + col * (tpl.width_mm + tpl.gap_x_mm), y: tpl.margin_top_mm + row * (tpl.height_mm + tpl.gap_y_mm) });
  }
  return out;
}

/** Render labels to a PDF buffer. A4 sheet or one-label-per-page thermal. */
function renderPdf(labels, tpl, { outline = false, compress = true } = {}) {
  return new Promise((resolve, reject) => {
    const size = tpl.layout === 'a4' ? 'A4' : [tpl.width_mm * PT, tpl.height_mm * PT];
    const doc = new PDFDocument({ size, margin: 0, autoFirstPage: false, compress, info: { Title: 'Labels', Producer: 'Airawat labels' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const pos = placements(tpl, labels.length, tpl.start_at || 1);
    let page = -1;
    labels.forEach((lab, i) => {
      const p = pos[i];
      if (p.page !== page) { doc.addPage({ size, margin: 0 }); page = p.page; }
      const ox = p.x, oy = p.y;
      if (outline) doc.save().lineWidth(0.3).strokeColor('#bbbbbb').roundedRect(ox * PT, oy * PT, lab.w * PT, lab.h * PT, 4).stroke().restore();
      for (const it of lab.items) {
        if (it.t === 'rect') { doc.rect((ox + it.x) * PT, (oy + it.y) * PT, it.w * PT, it.h * PT).fill('#000000'); continue; }
        if (it.t === 'box') { doc.roundedRect((ox + it.x) * PT, (oy + it.y) * PT, it.w * PT, it.h * PT, (it.r || 0) * PT).fill('#d8101f'); continue; }
        const font = it.mono ? 'Courier' : it.bold ? 'Helvetica-Bold' : 'Helvetica';
        if (it.heavy) doc.lineWidth(it.size * 0.03).lineJoin('round').strokeColor('#000000');   // extra-bold price
        doc.font(font).fontSize(it.size).fillColor(it.white ? '#ffffff' : it.brand ? '#c8102e' : '#000000')
          .text(it.text, (ox + it.x) * PT, (oy + it.y) * PT, { width: it.w * PT, height: it.size * 1.25 * it.lines + 1, ellipsis: true, lineGap: 0, align: it.align || 'left', lineBreak: it.lines > 1, ...(it.heavy ? { fill: true, stroke: true } : {}) });
      }
    });
    if (!labels.length) doc.addPage({ size, margin: 0 });
    doc.end();
  });
}

/** ZPL for Zebra-compatible thermal printers (uses the printer's native barcode/QR engine). */
function renderZpl(datas, tpl, opts) {
  const dpmm = tpl.dpi / 25.4;
  const d = (mm) => Math.round(mm * dpmm);
  return datas.map((data) => {
    const lab = layoutLabel(data, tpl, opts);
    const out = ['^XA', '^CI28', `^PW${d(tpl.width_mm)}`, `^LL${d(tpl.height_mm)}`];
    for (const it of lab.items) {
      if (it.t === 'box') { const bh = Math.max(1, d(it.h)); out.push(`^FO${d(it.x)},${d(it.y)}^GB${d(it.w)},${bh},${bh},B,${it.r ? 6 : 0}^FS`); continue; }
      if (it.t !== 'text' || it.hr) continue;
      const fh = Math.max(12, Math.round(it.size * PT_MM * dpmm));
      const clean = it.text.replace(/[\^~]/g, ' ');
      out.push(`^FO${d(it.x)},${d(it.y)}^A0N,${fh},${fh}^FB${d(it.w)},${it.lines},0,${it.align === 'center' ? 'C' : 'L'}${it.white ? '^FR' : ''}^FD${clean}^FS`);
    }
    if (lab.checks.barcode) {
      const b = lab.checks.barcode;
      out.push(`^FO${d(b.x)},${d(b.y)}^BY${Math.max(1, b.x_dots)}^BCN,${d(b.height_mm)},Y,N,N,A^FD${data.barcode.replace(/[\^~]/g, '')}^FS`);
    }
    if (lab.checks.qr) {
      const q = lab.checks.qr;
      out.push(`^FO${d(q.x)},${Math.max(0, d(q.y) - 10)}^BQN,2,${Math.max(1, Math.min(10, q.module_dots))}^FDMA,${data.qr}^FS`);
    }
    out.push('^PQ1', '^XZ');
    return out.join('\n');
  }).join('\n');
}

module.exports = { makeQr, DEFAULT_TEMPLATES, labelData, layoutLabel, renderPdf, renderZpl, placements, MIN_X_MM, code128Modules };
