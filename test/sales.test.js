'use strict';
/** Invoices, inventory overview, dashboard and the 20-per-sheet QR stickers. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers');
const inv = require('../src/inventory');
const labels = require('../src/labels');
const { computeTotals } = require('../src/sales');

let ctx, sales, store, manager;
test.before(async () => {
  ctx = await setup();
  [sales, store, manager] = await Promise.all(['sales', 'store', 'manager'].map((u) => ctx.login(u)));
});
test.after(() => ctx.close());

const P = () => ctx.ids.products;
const avail = (id) => inv.productAvailability(ctx.db, id);

test('GST totals: inclusive and exclusive prices, CGST+SGST in state, IGST out of state', () => {
  const items = [{ qty: 2, unit_price: 1180, gst_rate: 18, hsn: '9403' }];
  const inc = computeTotals({ kind: 'gst', tax_inclusive: 1, customer_state: 'Maharashtra' }, items, 'Maharashtra');
  assert.equal(inc.taxable, 2000); assert.equal(inc.tax, 360); assert.equal(inc.cgst, 180); assert.equal(inc.sgst, 180); assert.equal(inc.igst, 0); assert.equal(inc.grand_total, 2360);
  const exc = computeTotals({ kind: 'gst', tax_inclusive: 0, customer_state: 'Gujarat' }, items, 'Maharashtra');
  assert.equal(exc.taxable, 2360); assert.equal(exc.igst, 424.8); assert.equal(exc.cgst, 0); assert.equal(exc.grand_total, 2785); assert.equal(exc.round_off, 0.2);
  const simple = computeTotals({ kind: 'simple', tax_inclusive: 1 }, items, 'Maharashtra');
  assert.equal(simple.tax, 0); assert.equal(simple.grand_total, 2360);
});

test('issuing an invoice takes stock out, cancelling puts it back; numbers only on issue', async () => {
  const id = P().ganesha;
  const before = (await avail(id)).totals.available;
  let r = await sales.post('/invoices', { kind: 'gst', customer_name: 'Mehta', customer_state: 'Maharashtra', items: [{ product_id: id, qty: 3, gst_rate: 12, hsn: '7419' }, { description: 'Packing', qty: 1, unit_price: 200, gst_rate: 18 }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const invId = r.body.id;
  r = await sales.get('/invoices/' + invId);
  assert.equal(r.body.status, 'draft'); assert.equal(r.body.number, null);
  assert.equal((await avail(id)).totals.available, before, 'a draft does not move stock');

  r = await sales.post(`/invoices/${invId}/issue`, {});
  assert.equal(r.status, 400, 'needs confirmation');
  r = await sales.post(`/invoices/${invId}/issue`, { confirm: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.number, /^INV\d{4}-0001$/);
  assert.equal((await avail(id)).totals.available, before - 3);
  const led = await ctx.db.query("SELECT qty, reference FROM stock_ledger WHERE movement = 'dispatch' AND reference = $1", [r.body.number]);
  assert.equal(led.reduce((s, x) => s - x.qty, 0), 3);

  r = await sales.put('/invoices/' + invId, { customer_name: 'Changed' });
  assert.equal(r.status, 409, 'issued invoices are locked');

  r = await sales.post(`/invoices/${invId}/cancel`, { confirm: true });
  assert.equal(r.status, 200);
  assert.equal((await avail(id)).totals.available, before, 'stock back after cancelling');

  r = await sales.post('/invoices', { kind: 'simple', items: [{ product_id: id, qty: 1 }] });
  r = await sales.post(`/invoices/${r.body.id}/issue`, { confirm: true });
  assert.match(r.body.number, /^BILL\d{4}-0001$/, 'simple bills have their own series');
  assert.equal(r.body.totals.tax, 0);
});

test('invoices refuse to oversell and pick pieces automatically for piece products', async () => {
  const id = P().ganesha;
  const have = (await avail(id)).totals.available;
  let r = await sales.post('/invoices', { items: [{ product_id: id, qty: have + 1 }] });
  r = await sales.post(`/invoices/${r.body.id}/issue`, { confirm: true });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /Not enough stock/);
  assert.equal((await avail(id)).totals.available, have, 'nothing moved');

  const hutch = P().hutch;
  const free = (await avail(hutch)).totals.available;
  assert.ok(free >= 1);
  r = await sales.post('/invoices', { items: [{ product_id: hutch, qty: 1 }] });
  r = await sales.post(`/invoices/${r.body.id}/issue`, { confirm: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.items[0].piece_code, 'the sold piece is named on the invoice');
  assert.equal((await avail(hutch)).totals.available, free - 1);
});

test('a quotation becomes an invoice with the same lines', async () => {
  let r = await sales.post('/quotations', { customer_name: 'Rao', items: [{ product_id: P().ganesha, qty: 2, unit_price: 5000 }] });
  const qid = r.body.id;
  r = await sales.post(`/quotations/${qid}/invoice`, { kind: 'gst' });
  assert.equal(r.status, 200);
  const v = await sales.get('/invoices/' + r.body.id);
  assert.equal(v.body.customer_name, 'Rao'); assert.equal(v.body.items[0].qty, 2); assert.equal(v.body.items[0].unit_price, 5000);
  r = await sales.post(`/invoices/${v.body.id}/issue`, { confirm: true });
  assert.equal(r.status, 200);
  assert.equal((await sales.get('/quotations/' + qid)).body.status, 'dispatched');
});

test('inventory and dashboard show in, out and sold; storekeepers cannot bill', async () => {
  const r = await manager.get('/inventory');
  const skus = r.body.map((x) => x.sku.toUpperCase());
  assert.ok(skus.length > 1);
  assert.deepEqual(skus, [...skus].sort(), 'products are listed in SKU order');
  assert.equal(r.status, 200);
  const g = r.body.find((x) => x.id === P().ganesha);
  assert.equal(g.sold, 3, "6 out, 3 returned by the cancelled invoice"); assert.ok(g.available >= 0);
  const d = await manager.get('/dashboard?days=30');
  assert.equal(d.status, 200);
  assert.ok(d.body.stock_out >= 6 && d.body.sales.invoices >= 3 && d.body.products > 5);
  assert.equal((await store.get('/invoices')).status, 403);
  assert.equal((await store.get('/dashboard')).status, 200);
});

test('A4 sheet of 20 QR stickers: 4 × 5, big scannable QR, fits the page', async () => {
  const tpls = (await manager.get('/label-templates')).body;
  const t = tpls.find((x) => x.cols === 4 && x.rows === 5);
  assert.ok(t, '4 × 5 template exists');
  assert.ok(t.margin_left_mm + 4 * t.width_mm + 3 * t.gap_x_mm <= 210 && t.margin_top_mm + 5 * t.height_mm + 4 * t.gap_y_mm <= 297);
  const items = [{ type: 'product', id: P().ganesha, copies: 21 }];
  const pv = await manager.post('/labels/preview', { template_id: t.id, content: 'qr', show_price: true, items });
  assert.equal(pv.status, 200);
  assert.equal(pv.body.count, 21); assert.equal(pv.body.pages, 2);
  assert.ok(pv.body.labels[0].checks.qr.size_mm >= 25, 'QR is large');
  assert.deepEqual(pv.body.labels[0].checks.warnings, []);
  const pdf = await manager.post('/labels/pdf', { template_id: t.id, content: 'qr', show_price: true, outline: true, items });
  assert.equal(pdf.status, 200);
  assert.equal(pdf.body.subarray(0, 5).toString(), '%PDF-');
  const lay = labels.layoutLabel({ business: 'Airawat', name: 'Brass Ganesha Idol — Medium', sku: 'AH-1', qr: 'https://x.test/p/abcdefghij', price: 4500 }, t, { content: 'qr' });
  for (const it of lay.items) assert.ok(it.x >= 0 && it.y >= 0 && it.x + (it.w || 0) <= t.width_mm + 0.01 && it.y <= t.height_mm, 'inside the sticker');
});
