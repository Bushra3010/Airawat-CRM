'use strict';
/**
 * Invoices (GST tax invoice or simple bill), the inventory overview and the
 * dashboard numbers. Issuing an invoice takes the stock out in the same
 * transaction (ledger reference = invoice number); cancelling an issued
 * invoice puts it back.
 */
const inv = require('./inventory');
const { nextCode } = require('./codes');
const { photoMaps } = require('./catalog');

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/** Indian financial year label, e.g. 2627 for April 2026 – March 2027. */
function fyLabel(d = new Date()) {
  const y = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1;
  return `${String(y % 100).padStart(2, '0')}${String((y + 1) % 100).padStart(2, '0')}`;
}

/**
 * Line and invoice totals. GST: prices either include GST (tax is taken out of
 * the price) or exclude it (tax is added). Same state → CGST + SGST, other
 * state → IGST. Simple bills carry no tax.
 */
function computeTotals(invc, items, businessState) {
  const gst = invc.kind === 'gst';
  const inter = gst && !!invc.customer_state && !!businessState
    && invc.customer_state.trim().toLowerCase() !== String(businessState).trim().toLowerCase();
  const lines = items.map((it) => {
    const gross = it.qty * it.unit_price;
    const rate = gst ? Number(it.gst_rate) || 0 : 0;
    const taxable = r2(rate && invc.tax_inclusive ? gross / (1 + rate / 100) : gross);
    const tax = r2(rate ? (invc.tax_inclusive ? gross - taxable : taxable * rate / 100) : 0);
    return { ...it, gst_rate: rate, taxable, tax, amount: r2(taxable + tax) };
  });
  const sum = (k) => r2(lines.reduce((s, l) => s + l[k], 0));
  const taxable = sum('taxable'), tax = sum('tax');
  const total = r2(taxable + tax);
  const grand = Math.round(total);
  const byRate = new Map();
  for (const l of lines) {
    if (!gst) break;
    const k = `${l.hsn || ''}|${l.gst_rate}`;
    const g = byRate.get(k) || { hsn: l.hsn || '', rate: l.gst_rate, taxable: 0, tax: 0 };
    g.taxable = r2(g.taxable + l.taxable); g.tax = r2(g.tax + l.tax);
    byRate.set(k, g);
  }
  return {
    lines, interstate: inter, taxable, tax,
    cgst: inter ? 0 : r2(tax / 2), sgst: inter ? 0 : r2(tax - r2(tax / 2)), igst: inter ? tax : 0,
    total, round_off: r2(grand - total), grand_total: grand, qty: lines.reduce((s, l) => s + l.qty, 0),
    tax_summary: [...byRate.values()].map((g) => ({ ...g, cgst: inter ? 0 : r2(g.tax / 2), sgst: inter ? 0 : r2(g.tax - r2(g.tax / 2)), igst: inter ? g.tax : 0 })),
  };
}

async function settingsMap(db) {
  return Object.fromEntries((await db.query('SELECT key, value FROM settings')).map((r) => [r.key, r.value]));
}

async function invoiceView(db, id) {
  const invc = await db.one('SELECT i.*, u.name AS by_name, q.number AS quotation_number FROM invoices i LEFT JOIN users u ON u.id = i.created_by LEFT JOIN quotations q ON q.id = i.quotation_id WHERE i.id = $1', [id]);
  if (!invc) throw fail('Invoice not found', 404);
  const [items, s] = await Promise.all([
    db.query(`SELECT ii.*, p.sku, p.tracking, pc.piece_code, l.name AS location FROM invoice_items ii LEFT JOIN products p ON p.id = ii.product_id
      LEFT JOIN pieces pc ON pc.id = ii.piece_id LEFT JOIN locations l ON l.id = ii.location_id WHERE ii.invoice_id = $1 ORDER BY ii.id`, [id]),
    settingsMap(db),
  ]);
  const business = { name: s.business_name || '', address: s.business_address || '', phone: s.business_phone || s.showroom_contact || '', gstin: s.business_gstin || '',
    state: s.business_state || '', terms: s.invoice_terms || '', bank: s.bank_details || '' };
  return { ...invc, items, business, totals: computeTotals(invc, items, business.state) };
}

