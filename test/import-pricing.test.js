'use strict';
/** MRP and discount, two-price labels, vendor sort and Excel import. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers');
const labels = require('../src/labels');
const { parseGrid } = require('../src/importer');
const { discountPct } = require('../src/pricing');

let ctx, sales, manager;
test.before(async () => { ctx = await setup(); [sales, manager] = await Promise.all(['sales', 'manager'].map((u) => ctx.login(u))); });
test.after(() => ctx.close());
const textOf = (lay, key) => (lay.items.find((i) => i.key === key) || {}).text;

test('discount comes from MRP and the price after discount', () => {
  assert.equal(discountPct(20000, 16000), 20);
  assert.equal(discountPct(999, 666), 33.3);
  assert.equal(discountPct(null, 100), null); assert.equal(discountPct(100, 100), null);
});

test('labels print MRP, discount and the price after discount, on every label size', async () => {
  const id = ctx.ids.products.ganesha;
  assert.equal((await manager.put('/products/' + id, { mrp: 20000, selling_price: 16000 })).status, 200);
  assert.equal((await manager.put('/products/' + id, { selling_price: 21000 })).status, 400, 'price above MRP is refused');
  assert.equal((await manager.get('/products/' + id)).body.mrp, 20000);
  const d = await labels.labelData(ctx.db, { type: 'product', id }, { show_price: true }, 'https://x.test', 'Airawat');
  for (const t of (await manager.get('/label-templates')).body) {
    for (const content of ['qr', 'barcode', 'both']) {
      const lay = labels.layoutLabel(d, t, { content });
      assert.equal(textOf(lay, 'mrp'), 'MRP Rs. 20,000  -20%'); assert.equal(textOf(lay, 'price'), 'Rs. 16,000');
      const plain = labels.layoutLabel({ ...d, mrp: null, discount: null }, t, { content });
      assert.equal(textOf(plain, 'mrp'), undefined);
      assert.ok(lay.checks.warnings.length <= plain.checks.warnings.length, `${t.name} ${content}: ${lay.checks.warnings}`);
    }
  }
  const hidden = await labels.labelData(ctx.db, { type: 'product', id }, { show_price: false }, 'https://x.test', 'Airawat');
  assert.equal(hidden.price, null); assert.equal(hidden.mrp, null);
});

test('vendor sort works for managers; vendor stays hidden from sales staff', async () => {
  const m = (await manager.get('/inventory?sort=vendor')).body;
  const v = m.map((x) => (x.vendor || '').toUpperCase());
  assert.deepEqual(v.filter(Boolean), v.filter(Boolean).sort());
  const s = (await sales.get('/inventory?sort=vendor')).body;
  assert.ok(s.every((x) => !('vendor' in x)));
  assert.deepEqual(s.map((x) => x.sku), s.map((x) => x.sku).sort(), 'falls back to SKU order');
});

test('spreadsheet columns, currency text and Excel percentages are understood', () => {
  const g = parseGrid([['Price list'], [], ['Item Code', 'Product Name', 'M.R.P.', 'Discount %', 'Supplier', 'Shelf'], ['a-1', 'Lamp', '₹ 20,000/-', 0.2, 'ABC', 'x'], [null, null], ['a-2', 'Vase', 'Rs. 1,000', 0.125, '', '']]);
  assert.deepEqual(g.ignored, ['Shelf']);
  assert.deepEqual(g.records.map((r) => [r.row, r.sku, r.mrp, r.discount, r.vendor]), [[4, 'a-1', 20000, 20, 'ABC'], [6, 'a-2', 1000, 12.5, undefined]]);
  assert.equal(parseGrid([['SKU', 'MRP', 'After discount'], ['x', 10, 8]]).records[0].selling_price, 8);
  assert.throws(() => parseGrid([['foo', 'bar'], [1, 2]]), /SKU/);
  assert.throws(() => parseGrid([['SKU', 'Price', 'Rate'], ['x', 1, 2]]), /look the same/);
});

test('import adds and updates products, and never counts stock twice', async () => {
  const grid = [['SKU', 'Name', 'Vendor', 'MRP', 'Discount %', 'Qty'],
    ['imp-1', 'Import Lamp', 'ABC', 20000, '-20%', 5], ['IMP-2', 'Import Vase', 'XYZ', 500, null, null],
    ['IMP-1', 'Repeated', '', 1, null, null], ['IMP-3', '', '', 5, null, null], ['IMP-4', 'Bad', '', 'abc', null, null]];
  assert.equal((await sales.post('/products/import/preview', { grid })).status, 403);
  const count = async () => (await ctx.db.one('SELECT COUNT(*)::int n FROM products')).n;
  const n0 = await count();
  let p = (await manager.post('/products/import/preview', { grid })).body;
  assert.equal(await count(), n0, 'preview saves nothing');
  assert.deepEqual(p.rows.map((r) => r.action), ['new', 'new', 'error', 'error', 'error']);
  assert.equal(p.rows[0].selling_price, 16000);
  const location_id = (await manager.get('/locations')).body[0].id;
  const good = p.rows.filter((r) => !r.error);
  assert.equal((await manager.post('/products/import', { rows: good, location_id })).status, 400, 'needs confirmation');
  assert.equal((await manager.post('/products/import', { rows: p.rows, location_id, confirm: true })).status, 400);
  assert.equal(await count(), n0, 'a batch with a bad row saves nothing');
  let r = await manager.post('/products/import', { rows: good, location_id, confirm: true });
  assert.deepEqual(r.body, { added: 2, updated: 0, units: 5 });
  const find = async () => (await manager.get('/inventory?q=IMP-1')).body[0];
  let x = await find();
  assert.deepEqual([x.sku, x.mrp, x.price, x.available, x.vendor], ['IMP-1', 20000, 16000, 5, 'ABC']);

  p = (await manager.post('/products/import/preview', { grid: [['SKU', 'Name', 'Vendor', 'Discount', 'Qty'], ['IMP-1', '', '', 10, 5]] })).body;
  assert.equal(p.rows[0].action, 'update'); assert.equal(p.rows[0].qty_ignored, true);
  r = await manager.post('/products/import', { rows: p.rows, location_id, confirm: true });
  assert.deepEqual(r.body, { added: 0, updated: 1, units: 0 });
  x = await find();
  assert.deepEqual([x.name, x.vendor, x.price, x.available], ['Import Lamp', 'ABC', 18000, 5], 'blank cells and stock are untouched');
});

test('price tag: 8 per A4 sheet, price is the largest text, everything stays inside', async () => {
  const t = (await manager.get('/label-templates')).body.find((x) => x.cols === 2 && x.rows === 4);
  assert.ok(t && t.margin_left_mm + 2 * t.width_mm + t.gap_x_mm <= 210 && t.margin_top_mm + 4 * t.height_mm <= 297);
  const base = { business: 'Airawat Handicraft', barcode: 'AHP-000006', qr: 'https://x.test/p/a', piece_code: null, specs: null };
  for (const d of [{ name: 'Lamp Stool', sku: '07LAMP000W/M/201226', mrp: 4000, discount: 25, price: 3000 },
    { name: 'Hand Carved Sheesham Wood Corner Shelf with Four Tiers and Brass Inlay Work', sku: '06WAT24"00/M/MI201226', mrp: 1250000, discount: 12.5, price: 1093750 }, { name: 'Plain', sku: 'A', price: 50 }]) {
    for (const size of (await manager.get('/label-templates')).body.filter((x) => x.width_mm >= 35 && x.height_mm >= 20)) {
      const lay = labels.layoutLabel({ ...base, ...d }, size, { content: 'barcode' });
      const texts = lay.items.filter((i) => i.t === 'text'), price = texts.find((i) => i.key === 'price');
      assert.ok(texts.every((i) => i === price || i.size < price.size), `${size.name}: price is largest`);
      const bar = lay.checks.barcode;
      assert.ok(price.y + price.size * 0.3528 * 0.85 <= bar.y + 0.01, `${size.name}: price clears the barcode`);
      for (const i of lay.items) assert.ok(i.x >= 0 && i.y >= 0 && i.x + i.w <= size.width_mm + 0.01 && i.y <= size.height_mm, `${size.name}: ${i.key || i.t} inside`);
      if (size.layout === 'a4') assert.deepEqual(lay.checks.warnings, [], `${size.name}: barcode is wide enough to scan`);
      if (size.cols === 5 && size.rows === 13 && d.name === 'Lamp Stool') assert.ok(price.size >= 14, `price is ${price.size} pt on the 65-per-sheet tag`);
    }
  }
});
