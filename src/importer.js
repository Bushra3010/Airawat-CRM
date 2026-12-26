'use strict';
/**
 * Product import from a spreadsheet. The browser reads the file and sends the cells;
 * columns are recognised by their heading. Products are matched by SKU: a new SKU is
 * added, an existing one gets the filled-in cells updated (blank cells change nothing).
 * Quantity is only used as opening stock for new products, so importing the same
 * sheet twice never counts stock twice.
 */
const inv = require('./inventory');
const { nextCode, newToken } = require('./codes');
const { afterDiscount, checkPrices } = require('./pricing');

const MAX_ROWS = 2000;
const COLUMNS = {
  sku: ['sku', 'skucode', 'skuno', 'itemcode', 'productcode', 'code', 'itemno', 'articleno', 'articlecode'],
  name: ['name', 'productname', 'product', 'itemname', 'item', 'title', 'particulars'],
  variant_label: ['variant', 'variantlabel'],
  category: ['category', 'productcategory', 'type'],
  vendor: ['vendor', 'vendorname', 'supplier', 'suppliername', 'party', 'partyname'],
  mrp: ['mrp', 'mrpprice', 'mrprs', 'maximumretailprice', 'maxretailprice', 'listprice'],
  discount: ['discount', 'discountpercent', 'discountpercentage', 'disc', 'discpercent', 'off'],
  selling_price: ['sellingprice', 'saleprice', 'salesprice', 'price', 'rate', 'discountprice', 'discountedprice', 'afterdiscount', 'priceafterdiscount', 'afterdiscountprice', 'offerprice', 'netprice', 'finalprice', 'sp'],
  cost_price: ['cost', 'costprice', 'purchaseprice', 'purchasecost', 'buyingprice', 'landingcost', 'cp'],
  qty: ['qty', 'quantity', 'stock', 'openingstock', 'openingqty', 'instock', 'pcs', 'units', 'stockqty'],
  hsn: ['hsn', 'hsncode', 'hsnsac'],
  gst_rate: ['gst', 'gstrate', 'gstpercent', 'tax', 'taxrate'],
  low_stock_at: ['lowstock', 'lowstockat', 'lowstockalert', 'lowstockalertat', 'reorderlevel', 'minstock'],
  material: ['material'], finish: ['finish', 'colour', 'color'], description: ['description', 'details'],
};
const FIELD_OF = new Map(Object.entries(COLUMNS).flatMap(([f, names]) => names.map((n) => [n, f])));
const NUMERIC = { mrp: 'MRP', discount: 'Discount', selling_price: 'Price', cost_price: 'Cost', qty: 'Quantity', gst_rate: 'GST', low_stock_at: 'Low stock' };
const PRODUCT_COLS = ['name', 'variant_label', 'category', 'vendor', 'mrp', 'selling_price', 'cost_price', 'hsn', 'gst_rate', 'low_stock_at', 'material', 'finish', 'description'];

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const text = (v) => (v == null ? '' : String(v).trim());

function fieldOf(heading) {
  const h = text(heading).toLowerCase();
  // "Discount (Rs)" is an amount, not a percentage: do not guess
  if (/disc/.test(h) && !/price|after/.test(h) && /₹|\brs\b|\binr\b|amount|amt/.test(h)) return null;
  const key = h.replace(/\(.*?\)/g, '').replace(/%/g, '').replace(/[^a-z0-9]/g, '');
  return FIELD_OF.get(key) || null;
}

/** "₹ 20,000", "Rs. 20000/-", "-20%" → number; blank → null; anything else → NaN */
function toNumber(v) {
  if (typeof v === 'number') return v;
  const s = text(v);
  if (!s) return null;
  const t = s.replace(/₹|rs\.?|inr/gi, '').replace(/\/-\s*$/, '').replace(/[,\s%]/g, '');
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : NaN;
}

/** Spreadsheet cells → one record per row, using the heading row. */
function parseGrid(grid) {
  if (!Array.isArray(grid)) throw bad('The file could not be read');
  let at = -1, fields = [];
  for (let i = 0; i < Math.min(grid.length, 15); i++) {
    const f = (Array.isArray(grid[i]) ? grid[i] : []).map(fieldOf);
    if (f.includes('sku') && new Set(f.filter(Boolean)).size >= 2) { at = i; fields = f; break; }
  }
  if (at < 0) throw bad('No heading row found. The sheet needs a column named "SKU" and at least one more, such as "Name" or "MRP".');
  const dup = fields.find((f, i) => f && fields.indexOf(f) !== i);
  if (dup) throw bad(`Two columns look the same: ${grid[at].filter((_, i) => fields[i] === dup).map((h) => `"${text(h)}"`).join(' and ')}. Rename or remove one.`);
  const body = grid.slice(at + 1).map((cells, i) => ({ row: at + 2 + i, cells: Array.isArray(cells) ? cells : [] })).filter((r) => r.cells.some((c) => text(c)));
  if (!body.length) throw bad('There are no products below the heading row');
  if (body.length > MAX_ROWS) throw bad(`Too many rows (${body.length}). Import up to ${MAX_ROWS} at a time.`);
  const records = body.map(({ row, cells }) => {
    const rec = { row };
    fields.forEach((f, i) => {
      if (!f || !text(cells[i])) return;
      rec[f] = f in NUMERIC ? toNumber(cells[i]) : text(cells[i]).slice(0, f === 'description' ? 2000 : 200);
      if (Number.isNaN(rec[f])) { rec[f] = null; rec.error ||= `${NUMERIC[f]} "${text(cells[i]).slice(0, 30)}" is not a number`; }
    });
    return rec;
  });
  // Excel stores a cell shown as 20% as 0.2 (same for GST)
  for (const f of ['discount', 'gst_rate']) {
    const vals = records.map((r) => r[f]).filter((v) => v);
    if (vals.length && vals.every((v) => Math.abs(v) < 1)) records.forEach((r) => { if (r[f]) r[f] = Math.round(r[f] * 1e4) / 100; });
  }
  return { records, columns: fields.filter(Boolean), ignored: grid[at].filter((h, i) => text(h) && !fields[i]).map(text) };
}