/** Clean invoice lines from the client. Product lines copy name / HSN / GST from the product unless given. */
async function cleanLines(t, kind, list, defaultRate) {
  if (!Array.isArray(list)) throw fail('Add at least one item');
  const out = [];
  for (const it of list) {
    const qty = Number(it.qty ?? 1);
    if (!Number.isInteger(qty) || qty <= 0) throw fail('Quantity must be a whole number above zero');
    const price = Number(it.unit_price);
    let p = null, pc = null;
    if (it.product_id) {
      p = await t.one('SELECT id, name, variant_label, selling_price, hsn, gst_rate, tracking FROM products WHERE id = $1', [Number(it.product_id)]);
      if (!p) throw fail('Product not found', 404);
      if (it.piece_id) {
        pc = await t.one('SELECT id, selling_price FROM pieces WHERE id = $1 AND product_id = $2', [Number(it.piece_id), p.id]);
        if (!pc) throw fail('Piece does not belong to this product');
      }
    }
    const description = String(it.description || (p ? (p.variant_label ? `${p.name} — ${p.variant_label}` : p.name) : '')).trim().slice(0, 200);
    if (!description) throw fail('Each line needs a description');
    out.push({
      product_id: p ? p.id : null, piece_id: pc ? pc.id : null, description,
      hsn: String(it.hsn ?? (p && p.hsn) ?? '').trim().slice(0, 12) || null,
      qty: pc ? 1 : qty,
      unit_price: Number.isFinite(price) && price >= 0 ? price : (pc ? pc.selling_price ?? p.selling_price : p ? p.selling_price : 0) || 0,
      gst_rate: kind === 'gst' ? Math.max(0, Math.min(40, Number(it.gst_rate ?? (p && p.gst_rate) ?? defaultRate) || 0)) : 0,
    });
  }
  if (!out.length) throw fail('Add at least one item');
  return out;
}

const HEADER = ['kind', 'customer_name', 'customer_phone', 'customer_address', 'customer_gstin', 'customer_state', 'tax_inclusive', 'payment_mode', 'notes'];
function cleanHeader(b) {
  const h = {};
  for (const k of HEADER) if (k in b) h[k] = typeof b[k] === 'string' ? b[k].trim().slice(0, 500) || null : b[k];
  if ('kind' in h && !['gst', 'simple'].includes(h.kind)) throw fail('Invoice type must be gst or simple');
  if ('tax_inclusive' in h) h.tax_inclusive = h.tax_inclusive ? 1 : 0;
  if (h.customer_gstin && !/^[0-9]{2}[A-Z0-9]{10}[0-9A-Z]{3}$/i.test(h.customer_gstin)) throw fail('Customer GSTIN should be 15 characters, e.g. 27ABCDE1234F1Z5');
  if (h.customer_gstin) h.customer_gstin = h.customer_gstin.toUpperCase();
  return h;
}