/** Decide what each record will do. Bad rows carry `error` and are never saved. */
async function plan(db, records) {
  if (!Array.isArray(records) || !records.length) throw bad('Nothing to import');
  if (records.length > MAX_ROWS) throw bad(`Import up to ${MAX_ROWS} rows at a time`);
  const skuOf = (r) => text(r.sku).toUpperCase();
  const existing = new Map((await db.query('SELECT id, sku, name, mrp, selling_price FROM products WHERE UPPER(sku) = ANY($1)', [records.map(skuOf)])).map((p) => [p.sku.toUpperCase(), p]));
  const seen = new Map();
  return records.map((src) => {
    const out = { row: Number(src.row) || null, sku: skuOf(src) };
    for (const k of PRODUCT_COLS) if (!(k in NUMERIC) && text(src[k])) out[k] = text(src[k]);
    try {
      if (src.error) throw bad(text(src.error).slice(0, 200));
      if (!out.sku) throw bad('SKU is missing');
      if (seen.has(out.sku)) throw bad(`Same SKU as row ${seen.get(out.sku)}`);
      seen.set(out.sku, out.row);
      for (const k of Object.keys(NUMERIC)) {
        if (src[k] == null || src[k] === '') continue;
        out[k] = Number(src[k]);
        if (!Number.isFinite(out[k])) throw bad(`${NUMERIC[k]} is not a number`);
        if (k === 'discount') out[k] = Math.abs(out[k]);
        if (out[k] < 0) throw bad(`${NUMERIC[k]} cannot be negative`);
        if (['qty', 'low_stock_at'].includes(k) && !Number.isInteger(out[k])) throw bad(`${NUMERIC[k]} must be a whole number`);
      }
      const old = existing.get(out.sku);
      out.id = old ? old.id : null;
      out.action = old ? 'update' : 'new';
      if (!old && !out.name) throw bad('Name is missing');
      const mrp = out.mrp ?? (old ? old.mrp : null);
      if (out.discount != null) {
        if (out.discount >= 100) throw bad('Discount must be a percentage below 100');
        if (mrp == null) throw bad('Discount given but MRP is missing');
        const calc = afterDiscount(mrp, out.discount);
        if (out.selling_price == null) out.selling_price = calc;
        else if (Math.abs(out.selling_price - calc) > Math.max(1, mrp * 0.005)) throw bad(`Price ${out.selling_price} does not match MRP ${mrp} less ${out.discount}% (${calc})`);
      } else if (out.mrp != null && out.selling_price == null && !(old && old.selling_price != null)) out.selling_price = out.mrp;
      checkPrices(mrp, out.selling_price ?? (old ? old.selling_price : null));
      if (old && out.qty != null) { out.qty_ignored = true; delete out.qty; }
      if (old && !out.name) out.current_name = old.name;
    } catch (e) {
      if (e.status !== 400) throw e;
      out.error = e.message; out.action = 'error';
    }
    return out;
  });
}

/** Save one batch. All of it is saved or, if anything fails, none of it. */
async function commit(db, records, { locationId, userId }) {
  return db.tx(async (t) => {
    t.inTx = true;
    const rows = await plan(t, records);
    const broken = rows.find((r) => r.error);
    if (broken) throw bad(`Row ${broken.row}: ${broken.error}`);
    if (rows.some((r) => r.qty > 0) && !await t.one('SELECT id FROM locations WHERE id = $1', [Number(locationId) || 0])) throw bad('Choose where the opening stock is kept');
    let added = 0, updated = 0, units = 0;
    for (const r of rows) {
      const data = Object.fromEntries(PRODUCT_COLS.filter((k) => r[k] != null).map((k) => [k, r[k]]));
      if (r.id) {
        const keys = Object.keys(data);
        if (keys.length) await t.query(`UPDATE products SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')}, updated_at = now() WHERE id = $${keys.length + 1}`, [...keys.map((k) => data[k]), r.id]);
        updated++;
        continue;
      }
      Object.assign(data, { sku: r.sku, internal_code: await nextCode(t, 'AHP'), public_token: newToken(), tracking: 'sku' });
      const keys = Object.keys(data);
      const p = await t.one(`INSERT INTO products (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, keys.map((k) => data[k]));
      if (r.qty > 0) { await inv.receive(t, { productId: p.id, locationId: Number(locationId), qty: r.qty, reference: 'Opening stock (Excel import)', userId }); units += r.qty; }
      added++;
    }
    return { added, updated, units };
  });
}

module.exports = { parseGrid, plan, commit };