async function insertLines(t, invoiceId, lines) {
  for (const l of lines) {
    await t.query('INSERT INTO invoice_items (invoice_id, product_id, piece_id, location_id, description, hsn, qty, unit_price, gst_rate) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [invoiceId, l.product_id, l.piece_id, l.location_id || null, l.description, l.hsn, l.qty, l.unit_price, l.gst_rate]);
  }
}

async function createInvoice(db, body, userId) {
  const s = await settingsMap(db);
  const h = cleanHeader({ kind: 'gst', tax_inclusive: s.prices_include_gst !== '0', ...body });
  return db.tx(async (t) => {
    const lines = await cleanLines(t, h.kind || 'gst', body.items, Number(s.default_gst_rate || 0));
    const qid = body.quotation_id ? Number(body.quotation_id) : null;
    const r = await t.one(`INSERT INTO invoices (kind, customer_name, customer_phone, customer_address, customer_gstin, customer_state, tax_inclusive, payment_mode, notes, quotation_id, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
    [h.kind || 'gst', h.customer_name || null, h.customer_phone || null, h.customer_address || null, h.customer_gstin || null, h.customer_state || null,
      h.tax_inclusive ?? 1, h.payment_mode || null, h.notes || null, qid, userId]);
    await insertLines(t, r.id, lines);
    return r.id;
  });
}

async function updateInvoice(db, id, body) {
  const s = await settingsMap(db);
  return db.tx(async (t) => {
    const cur = await t.one('SELECT * FROM invoices WHERE id = $1 FOR UPDATE', [id]);
    if (!cur) throw fail('Invoice not found', 404);
    if (cur.status !== 'draft') throw fail('Only a draft invoice can be changed', 409);
    const h = cleanHeader(body);
    const keys = Object.keys(h);
    if (keys.length) await t.query(`UPDATE invoices SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')} WHERE id = $${keys.length + 1}`, [...keys.map((k) => h[k]), id]);
    if (body.items) {
      const lines = await cleanLines(t, h.kind || cur.kind, body.items, Number(s.default_gst_rate || 0));
      await t.query('DELETE FROM invoice_items WHERE invoice_id = $1', [id]);
      await insertLines(t, id, lines);
    } else if (h.kind === 'simple') {
      await t.query('UPDATE invoice_items SET gst_rate = 0 WHERE invoice_id = $1', [id]);
    }
  });
}

/** Locations with unreserved, saleable stock of a SKU product, most first. */
async function skuSources(t, productId) {
  return t.query(`SELECT l.id, GREATEST(0, COALESCE(b.q, 0) - COALESCE(r.q, 0))::int AS free FROM locations l
    LEFT JOIN (SELECT location_id, SUM(qty) q FROM stock_balances WHERE product_id = $1 AND condition IN ('sellable','display_sale') GROUP BY 1) b ON b.location_id = l.id
    LEFT JOIN (SELECT location_id, SUM(qty) q FROM reservations WHERE product_id = $1 AND piece_id IS NULL AND status = 'active' GROUP BY 1) r ON r.location_id = l.id
    WHERE COALESCE(b.q, 0) - COALESCE(r.q, 0) > 0 ORDER BY 2 DESC, l.id`, [productId]);
}

/**
 * Issue: give the next number and take every product line out of stock.
 * Piece products without a chosen piece get available pieces picked automatically.
 * All or nothing: any shortage rolls the whole invoice back.
 */
function issueInvoice(db, id, userId) {
  return db.tx(async (t) => {
    t.inTx = true; t.noSavepoints = true;
    const invc = await t.one('SELECT * FROM invoices WHERE id = $1 FOR UPDATE', [id]);
    if (!invc) throw fail('Invoice not found', 404);
    if (invc.status !== 'draft') throw fail('This invoice is already ' + invc.status, 409);
    const items = await t.query('SELECT * FROM invoice_items WHERE invoice_id = $1 ORDER BY id', [id]);
    if (!items.length) throw fail('Add at least one item');
    const number = (await nextCode(t, `${invc.kind === 'gst' ? 'INV' : 'BILL'}${fyLabel()}`)).replace(/-0+(\d{4,})$/, '-$1');
    const qRes = invc.quotation_id ? await t.query("SELECT * FROM reservations WHERE quotation_id = $1 AND status = 'active' ORDER BY id", [invc.quotation_id]) : [];
    const problems = [];
    for (const it of items) {
      if (!it.product_id) continue;
      const p = await t.one('SELECT id, name, tracking FROM products WHERE id = $1 FOR UPDATE', [it.product_id]);
      if (p.tracking === 'piece') {
        let pieceIds = [];
        if (it.piece_id) pieceIds = [it.piece_id];
        else {
          const free = await t.query(`SELECT pc.id FROM pieces pc WHERE pc.product_id = $1 AND (pc.status = 'available' OR (pc.status = 'display' AND pc.display_for_sale = 1))
            AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.piece_id = pc.id AND r.status = 'active') ORDER BY pc.piece_code LIMIT $2`, [p.id, it.qty]);
          if (free.length < it.qty) { problems.push(`${it.description}: only ${free.length} piece(s) available`); continue; }
          pieceIds = free.map((x) => x.id);
        }
        const out = [];
        for (const pid of pieceIds) {
          const res = await t.one("SELECT * FROM reservations WHERE piece_id = $1 AND status = 'active'", [pid]);
          if (res && res.quotation_id !== invc.quotation_id) { problems.push(`${it.description}: piece is reserved for ${res.customer_name || 'another customer'}`); continue; }
          const pc = await t.one('SELECT location_id FROM pieces WHERE id = $1', [pid]);
          try { await inv.dispatch(t, { pieceId: pid, reference: number, userId }); } catch (e) { if (!e.status) throw e; problems.push(`${it.description}: ${e.message}`); continue; }
          out.push({ piece_id: pid, location_id: pc.location_id });
        }
        if (out.length === pieceIds.length && (!it.piece_id || it.qty !== 1)) {
          // one line per piece, so each piece's code shows on the invoice and can be returned on its own
          await t.query('DELETE FROM invoice_items WHERE id = $1', [it.id]);
          await insertLines(t, id, out.map((o) => ({ ...it, ...o, qty: 1 })));
        } else if (out.length) await t.query('UPDATE invoice_items SET location_id = $1 WHERE id = $2', [out[0].location_id, it.id]);
        continue;
      }
      // SKU: first this quotation's own reservations, then the locations with most free stock
      let need = it.qty;
      const taken = [];
      for (const r of qRes.filter((x) => x.product_id === p.id && !x.piece_id && x.status === 'active')) {
        if (!need) break;
        if (r.qty > need) continue;
        await inv.dispatch(t, { reservationId: r.id, reference: number, userId });
        r.status = 'fulfilled';
        taken.push({ location_id: r.location_id, qty: r.qty });
        need -= r.qty;
      }
      for (const src of need ? await skuSources(t, p.id) : []) {
        if (!need) break;
        const n = Math.min(need, src.free);
        await inv.dispatch(t, { productId: p.id, locationId: src.id, qty: n, reference: number, userId });
        taken.push({ location_id: src.id, qty: n });
        need -= n;
      }
      if (need) { problems.push(`${it.description}: ${it.qty - need} in stock, ${it.qty} needed`); continue; }
      if (taken.length === 1) await t.query('UPDATE invoice_items SET location_id = $1 WHERE id = $2', [taken[0].location_id, it.id]);
      else {
        await t.query('DELETE FROM invoice_items WHERE id = $1', [it.id]);
        const merged = new Map();
        for (const x of taken) merged.set(x.location_id, (merged.get(x.location_id) || 0) + x.qty);
        await insertLines(t, id, [...merged].map(([loc, q]) => ({ ...it, location_id: loc, qty: q })));
      }
    }
    if (problems.length) throw Object.assign(fail(`Not enough stock — ${problems.join('; ')}`, 409), { problems });
    if (invc.quotation_id) {
      for (const r of await t.query("SELECT id FROM reservations WHERE quotation_id = $1 AND status = 'active'", [invc.quotation_id])) await inv.releaseReservation(t, r.id, userId, `Invoiced in ${number}`);
      await t.query("UPDATE quotations SET kind = 'order', status = 'dispatched' WHERE id = $1", [invc.quotation_id]);
    }
    await t.query("UPDATE invoices SET status = 'issued', number = $1, issued_at = now() WHERE id = $2", [number, id]);
    return { id, number };
  });
}

/** Cancel: a draft is deleted; an issued invoice is kept (number stays used) and its stock comes back. */
function cancelInvoice(db, id, userId) {
  return db.tx(async (t) => {
    t.inTx = true; t.noSavepoints = true;
    const invc = await t.one('SELECT * FROM invoices WHERE id = $1 FOR UPDATE', [id]);
    if (!invc) throw fail('Invoice not found', 404);
    if (invc.status === 'cancelled') throw fail('Already cancelled', 409);
    if (invc.status === 'draft') { await t.query('DELETE FROM invoices WHERE id = $1', [id]); return { deleted: true }; }
    for (const it of await t.query('SELECT * FROM invoice_items WHERE invoice_id = $1 AND product_id IS NOT NULL ORDER BY id', [id])) {
      if (it.piece_id) {
        const pc = await t.one('SELECT status, location_id FROM pieces WHERE id = $1', [it.piece_id]);
        if (pc.status === 'sold') await inv.returnInspected(t, { pieceId: it.piece_id, locationId: it.location_id || pc.location_id, result: 'sellable', reference: invc.number, note: 'Invoice cancelled', userId });
      } else if (it.location_id) {
        await inv.returnInspected(t, { productId: it.product_id, locationId: it.location_id, qty: it.qty, result: 'sellable', reference: invc.number, note: 'Invoice cancelled', userId });
      }
    }
    await t.query("UPDATE invoices SET status = 'cancelled', cancelled_at = now() WHERE id = $1", [id]);
    return { cancelled: true };
  });
}

/** Draft invoice from a quotation / order: same customer, lines and prices. */
async function invoiceFromQuotation(db, qid, kind, userId) {
  const q = await db.one('SELECT * FROM quotations WHERE id = $1', [qid]);
  if (!q) throw fail('Quotation not found', 404);
  if (q.status === 'cancelled' || q.status === 'dispatched') throw fail(`This quotation is ${q.status}`, 409);
  const existing = await db.one("SELECT id FROM invoices WHERE quotation_id = $1 AND status != 'cancelled'", [qid]);
  if (existing) return existing.id;
  const items = await db.query('SELECT product_id, piece_id, qty, unit_price FROM quotation_items WHERE quotation_id = $1 ORDER BY id', [qid]);
  if (!items.length) throw fail('Quotation has no items');
  return createInvoice(db, { kind, customer_name: q.customer_name, customer_phone: q.customer_phone, customer_address: q.customer_address,
    customer_gstin: q.customer_gstin, customer_state: q.customer_state, quotation_id: qid, items }, userId);
}

const LINE_VALUE = "ii.qty * ii.unit_price * (CASE WHEN i.kind = 'gst' AND i.tax_inclusive = 0 THEN 1 + ii.gst_rate / 100 ELSE 1 END)";

async function listInvoices(db, { status, q } = {}) {
  const like = q ? `%${String(q).trim()}%` : null;
  return db.query(`SELECT i.id, i.number, i.kind, i.status, i.customer_name, i.customer_phone, i.created_at, i.issued_at,
      (SELECT ROUND(SUM(${LINE_VALUE})::numeric) FROM invoice_items ii WHERE ii.invoice_id = i.id)::float AS total,
      (SELECT SUM(qty) FROM invoice_items ii WHERE ii.invoice_id = i.id)::int AS qty
    FROM invoices i WHERE ($1::text IS NULL OR i.status = $1) AND ($2::text IS NULL OR i.number ILIKE $2 OR i.customer_name ILIKE $2 OR i.customer_phone ILIKE $2)
    ORDER BY i.id DESC LIMIT 200`, [status || null, like]);
}

/** One row per product: what is in stock, available, reserved, received and sold overall. Sorted by SKU, or by vendor then SKU.
 * Vendor is internal: it is only returned (and only sorts) when includeCost is set. */
async function inventory(db, { q, status, sort } = {}, { includeCost = false } = {}) {
  const like = q ? `%${String(q).trim()}%` : null;
  const rows = await db.query(`SELECT id, name, variant_label, sku, category, vendor, tracking, mrp, selling_price, low_stock_at, made_to_order, hsn, gst_rate FROM products
    WHERE active = 1 AND ($1::text IS NULL OR name ILIKE $1 OR sku ILIKE $1 OR internal_code ILIKE $1 OR COALESCE(category,'') ILIKE $1 OR COALESCE(variant_label,'') ILIKE $1
      OR EXISTS (SELECT 1 FROM pieces pc WHERE pc.product_id = products.id AND pc.piece_code ILIKE $1))
    ORDER BY ${sort === 'vendor' && includeCost ? "UPPER(NULLIF(TRIM(vendor), '')) NULLS LAST, " : ''}UPPER(sku) COLLATE "C", id LIMIT 1000`, [like]);
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const [avail, moves, photos, s] = await Promise.all([
    inv.availabilityMany(db, ids),
    db.query(`SELECT product_id, COALESCE(SUM(qty) FILTER (WHERE movement = 'receive'), 0)::int AS received,
      COALESCE(-SUM(qty) FILTER (WHERE movement = 'dispatch'), 0)::int AS out, COALESCE(SUM(qty) FILTER (WHERE movement = 'return'), 0)::int AS returned
      FROM stock_ledger WHERE product_id = ANY($1) GROUP BY 1`, [ids]),
    photoMaps(db, ids),
    settingsMap(db),
  ]);
  const mv = new Map(moves.map((m) => [m.product_id, m]));
  const lowDefault = Number(s.low_stock_level ?? 2);
  let out = rows.map((p) => {
    const a = avail.get(p.id), m = mv.get(p.id) || { received: 0, out: 0, returned: 0 };
    const lowAt = p.low_stock_at ?? lowDefault;
    const low = a.totals.available > 0 && a.totals.available <= lowAt;
    return {
      id: p.id, name: p.name, variant_label: p.variant_label, sku: p.sku, category: p.category, tracking: p.tracking, mrp: p.mrp, price: p.selling_price, ...(includeCost ? { vendor: p.vendor } : {}),
      hsn: p.hsn, gst_rate: p.gst_rate, photo: photos.product.get(p.id) || null,
      in_stock: a.totals.physical, available: a.totals.available, reserved: a.totals.reserved, damaged: a.totals.damaged, display: a.totals.display,
      received: m.received, sold: Math.max(0, m.out - m.returned), status: a.status, low,
      stock_value: (p.selling_price || 0) * a.totals.physical,
    };
  });
  if (status === 'low') out = out.filter((r) => r.low);
  else if (status === 'out') out = out.filter((r) => r.available === 0);
  else if (status === 'in') out = out.filter((r) => r.available > 0);
  return out;
}

/** Home screen numbers for the last `days` days. */
async function dashboard(db, { days = 30 } = {}) {
  const d = Math.min(3650, Math.max(1, Number(days) || 30));
  const since = new Date(Date.now() - d * 864e5);
  const [items, moves, sales, quotes, top, recent, idle] = await Promise.all([
    inventory(db, {}),
    db.one(`SELECT COALESCE(SUM(qty) FILTER (WHERE movement = 'receive'), 0)::int AS stock_in,
      COALESCE(-SUM(qty) FILTER (WHERE movement = 'dispatch'), 0)::int AS stock_out,
      COALESCE(SUM(qty) FILTER (WHERE movement = 'return'), 0)::int AS returned FROM stock_ledger WHERE ts >= $1`, [since]),
    db.one(`SELECT COUNT(DISTINCT i.id)::int AS invoices, COALESCE(SUM(ii.qty), 0)::int AS units, COALESCE(ROUND(SUM(${LINE_VALUE})::numeric), 0)::float AS value
      FROM invoices i JOIN invoice_items ii ON ii.invoice_id = i.id WHERE i.status = 'issued' AND i.issued_at >= $1`, [since]),
    db.one(`SELECT COUNT(*)::int AS open, COALESCE(SUM((SELECT SUM(qty * unit_price) FROM quotation_items qi WHERE qi.quotation_id = q.id)), 0)::float AS value
      FROM quotations q WHERE q.status IN ('draft','sent','confirmed')`),
    db.query(`SELECT ii.product_id AS id, MAX(ii.description) AS name, SUM(ii.qty)::int AS qty, ROUND(SUM(${LINE_VALUE})::numeric)::float AS value
      FROM invoices i JOIN invoice_items ii ON ii.invoice_id = i.id WHERE i.status = 'issued' AND i.issued_at >= $1 AND ii.product_id IS NOT NULL
      GROUP BY ii.product_id ORDER BY 3 DESC, 4 DESC LIMIT 5`, [since]),
    db.query(`SELECT sl.id, sl.ts, sl.movement, sl.qty, sl.reference, p.name AS product, p.id AS product_id, pc.piece_code, u.name AS by_name
      FROM stock_ledger sl JOIN products p ON p.id = sl.product_id LEFT JOIN pieces pc ON pc.id = sl.piece_id LEFT JOIN users u ON u.id = sl.user_id
      WHERE sl.movement IN ('receive','dispatch','return','count_adjust') ORDER BY sl.id DESC LIMIT 8`),
    db.query("SELECT DISTINCT product_id FROM stock_ledger WHERE movement = 'dispatch' AND ts >= $1", [since]),
  ]);
  const soldRecently = new Set(idle.map((r) => r.product_id));
  const unsold = items.filter((r) => r.available > 0 && !soldRecently.has(r.id)).sort((a, b) => b.available - a.available);
  return {
    days: d,
    products: items.length,
    units_in_stock: items.reduce((s, r) => s + r.in_stock, 0),
    units_available: items.reduce((s, r) => s + r.available, 0),
    stock_value: items.reduce((s, r) => s + r.stock_value, 0),
    low: items.filter((r) => r.low).slice(0, 20),
    out_of_stock: items.filter((r) => r.available === 0 && !r.reserved),
    ...moves,
    sales,
    quotations: quotes,
    top_sellers: top,
    unsold_count: unsold.length,
    unsold: unsold.slice(0, 10),
    recent,
  };
}

module.exports = { computeTotals, invoiceView, createInvoice, updateInvoice, issueInvoice, cancelInvoice, invoiceFromQuotation, listInvoices, inventory, dashboard, fyLabel };
