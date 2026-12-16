/* Airawat — simple screens: Home, Products, Stock in/out, Sales (invoices & quotations), QR stickers.
   Uses the helpers defined in app.js ($, esc, money, api, sheet, route, …). */
'use strict';

// ---------------- small helpers ----------------
const num = (n) => new Intl.NumberFormat('en-IN').format(Number(n) || 0);
const money2 = (n) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(n) || 0);
const fmtDate = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '');
const fmtWhen = (d) => (d ? new Date(d).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const pname = (r) => `${r.name}${r.variant_label ? ' — ' + r.variant_label : ''}`;
const debounce = (fn, ms = 250) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
let SETTINGS = null;
const settings = async () => (SETTINGS ||= await api('/settings'));

const STATES = ['Andaman and Nicobar Islands', 'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chandigarh', 'Chhattisgarh', 'Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Goa',
  'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jammu and Kashmir', 'Jharkhand', 'Karnataka', 'Kerala', 'Ladakh', 'Lakshadweep', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya',
  'Mizoram', 'Nagaland', 'Odisha', 'Puducherry', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana', 'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal'];
const stateList = () => `<datalist id="states">${STATES.map((s) => `<option value="${s}">`).join('')}</datalist>`;

/** Rupees in words, Indian system (lakh, crore). */
function inWords(amount) {
  const a = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const b = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  const two = (n) => (n < 20 ? a[n] : `${b[Math.floor(n / 10)]}${n % 10 ? ' ' + a[n % 10] : ''}`);
  const three = (n) => (n >= 100 ? `${a[Math.floor(n / 100)]} Hundred${n % 100 ? ' ' + two(n % 100) : ''}` : two(n));
  let n = Math.round(Math.abs(Number(amount) || 0));
  if (!n) return 'Rupees Zero Only';
  const parts = [];
  const crore = Math.floor(n / 1e7); n %= 1e7;
  const lakh = Math.floor(n / 1e5); n %= 1e5;
  const thousand = Math.floor(n / 1e3); n %= 1e3;
  if (crore) parts.push(`${three(crore)} Crore`);
  if (lakh) parts.push(`${two(lakh)} Lakh`);
  if (thousand) parts.push(`${two(thousand)} Thousand`);
  if (n) parts.push(three(n));
  return `Rupees ${parts.join(' ')} Only`;
}

/** Same maths as the server (src/sales.js computeTotals), for live totals while editing. */
function totalsOf(doc, items, businessState) {
  const gst = doc.kind === 'gst';
  const inter = gst && !!doc.customer_state && !!businessState && doc.customer_state.trim().toLowerCase() !== String(businessState).trim().toLowerCase();
  const lines = items.map((it) => {
    const gross = (Number(it.qty) || 0) * (Number(it.unit_price) || 0);
    const rate = gst ? Number(it.gst_rate) || 0 : 0;
    const taxable = r2(rate && doc.tax_inclusive ? gross / (1 + rate / 100) : gross);
    const tax = r2(rate ? (doc.tax_inclusive ? gross - taxable : taxable * rate / 100) : 0);
    return { taxable, tax, amount: r2(taxable + tax) };
  });
  const taxable = r2(lines.reduce((s, l) => s + l.taxable, 0)), tax = r2(lines.reduce((s, l) => s + l.tax, 0));
  const total = r2(taxable + tax), grand = Math.round(total);
  return { lines, interstate: inter, taxable, tax, cgst: inter ? 0 : r2(tax / 2), sgst: inter ? 0 : r2(tax - r2(tax / 2)), igst: inter ? tax : 0, total, round_off: r2(grand - total), grand_total: grand };
}

// ---------------- product picker ----------------
/** Search sheet; resolves with an /inventory row or null. Accepts typed names, SKUs and scanned codes. */
function pickProduct(title = 'Choose a product') {
  return new Promise((resolve) => {
    const b = sheet.open(`<h2>${esc(title)}</h2>
      <form id="pqf"><input id="pq" placeholder="Type name or SKU, or scan" autocomplete="off" autocapitalize="none" enterkeyhint="search"></form>
      <div id="pr" class="list picklist"><p class="muted small">Loading…</p></div>`);
    let done = false, rows = [];
    sheet.onclose = () => { if (!done) resolve(null); };
    const choose = (row) => { done = true; sheet.close(); resolve(row); };
    const draw = async () => {
      const q = $('#pq', b).value.trim();
      rows = await api('/inventory?q=' + encodeURIComponent(q)).catch(() => []);
      $('#pr', b).innerHTML = rows.slice(0, 40).map((r, i) => `<button type="button" class="item pick" data-i="${i}"><img src="${photo(r.photo)}" alt="">
        <div class="grow"><div class="t">${esc(pname(r))}</div><div class="small muted mono">${esc(r.sku)}${r.category ? ' · ' + esc(r.category) : ''}</div></div>
        <div class="avail ${r.available ? 'ok' : 'none'}"><b>${num(r.available)}</b><span>available</span></div></button>`).join('')
        || `<p class="empty">Nothing found.${can('manage_products') ? ' <a href="#/edit/new">Add a new product</a>' : ''}</p>`;
    };
    $('#pr', b).onclick = (e) => { const x = e.target.closest('[data-i]'); if (x) choose(rows[Number(x.dataset.i)]); };
    $('#pq', b).oninput = debounce(draw);
    $('#pqf', b).onsubmit = async (e) => {
      e.preventDefault();
      const code = $('#pq', b).value.trim();
      if (!code) return;
      const r = await api('/scan?code=' + encodeURIComponent(code)).catch(() => null);
      if (r) {
        const p = await api('/products/' + r.product_id);
        const row = (await api('/inventory?q=' + encodeURIComponent(p.sku))).find((x) => x.id === p.id);
        if (row) return choose({ ...row, scanned_piece_id: r.piece_id || null });
      }
      if (rows.length === 1) choose(rows[0]);
    };
    draw();
  });
}

// ---------------- stock in / out ----------------
const locSelect = (name, filter, sel) => {
  const list = LOCS.filter(filter || (() => true));
  list.sort((a, b) => ['showroom', 'warehouse', 'branch'].indexOf(a.type) - ['showroom', 'warehouse', 'branch'].indexOf(b.type));
  if (list.length === 1) return `<input type="hidden" name="${name}" value="${list[0].id}"><p class="small muted">Location: <b>${esc(list[0].name)}</b></p>`;
  return `<label>Location<select name="${name}">${list.map((l) => `<option value="${l.id}" ${Number(sel) === l.id ? 'selected' : ''}>${esc(l.name)}${l.note ? ' — ' + esc(l.note) : ''}</option>`).join('')}</select></label>`;
};

async function stockIn(row, after) {
  if (!can('receive')) return toast('You do not have permission to add stock', true);
  row = row || await pickProduct('Stock IN — which product?');
  if (!row) return;
  const piece = row.tracking === 'piece';
  const b = sheet.open(`<h2>Stock IN</h2><p class="muted">${esc(pname(row))} · <span class="mono">${esc(row.sku)}</span><br>Now available: <b>${num(row.available)}</b></p>
    <form id="sif"><label>${piece ? 'How many pieces came in?' : 'Quantity received'}<input name="qty" type="number" min="1" value="1" inputmode="numeric" required class="big"></label>
    ${locSelect('location_id')}
    <label>Supplier bill / note (optional)<input name="reference" placeholder="e.g. Bill 245 from Jodhpur"></label>
    ${piece ? '<p class="small muted">Each piece gets its own ID and QR sticker.</p>' : ''}
    <div class="row" style="margin-top:12px"><button type="button" class="btn" data-close>Cancel</button><span class="spacer"></span><button class="btn primary">Add to stock</button></div></form>`);
  $('#sif', b).onsubmit = async (e) => {
    e.preventDefault();
    const f = formData(e.target);
    const qty = Number(f.qty);
    try {
      const r = await api('/stock/receive', { method: 'POST', body: { product_id: row.id, location_id: Number(f.location_id), qty, reference: f.reference || null, confirm: true } });
      sheet.close();
      toast(`Added ${qty} to stock${r.created && r.created.length ? ' — piece IDs ' + r.created.map((c) => c.piece_code).join(', ') : ''}`);
      if (piece && r.created && r.created.length && can('labels')) {
        const ok = await confirmAction('Print QR stickers for the new pieces?', [`${r.created.length} new piece(s): ${r.created.map((c) => esc(c.piece_code)).join(', ')}`], 'Print stickers', '');
        if (ok) { qrState.items = r.created.map((c) => ({ type: 'piece', id: c.id, copies: 1, label: `${pname(row)} · ${c.piece_code}` })); location.hash = '#/qr'; return; }
      }
      if (after) after();
    } catch (err) { fail(err); }
  };
}

async function stockOut(row, after) {
  if (!can('dispatch')) return toast('You do not have permission to take stock out', true);
  row = row || await pickProduct('Stock OUT — which product?');
  if (!row) return;
  const p = await api('/products/' + row.id);
  const piece = row.tracking === 'piece';
  const freePieces = piece ? p.pieces.filter((x) => x.status === 'available_now') : [];
  const withStock = (l) => p.availability.byLocation.some((x) => x.location_id === l.id && x.available > 0);
  if (!(piece ? freePieces.length : p.availability.totals.available)) return toast('Nothing available to take out', true);
  const reasons = ['Sold (no invoice needed)', 'Damaged / broken', 'Gift or sample', 'Returned to supplier', 'Other'];
  const b = sheet.open(`<h2>Stock OUT</h2><p class="muted">${esc(pname(row))} · <span class="mono">${esc(row.sku)}</span><br>Available: <b>${num(p.availability.totals.available)}</b></p>
    <div class="notice info small">Selling to a customer? Use <a href="#/invoice/new?product=${row.id}" data-close>Make invoice</a> — it takes the stock out for you.</div>
    <form id="sof">
    ${piece ? `<label>Which piece(s)?</label><div class="list">${freePieces.map((x) => `<label class="check item"><input type="checkbox" name="pc" value="${x.id}" ${x.id === row.scanned_piece_id ? 'checked' : ''}><span class="grow"><b class="mono">${esc(x.piece_code)}</b> <span class="small muted">${esc(x.location || '')} ${esc(x.condition || '')}</span></span><b>${money(x.selling_price)}</b></label>`).join('')}</div>`
    : `<label>Quantity going out<input name="qty" type="number" min="1" max="${p.availability.totals.available}" value="1" inputmode="numeric" required class="big"></label>${locSelect('location_id', withStock)}`}
    <label>Reason<select name="reason">${reasons.map((r) => `<option>${r}</option>`).join('')}</select></label>
    <label>Note (optional)<input name="note" placeholder="e.g. customer name, bill no."></label>
    <div class="row" style="margin-top:12px"><button type="button" class="btn" data-close>Cancel</button><span class="spacer"></span><button class="btn primary">Take out of stock</button></div></form>`);
  $('#sof', b).onsubmit = async (e) => {
    e.preventDefault();
    const f = formData(e.target);
    const reference = `${f.reason.replace(/ \(.*\)$/, '')}${f.note ? ': ' + f.note : ''}`.slice(0, 120);
    try {
      if (piece) {
        const ids = $$('[name=pc]:checked', b).map((x) => Number(x.value));
        if (!ids.length) return toast('Tick at least one piece', true);
        for (const id of ids) await api('/stock/dispatch', { method: 'POST', body: { piece_id: id, reference, confirm: true } });
        toast(`${ids.length} piece(s) taken out`);
      } else {
        await api('/stock/dispatch', { method: 'POST', body: { product_id: row.id, location_id: Number(f.location_id), qty: Number(f.qty), reference, confirm: true } });
        toast(`${f.qty} taken out of stock`);
      }
      sheet.close();
      if (after) after();
    } catch (err) { fail(err); }
  };
}

// ---------------- Home ----------------
const MOVE_WORD = { receive: ['Stock in', 'in'], dispatch: ['Stock out', 'out'], return: ['Returned', 'in'], count_adjust: ['Count corrected', ''] };
function moveRow(m) {
  const [word, cls] = MOVE_WORD[m.movement] || [m.movement.replace('_', ' '), ''];
  const sold = m.movement === 'dispatch' && /^(INV|BILL)/.test(m.reference || '');
  return `<a class="item move" href="#/product/${m.product_id}"><span class="mv ${sold ? 'sold' : cls}">${m.qty > 0 ? '+' : ''}${m.qty}</span>
    <div class="grow"><div class="t">${esc(m.product)}${m.piece_code ? ' <span class="mono small">' + esc(m.piece_code) + '</span>' : ''}</div>
    <div class="small muted">${sold ? 'Sold' : word}${m.reference ? ' · ' + esc(m.reference) : ''} · ${esc(fmtWhen(m.ts))}${m.by_name ? ' · ' + esc(m.by_name) : ''}</div></div></a>`;
}
const invItem = (r, extra = '') => `<a class="item" href="#/product/${r.id}"><img src="${photo(r.photo)}" alt=""><div class="grow"><div class="t">${esc(pname(r))}</div>
  <div class="small muted mono">${esc(r.sku)}</div></div>${extra}</a>`;

route('home', async (_, params) => {
  const days = Number(params.get('days') || localStorage.getItem('ahs_days') || 30);
  try { localStorage.setItem('ahs_days', days); } catch { /* private mode */ }
  const d = await api('/dashboard?days=' + days);
  const periods = [[1, 'Today'], [7, '7 days'], [30, '30 days'], [365, '1 year']];
  const tile = (n, label, sub = '', cls = '', href = '') => `<${href ? `a href="${href}"` : 'div'} class="tile ${cls}"><b>${n}</b><span>${label}</span>${sub ? `<small>${sub}</small>` : ''}</${href ? 'a' : 'div'}>`;
  const quick = [
    can('receive') && ['in', '＋', 'Stock IN', 'Maal aaya'],
    can('dispatch') && ['out', '－', 'Stock OUT', 'Maal gaya'],
    can('invoice') && ['inv', '₹', 'New invoice', 'Bill banao'],
    can('quote') && ['quote', '✎', 'New quotation', 'Quotation'],
    can('labels') && ['qr', '▦', 'QR stickers', '20 per A4 sheet'],
    can('manage_products') && ['add', '＋', 'Add product', 'Naya product'],
  ].filter(Boolean);
  view.innerHTML = `<div class="row"><h1>Hello, ${esc(ME.name.split(' ')[0])}</h1><span class="spacer"></span>
    <div class="seg" role="tablist">${periods.map(([n, l]) => `<a href="#/home?days=${n}" class="${n === days ? 'on' : ''}">${l}</a>`).join('')}</div></div>
    <div class="quick">${quick.map(([k, ic, t, s]) => `<button class="qa qa-${k}" data-q="${k}"><span class="ic">${ic}</span><b>${t}</b><small>${s}</small></button>`).join('')}</div>
    <h2>Stock right now</h2>
    <div class="tiles">
      ${tile(num(d.products), 'Products', '', '', '#/products')}
      ${tile(num(d.units_available), 'Available to sell', `${num(d.units_in_stock)} in stock in total`, 'ok', '#/products?status=in')}
      ${tile(num(d.low.length), 'Running low', 'need re-order', d.low.length ? 'warn' : '', '#/products?status=low')}
      ${tile(num(d.out_of_stock.length), 'Out of stock', '', d.out_of_stock.length ? 'bad' : '', '#/products?status=out')}
    </div>
    <h2>${days === 1 ? 'Today' : `Last ${periods.find((p) => p[0] === days)?.[1] || days + ' days'}`}</h2>
    <div class="tiles">
      ${tile((d.stock_in ? '+' : '') + num(d.stock_in), 'Stock in', 'units received', 'in', '#/stock?f=in')}
      ${tile((d.stock_out ? '−' : '') + num(d.stock_out), 'Stock out', d.returned ? `${num(d.returned)} returned` : 'units gone out', 'out', '#/stock?f=out')}
      ${can('invoice') ? tile(money(d.sales.value), 'Sales', `${num(d.sales.units)} units · ${num(d.sales.invoices)} invoices`, 'ok', '#/sales') : ''}
      ${tile(num(d.unsold_count), 'Not sold', `in stock, no sale in ${days === 1 ? 'today' : days + ' days'}`, '', '#unsold')}
      ${can('quote') ? tile(num(d.quotations.open), 'Open quotations', money(d.quotations.value), '', '#/sales?t=quotes') : ''}
    </div>
    <div class="cols2">
      <div>${d.low.length ? `<h2>Running low</h2><div class="list">${d.low.slice(0, 6).map((r) => invItem(r, `<span class="badge b-reserved">${num(r.available)} left</span>`)).join('')}</div>` : ''}
        ${d.top_sellers.length ? `<h2>Best sellers</h2><div class="list">${d.top_sellers.map((r) => `<a class="item" href="#/product/${r.id}"><div class="grow"><div class="t">${esc(r.name)}</div></div><div style="text-align:right"><b>${num(r.qty)} sold</b><div class="small muted">${money(r.value)}</div></div></a>`).join('')}</div>` : ''}
        <h2 id="unsold">Not sold ${days === 1 ? 'today' : `in ${days} days`}</h2><div class="list">${d.unsold.map((r) => invItem(r, `<span class="small muted">${num(r.available)} in stock</span>`)).join('') || '<p class="muted small">Everything in stock has sold at least once in this period.</p>'}</div></div>
      <div><h2>Latest stock movements</h2><div class="list">${d.recent.map(moveRow).join('') || '<p class="empty">No stock movements yet. Start with <b>Stock IN</b>.</p>'}</div>
        <p><a href="#/stock">See all movements ›</a></p></div>
    </div>`;
  $('.quick').onclick = (e) => {
    const q = e.target.closest('[data-q]'); if (!q) return;
    const k = q.dataset.q;
    if (k === 'in') stockIn(null, router);
    else if (k === 'out') stockOut(null, router);
    else if (k === 'inv') location.hash = '#/invoice/new';
    else if (k === 'quote') location.hash = '#/quote-new';
    else if (k === 'qr') location.hash = '#/qr';
    else if (k === 'add') location.hash = '#/edit/new';
  };
  const u = view.querySelector('a[href="#unsold"]');
  if (u) u.onclick = (e) => { e.preventDefault(); $('#unsold').scrollIntoView({ behavior: 'smooth' }); };
});

// ---------------- Products (inventory list) ----------------
route('products', async (_, params) => {
  const status = params.get('status') || '';
  const q = params.get('q') || '';
  const filters = [['', 'All'], ['in', 'In stock'], ['low', 'Running low'], ['out', 'Out of stock']];
  view.innerHTML = `<div class="row"><h1>Products</h1><span class="spacer"></span>${can('manage_products') ? '<a class="btn primary" href="#/edit/new">＋ Add product</a>' : ''}</div>
    <form id="ps" class="searchbar"><input name="q" value="${esc(q)}" placeholder="Search name, SKU, category…" type="search" autocomplete="off"><a class="btn" href="#/scan" aria-label="Scan">▣</a></form>
    <div class="seg wide">${filters.map(([k, l]) => `<a href="#/products?status=${k}${q ? '&q=' + encodeURIComponent(q) : ''}" class="${k === status ? 'on' : ''}">${l}</a>`).join('')}</div>
    <div id="inv"><p class="muted">Loading…</p></div>`;
  const draw = async (qq) => {
    const rows = await api(`/inventory?status=${status}&q=${encodeURIComponent(qq)}`);
    const tot = rows.reduce((s, r) => ({ a: s.a + r.available, i: s.i + r.in_stock, s: s.s + r.sold }), { a: 0, i: 0, s: 0 });
    $('#inv').innerHTML = rows.length ? `<p class="small muted">${num(rows.length)} products · ${num(tot.a)} available · ${num(tot.i)} in stock · ${num(tot.s)} sold so far</p>
      <div class="invlist"><div class="invrow head"><span></span><span>Product</span><span class="cat">Category</span><span class="n pr">Price</span><span class="n av">Available</span><span class="n rs">Reserved</span><span class="n st">In stock</span><span class="n sd">Sold</span><span class="acts"></span></div>
      ${rows.map((r) => `<div class="invrow" data-id="${r.id}"><img src="${photo(r.photo)}" alt="">
        <a class="nm" href="#/product/${r.id}"><b>${esc(pname(r))}</b><span class="mono small muted">${esc(r.sku)}${r.tracking === 'piece' ? ' · unique pieces' : ''}</span></a>
        <span class="cat small muted">${esc(r.category || '')}</span>
        <span class="n pr">${money(r.price)}</span>
        <span class="n av ${r.available ? (r.low ? 'low' : 'ok') : 'none'}"><b>${num(r.available)}</b><small>available</small></span>
        <span class="n rs"><b>${num(r.reserved)}</b><small>reserved</small></span>
        <span class="n st"><b>${num(r.in_stock)}</b><small>in stock</small></span>
        <span class="n sd"><b>${num(r.sold)}</b><small>sold</small></span>
        <span class="acts">${can('receive') ? `<button class="btn sm" data-in="${r.id}" title="Stock in">＋ In</button>` : ''}${can('dispatch') ? `<button class="btn sm" data-out="${r.id}" title="Stock out" ${r.available ? '' : 'disabled'}>－ Out</button>` : ''}${can('labels') ? `<button class="btn sm" data-qr="${r.id}" title="Print QR sticker">QR</button>` : ''}</span>
      </div>`).join('')}</div>` : `<p class="empty">${q || status ? 'No products match.' : 'No products yet.'}${can('manage_products') && !q ? ' <a href="#/edit/new">Add your first product</a>' : ''}</p>`;
    $('#inv').onclick = (e) => {
      const x = e.target.closest('[data-in],[data-out],[data-qr]');
      if (!x) return;
      const row = rows.find((r) => r.id === Number(x.dataset.in || x.dataset.out || x.dataset.qr));
      if (x.dataset.in) stockIn(row, () => draw($('#ps').q.value.trim()));
      else if (x.dataset.out) stockOut(row, () => draw($('#ps').q.value.trim()));
      else { qrAdd(row); location.hash = '#/qr'; }
    };
  };
  $('#ps').q.oninput = debounce(() => { const v = $('#ps').q.value.trim(); history.replaceState(null, '', `#/products?status=${status}${v ? '&q=' + encodeURIComponent(v) : ''}`); draw(v); });
  $('#ps').onsubmit = (e) => { e.preventDefault(); draw(e.target.q.value.trim()); };
  await draw(q);
});

// ---------------- Stock (in / out + history) ----------------
route('stock', async (_, params) => {
  const f = params.get('f') || '';
  const rows = await api('/ledger');
  const keep = rows.filter((m) => (f === 'in' ? ['receive', 'return'].includes(m.movement) : f === 'out' ? m.movement === 'dispatch' : ['receive', 'dispatch', 'return', 'count_adjust', 'transfer'].includes(m.movement)));
  view.innerHTML = `<h1>Stock</h1>
    <div class="quick two">${can('receive') ? '<button class="qa qa-in" id="sin"><span class="ic">＋</span><b>Stock IN</b><small>Maal aaya — add received items</small></button>' : ''}
      ${can('dispatch') ? '<button class="qa qa-out" id="sout"><span class="ic">－</span><b>Stock OUT</b><small>Maal gaya — damaged, gift, return…</small></button>' : ''}</div>
    <p class="small muted">Selling? Make an <a href="#/invoice/new">invoice</a> — it takes the stock out automatically. Moving stock between locations or counting? Open the product and use <b>More actions</b>.</p>
    <div class="row"><h2 style="margin:12px 0 6px">History</h2><span class="spacer"></span><div class="seg">${[['', 'All'], ['in', 'In'], ['out', 'Out']].map(([k, l]) => `<a href="#/stock?f=${k}" class="${k === f ? 'on' : ''}">${l}</a>`).join('')}</div></div>
    <div class="list">${keep.map((m) => moveRow({ ...m, ts: m.ts })).join('') || '<p class="empty">Nothing yet.</p>'}</div>`;
  if ($('#sin')) $('#sin').onclick = () => stockIn(null, router);
  if ($('#sout')) $('#sout').onclick = () => stockOut(null, router);
});

// ---------------- Sales: invoices & quotations ----------------
const INV_BADGE = { draft: ['made_to_order', 'Draft'], issued: ['available_now', 'Issued'], cancelled: ['out_of_stock', 'Cancelled'] };
const Q_BADGE = { draft: ['made_to_order', 'Draft'], sent: ['made_to_order', 'Sent'], confirmed: ['reserved', 'Confirmed'], dispatched: ['sold', 'Invoiced / done'], cancelled: ['out_of_stock', 'Cancelled'] };
route('sales', async (_, params) => {
  const t = params.get('t') || (can('invoice') ? 'invoices' : 'quotes');
  const q = params.get('q') || '';
  view.innerHTML = `<div class="row"><h1>Sales</h1><span class="spacer"></span>
      ${can('quote') ? '<a class="btn" href="#/quote-new">＋ Quotation</a>' : ''}${can('invoice') ? '<a class="btn primary" href="#/invoice/new">＋ Invoice</a>' : ''}</div>
    <div class="seg wide">${can('invoice') ? `<a href="#/sales?t=invoices" class="${t === 'invoices' ? 'on' : ''}">Invoices &amp; bills</a>` : ''}${can('quote') ? `<a href="#/sales?t=quotes" class="${t === 'quotes' ? 'on' : ''}">Quotations</a>` : ''}</div>
    <form id="ss" class="searchbar"><input name="q" type="search" value="${esc(q)}" placeholder="Search number, customer or phone" autocomplete="off"></form><div id="sl"><p class="muted">Loading…</p></div>`;
  const draw = async (qq) => {
    if (t === 'invoices') {
      const rows = await api('/invoices' + (qq ? '?q=' + encodeURIComponent(qq) : ''));
      $('#sl').innerHTML = `<div class="list">${rows.map((r) => `<a class="item" href="#/invoice/${r.id}"><div class="grow"><div class="t">${r.number ? esc(r.number) : '<span class="muted">Draft</span>'} · ${esc(r.customer_name || 'Walk-in customer')}</div>
        <div class="small muted">${r.kind === 'gst' ? 'GST invoice' : 'Simple bill'} · ${num(r.qty)} item(s) · ${esc(fmtDate(r.issued_at || r.created_at))}</div></div>
        <div style="text-align:right">${badge(...INV_BADGE[r.status])}<div><b>${money(r.total)}</b></div></div></a>`).join('') || '<p class="empty">No invoices yet. Tap <b>＋ Invoice</b> to make one.</p>'}</div>`;
    } else {
      let rows = await api('/quotations');
      if (qq) { const s = qq.toLowerCase(); rows = rows.filter((r) => [r.number, r.customer_name, r.customer_phone].some((v) => String(v || '').toLowerCase().includes(s))); }
      $('#sl').innerHTML = `<div class="list">${rows.map((r) => `<a class="item" href="#/quotation/${r.id}"><div class="grow"><div class="t">${esc(r.number)} · ${esc(r.customer_name || '—')}</div>
        <div class="small muted">${num(r.items)} item(s) · ${esc(fmtDate(r.created_at))}</div></div>
        <div style="text-align:right">${badge(...(Q_BADGE[r.status] || ['made_to_order', r.status]))}<div><b>${money(r.total)}</b></div></div></a>`).join('') || '<p class="empty">No quotations yet.</p>'}</div>`;
    }
  };
  $('#ss').q.oninput = debounce(() => draw($('#ss').q.value.trim()));
  $('#ss').onsubmit = (e) => { e.preventDefault(); draw(e.target.q.value.trim()); };
  await draw(q);
});

/**
 * Line editor shared by invoices and quotations.
 * doc: { kind, customer_*, tax_inclusive, payment_mode, notes, items: [...] }; mode 'invoice' | 'quote'.
 */
async function docEditor(doc, mode, { onSave, onIssue, onDelete, title }) {
  const s = await settings();
  const defRate = Number(s.default_gst_rate || 0);
  const isInv = mode === 'invoice';
  view.innerHTML = `<a href="#/sales?t=${isInv ? 'invoices' : 'quotes'}" class="small">← Sales</a>
    <h1>${esc(title)}</h1>
    ${isInv && !s.business_gstin && can('manage_settings') ? '<div class="notice small">Add your shop GSTIN, address and state in <a href="#/settings">Settings</a> so they print on GST invoices.</div>' : ''}
    <form id="de" autocomplete="off">
      ${isInv ? `<div class="seg wide big"><a href="#" data-kind="gst">GST tax invoice</a><a href="#" data-kind="simple">Simple bill (no GST)</a></div>` : ''}
      <div class="card"><h3 style="margin-top:0">Customer</h3>
        <div class="grid2"><label>Name<input name="customer_name" placeholder="Walk-in customer"></label><label>Phone<input name="customer_phone" inputmode="tel"></label></div>
        <label>Address<input name="customer_address"></label>
        <div class="grid2 gstonly"><label>Customer GSTIN (if business)<input name="customer_gstin" maxlength="15" autocapitalize="characters" placeholder="optional"></label>
          <label>State<input name="customer_state" list="states" placeholder="${esc(s.business_state || 'e.g. Maharashtra')}"></label></div>${stateList()}
      </div>
      <h3>Items</h3>
      <div id="lines" class="lines"></div>
      <div class="row"><button type="button" class="btn" id="addp">＋ Add product</button>${isInv ? '<button type="button" class="btn" id="addo">＋ Other charge</button>' : ''}</div>
      <div class="card totals" id="tot"></div>
      <details class="card" ${doc.notes || doc.payment_mode ? 'open' : ''}><summary><b>More options</b></summary>
        ${isInv ? `<label class="check gstonly"><input type="checkbox" name="tax_inclusive"> Prices include GST</label>
        <label>Payment<select name="payment_mode"><option value="">—</option>${['Cash', 'UPI', 'Card', 'Bank transfer', 'Cheque', 'Credit (pay later)'].map((m) => `<option>${m}</option>`).join('')}</select></label>
        <label>Note on invoice<input name="notes"></label>` : '<p class="small muted">Prices on quotations are as entered. GST is added when you turn it into an invoice.</p>'}
      </details>
      <div class="actions sticky-actions">
        ${onDelete ? '<button type="button" class="btn danger" id="del">Delete draft</button>' : ''}<span class="spacer"></span>
        <button type="button" class="btn ${onIssue ? '' : 'primary'}" id="save">${isInv ? 'Save draft' : 'Save quotation'}</button>
        ${onIssue ? '<button type="button" class="btn primary" id="issue">Save &amp; issue</button>' : ''}
      </div>
    </form>`;
  const form = $('#de');
  form.onsubmit = (e) => e.preventDefault();
  for (const k of ['customer_name', 'customer_phone', 'customer_address', 'customer_gstin', 'customer_state', 'payment_mode', 'notes']) if (form[k]) form[k].value = doc[k] || '';
  if (form.tax_inclusive) form.tax_inclusive.checked = !!doc.tax_inclusive;
  const read = () => {
    for (const k of ['customer_name', 'customer_phone', 'customer_address', 'customer_gstin', 'customer_state', 'payment_mode', 'notes']) if (form[k]) doc[k] = form[k].value.trim();
    if (form.tax_inclusive) doc.tax_inclusive = form.tax_inclusive.checked ? 1 : 0;
  };
  const gst = () => isInv && doc.kind === 'gst';
  const drawKind = () => {
    $$('[data-kind]').forEach((a) => a.classList.toggle('on', a.dataset.kind === doc.kind));
    $$('.gstonly').forEach((x) => { x.hidden = !gst(); });
  };
  const drawTotals = () => {
    read();
    const t = totalsOf(isInv ? doc : { ...doc, kind: 'simple' }, doc.items, s.business_state);
    $$('[data-amt]').forEach((x) => { x.textContent = money2(t.lines[Number(x.dataset.amt)]?.amount || 0); });
    $('#tot').classList.toggle('notax', !gst() && !t.round_off);
    $('#tot').innerHTML = `${gst() ? `<div class="row"><span>Taxable value</span><span class="spacer"></span>${money2(t.taxable)}</div>
      ${t.interstate ? `<div class="row"><span>IGST</span><span class="spacer"></span>${money2(t.igst)}</div>` : `<div class="row"><span>CGST</span><span class="spacer"></span>${money2(t.cgst)}</div><div class="row"><span>SGST</span><span class="spacer"></span>${money2(t.sgst)}</div>`}` : ''}
      ${t.round_off ? `<div class="row small muted"><span>Round off</span><span class="spacer"></span>${money2(t.round_off)}</div>` : ''}
      <div class="row grand"><b>Total</b><span class="spacer"></span><b>${money(t.grand_total)}</b></div><div class="small muted">${inWords(t.grand_total)}</div>`;
  };
  const drawLines = () => {
    $('#lines').innerHTML = doc.items.map((it, i) => `<div class="line" data-i="${i}">
      <div class="ld">${it.product_id ? `<div class="t">${esc(it.description)}</div>` : `<input data-f="description" value="${esc(it.description)}" aria-label="Item" placeholder="e.g. Packing, Delivery">`}
        <div class="small muted">${it.product_id ? `<span class="mono">${esc(it.sku || '')}</span>${it.piece_code ? ' · piece <b class="mono">' + esc(it.piece_code) + '</b>' : ''}${it.available != null ? ` · <span class="${it.available >= it.qty ? 'check-ok' : 'check-bad'}">${num(it.available)} available</span>` : ''}` : 'Other charge'}</div>
        ${it.pieces && it.pieces.length && isInv ? `<select data-f="piece_id" aria-label="Piece"><option value="">Any available piece</option>${it.pieces.map((x) => `<option value="${x.id}" ${x.id === it.piece_id ? 'selected' : ''}>${esc(x.piece_code)} · ${money(x.selling_price)}</option>`).join('')}</select>` : ''}</div>
      <label>Qty<input data-f="qty" type="number" min="1" value="${it.qty}" inputmode="numeric" ${it.piece_id ? 'readonly' : ''}></label>
      <label>Rate ₹<input data-f="unit_price" type="number" min="0" step="0.01" value="${it.unit_price}" inputmode="decimal"></label>
      <label class="gstonly">GST %<select data-f="gst_rate">${[0, 3, 5, 12, 18, 28].concat([Number(it.gst_rate)].filter((x) => ![0, 3, 5, 12, 18, 28].includes(x))).map((r) => `<option value="${r}" ${Number(it.gst_rate) === r ? 'selected' : ''}>${r}%</option>`).join('')}</select></label>
      <label class="gstonly">HSN<input data-f="hsn" value="${esc(it.hsn || '')}" maxlength="8" inputmode="numeric"></label>
      <div class="la"><b data-amt="${i}"></b><button type="button" class="btn sm danger" data-rm="${i}" aria-label="Remove">✕</button></div></div>`).join('')
      || '<p class="empty">No items yet — tap <b>＋ Add product</b>.</p>';
    drawKind(); drawTotals();
  };
  $('#lines').oninput = (e) => {
    const el = e.target.closest('[data-f]'); if (!el) return;
    const it = doc.items[Number(el.closest('[data-i]').dataset.i)];
    const f = el.dataset.f;
    it[f] = ['qty', 'unit_price', 'gst_rate'].includes(f) ? Number(el.value) : f === 'piece_id' ? (el.value ? Number(el.value) : null) : el.value;
    if (f === 'piece_id') { const pc = it.pieces.find((x) => x.id === it.piece_id); it.piece_code = pc ? pc.piece_code : null; if (pc) { it.qty = 1; it.unit_price = pc.selling_price ?? it.unit_price; } drawLines(); return; }
    drawTotals();
  };
  $('#lines').onclick = (e) => { const x = e.target.closest('[data-rm]'); if (x) { doc.items.splice(Number(x.dataset.rm), 1); drawLines(); } };
  form.oninput = (e) => { if (!e.target.closest('#lines')) drawTotals(); };
  form.onchange = (e) => { if (!e.target.closest('#lines')) drawTotals(); };
  $$('[data-kind]').forEach((a) => { a.onclick = (e) => { e.preventDefault(); doc.kind = a.dataset.kind; drawLines(); }; });
  const addProduct = async (row) => {
    row = row || await pickProduct('Add a product');
    if (!row) return;
    const it = { product_id: row.id, sku: row.sku, description: pname(row), qty: 1, unit_price: row.price || 0, gst_rate: row.gst_rate ?? defRate, hsn: row.hsn || '', available: row.available };
    if (row.tracking === 'piece') {
      const p = await api('/products/' + row.id);
      it.pieces = p.pieces.filter((x) => x.status === 'available_now');
      if (row.scanned_piece_id && it.pieces.some((x) => x.id === row.scanned_piece_id)) { const pc = it.pieces.find((x) => x.id === row.scanned_piece_id); Object.assign(it, { piece_id: pc.id, piece_code: pc.piece_code, unit_price: pc.selling_price ?? it.unit_price }); }
    }
    const same = !it.pieces && doc.items.find((x) => x.product_id === it.product_id && !x.piece_id);
    if (same) same.qty += 1; else doc.items.push(it);
    drawLines();
  };
  $('#addp').onclick = () => addProduct();
  if ($('#addo')) $('#addo').onclick = () => { doc.items.push({ product_id: null, description: '', qty: 1, unit_price: 0, gst_rate: defRate, hsn: '' }); drawLines(); $('#lines .line:last-child input').focus(); };
  const payload = () => { read(); return { ...doc, items: doc.items.map(({ product_id, piece_id, description, hsn, qty, unit_price, gst_rate }) => ({ product_id, piece_id, description, hsn, qty, unit_price, gst_rate })) }; };
  const check = () => {
    if (!doc.items.length) { toast('Add at least one item', true); return false; }
    if (doc.items.some((x) => !String(x.description).trim())) { toast('Every line needs a name', true); return false; }
    return true;
  };
  $('#save').onclick = async () => { if (check()) try { await onSave(payload()); } catch (e) { fail(e); } };
  if ($('#issue')) $('#issue').onclick = async () => { if (check()) try { await onIssue(payload(), totalsOf(doc, doc.items, s.business_state)); } catch (e) { fail(e); } };
  if ($('#del')) $('#del').onclick = () => onDelete();
  drawLines();
  return { addProduct };
}

const blankDoc = async (kind = 'gst') => {
  const s = await settings();
  return { kind, tax_inclusive: s.prices_include_gst !== '0' ? 1 : 0, items: [], customer_state: s.business_state || '' };
};
const loadLine = async (it) => {
  const row = it.product_id ? (await api('/inventory?q=' + encodeURIComponent(it.sku || ''))).find((x) => x.id === it.product_id) : null;
  return { ...it, available: row ? row.available : null };
};

const goInvoice = (id) => { const h = '#/invoice/' + id; if (location.hash === h) router(); else location.hash = h; };
async function issueFlow(id, totals, doc) {
  const lines = doc.items.map((it) => `${esc(it.description)} × ${it.qty}${it.piece_code ? ' · ' + esc(it.piece_code) : ''}`);
  lines.push(`<b>Total ${money(totals.grand_total)}</b>`);
  if (!(await confirmAction('Issue this invoice?', lines, 'Issue invoice', 'The invoice gets its number and the items are taken out of stock. It cannot be edited afterwards (you can cancel it, which puts the stock back).'))) { goInvoice(id); return; }
  try { await api(`/invoices/${id}/issue`, { method: 'POST', body: { confirm: true } }); toast(doc.kind === 'simple' ? 'Bill issued' : 'Invoice issued'); } catch (e) { fail(e); }
  goInvoice(id);
}

route('invoice', async (id, params) => {
  if (!can('invoice')) throw new Error('You do not have permission to make invoices');
  if (id === 'new') {
    const doc = await blankDoc(params.get('kind') === 'simple' ? 'simple' : 'gst');
    const ed = await docEditor(doc, 'invoice', {
      title: 'New invoice',
      onSave: async (body) => { const r = await api('/invoices', { method: 'POST', body }); toast('Draft saved'); location.hash = '#/invoice/' + r.id; },
      onIssue: async (body, totals) => { const r = await api('/invoices', { method: 'POST', body }); history.replaceState(null, '', '#/invoice/' + r.id); await issueFlow(r.id, totals, doc); },
    });
    if (params.get('product')) {
      const row = (await api('/inventory')).find((x) => x.id === Number(params.get('product')));
      if (row) ed.addProduct(row);
    }
    return;
  }
  const v = await api('/invoices/' + id);
  if (v.status === 'draft') {
    const doc = { ...v, items: await Promise.all(v.items.map(async (it) => {
      const l = await loadLine(it);
      if (it.tracking === 'piece' && !it.piece_id) l.pieces = (await api('/products/' + it.product_id)).pieces.filter((x) => x.status === 'available_now');
      return l;
    })) };
    await docEditor(doc, 'invoice', {
      title: `Draft ${v.kind === 'gst' ? 'GST invoice' : 'bill'}`,
      onSave: async (body) => { await api('/invoices/' + id, { method: 'PUT', body }); toast('Saved'); },
      onIssue: async (body, totals) => { await api('/invoices/' + id, { method: 'PUT', body }); await issueFlow(id, totals, doc); },
      onDelete: async () => { if (!confirm('Delete this draft?')) return; try { await api(`/invoices/${id}/cancel`, { method: 'POST', body: { confirm: true } }); toast('Draft deleted'); location.hash = '#/sales'; } catch (e) { fail(e); } },
    });
    return;
  }
  view.innerHTML = `<div class="noprint row"><a href="#/sales" class="small">← Sales</a><span class="spacer"></span>${badge(...INV_BADGE[v.status])}</div>
    ${v.status === 'cancelled' ? '<div class="notice bad noprint">This invoice is cancelled. Its stock was put back.</div>' : ''}
    ${docHtml(v, 'invoice')}
    <div class="actions noprint"><button class="btn primary" onclick="print()">Print / Save PDF</button>
      ${v.status === 'issued' ? '<button class="btn danger" id="cx">Cancel invoice…</button>' : ''}</div>`;
  if ($('#cx')) $('#cx').onclick = async () => {
    if (!(await confirmAction('Cancel invoice ' + v.number + '?', v.items.filter((i) => i.product_id).map((i) => `${esc(i.description)} × ${i.qty} goes back into stock`), 'Cancel invoice', 'The number stays used and the invoice is marked cancelled.'))) return;
    try { await api(`/invoices/${id}/cancel`, { method: 'POST', body: { confirm: true } }); toast('Invoice cancelled'); router(); } catch (e) { fail(e); }
  };
});

/** Printable A4 document (invoice, bill or quotation). */
function docHtml(v, type) {
  const b = v.business || {};
  const t = v.totals;
  const gst = type === 'invoice' && v.kind === 'gst';
  const title = type === 'quote' ? 'QUOTATION' : gst ? 'TAX INVOICE' : 'BILL';
  const rows = v.items.map((it, i) => {
    const l = t.lines[i];
    return `<tr><td>${i + 1}</td><td><b>${esc(it.description)}</b>${it.piece_code ? `<div class="small">Piece ${esc(it.piece_code)}</div>` : it.sku ? `<div class="small mono">${esc(it.sku)}</div>` : ''}</td>
      ${gst ? `<td>${esc(it.hsn || '')}</td>` : ''}<td class="n">${num(it.qty)}</td><td class="n">${money2(it.unit_price)}</td>
      ${gst ? `<td class="n">${money2(l.taxable)}</td><td class="n">${l.gst_rate}%</td><td class="n">${money2(l.tax)}</td>` : ''}<td class="n"><b>${money2(l.amount)}</b></td></tr>`;
  }).join('');
  return `<article class="doc">
    <header class="doc-head"><div class="doc-biz"><img src="/logo.webp" alt=""><div><b>${esc(b.name || 'Airawat Handicraft')}</b>
      ${b.address ? `<div>${esc(b.address)}</div>` : ''}<div>${[b.phone && 'Ph: ' + b.phone, b.state].filter(Boolean).map(esc).join(' · ')}</div>
      ${gst && b.gstin ? `<div><b>GSTIN: ${esc(b.gstin)}</b></div>` : ''}</div></div>
      <div class="doc-title"><h2>${title}</h2><div>No. <b>${esc(v.number || 'DRAFT')}</b></div><div>Date: ${esc(fmtDate(v.issued_at || v.created_at))}</div>${v.quotation_number && type === 'invoice' ? `<div class="small">Ref: ${esc(v.quotation_number)}</div>` : ''}</div></header>
    <section class="doc-party"><div><small>${type === 'quote' ? 'Quotation for' : 'Bill to'}</small><b>${esc(v.customer_name || 'Walk-in customer')}</b>
      ${v.customer_address ? `<div>${esc(v.customer_address)}</div>` : ''}${v.customer_phone ? `<div>Ph: ${esc(v.customer_phone)}</div>` : ''}${v.customer_gstin ? `<div>GSTIN: ${esc(v.customer_gstin)}</div>` : ''}</div>
      <div>${gst ? `<div>Place of supply: <b>${esc(v.customer_state || b.state || '—')}</b></div><div>${t.interstate ? 'Inter-state (IGST)' : 'Intra-state (CGST + SGST)'}</div><div>Prices ${v.tax_inclusive ? 'include' : 'exclude'} GST</div>` : ''}
      ${v.payment_mode ? `<div>Payment: <b>${esc(v.payment_mode)}</b></div>` : ''}</div></section>
    <table class="doc-table"><thead><tr><th>#</th><th>Item</th>${gst ? '<th>HSN</th>' : ''}<th class="n">Qty</th><th class="n">Rate</th>${gst ? '<th class="n">Taxable</th><th class="n">GST</th><th class="n">Tax</th>' : ''}<th class="n">Amount</th></tr></thead><tbody>${rows}</tbody></table>
    <section class="doc-sum"><div class="doc-words"><small>Amount in words</small><b>${inWords(t.grand_total)}</b>
      ${gst && t.tax_summary && t.tax_summary.length ? `<table class="doc-tax"><thead><tr><th>HSN</th><th class="n">Taxable</th><th class="n">Rate</th>${t.interstate ? '<th class="n">IGST</th>' : '<th class="n">CGST</th><th class="n">SGST</th>'}</tr></thead><tbody>
        ${t.tax_summary.map((g) => `<tr><td>${esc(g.hsn || '—')}</td><td class="n">${money2(g.taxable)}</td><td class="n">${g.rate}%</td>${t.interstate ? `<td class="n">${money2(g.igst)}</td>` : `<td class="n">${money2(g.cgst)}</td><td class="n">${money2(g.sgst)}</td>`}</tr>`).join('')}</tbody></table>` : ''}</div>
      <div class="doc-totals">${gst ? `<div><span>Taxable value</span><span>${money2(t.taxable)}</span></div>${t.interstate ? `<div><span>IGST</span><span>${money2(t.igst)}</span></div>` : `<div><span>CGST</span><span>${money2(t.cgst)}</span></div><div><span>SGST</span><span>${money2(t.sgst)}</span></div>`}` : ''}
        ${t.round_off ? `<div><span>Round off</span><span>${money2(t.round_off)}</span></div>` : ''}<div class="grand"><span>Total</span><span>${money(t.grand_total)}</span></div></div></section>
    ${v.notes ? `<p class="doc-note">${esc(v.notes)}</p>` : ''}
    <footer class="doc-foot"><div>${b.bank ? `<small>Bank details</small><div class="pre">${esc(b.bank)}</div>` : ''}${b.terms ? `<small>Terms</small><div class="pre">${esc(b.terms)}</div>` : ''}</div>
      <div class="doc-sign">For <b>${esc(b.name || 'Airawat Handicraft')}</b><span>Authorised signatory</span></div></footer>
  </article>`;
}

// New quotation with the same simple line editor
route('quote-new', async () => {
  if (!can('quote')) throw new Error('You do not have permission to make quotations');
  const doc = await blankDoc('simple');
  doc.customer_state = '';
  await docEditor(doc, 'quote', {
    title: 'New quotation',
    onSave: async (body) => {
      if (body.items.some((x) => !x.product_id)) throw new Error('Quotations can only hold products');
      const r = await api('/quotations', { method: 'POST', body: { customer_name: body.customer_name, customer_phone: body.customer_phone, items: body.items } });
      if (body.customer_address) await api('/quotations/' + r.id, { method: 'PATCH', body: { customer_address: body.customer_address } });
      toast('Quotation saved'); location.hash = '#/quotation/' + r.id;
    },
  });
});

// ---------------- QR stickers (A4, 20 per sheet) ----------------
const qrState = { items: [] };
function qrAdd(row) {
  if (qrState.items.some((i) => i.type !== 'piece' && i.id === row.id)) return;
  qrState.items.push({ type: row.tracking === 'piece' ? 'product_pieces' : 'product', id: row.id, copies: 1, label: `${pname(row)} · ${row.sku}`, tracking: row.tracking, stock: row.in_stock });
}
route('qr', async () => {
  if (!can('labels')) throw new Error('You do not have permission to print labels');
  const tpls = await api('/label-templates');
  const tpl = tpls.find((t) => t.layout === 'a4' && t.cols === 4 && t.rows === 5) || tpls[0];
  const saved = (() => { try { return JSON.parse(localStorage.getItem('ahs_qr_opts') || '{}'); } catch { return {}; } })();
  view.innerHTML = `<h1>QR stickers</h1>
    <p class="small muted">Prints on A4 — <b>20 stickers per sheet</b> (4 across × 5 down). Customers scan the QR to see the product; staff scan it to find it in the app. Print at <b>100% / Actual size</b>.</p>
    <div class="row"><button class="btn primary" id="qadd">＋ Add product</button><button class="btn" id="qall">Add all in-stock products</button><span class="spacer"></span>${qrState.items.length ? '<button class="btn danger sm" id="qclr">Clear</button>' : ''}</div>
    <div class="list" id="qitems" style="margin-top:10px"></div>
    <div class="card">
      <label class="check"><input type="checkbox" id="qprice" ${saved.price !== false ? 'checked' : ''}> Print price on sticker</label>
      <label class="check"><input type="checkbox" id="qcut" ${saved.cut !== false ? 'checked' : ''}> Print cut lines (for plain paper)</label>
      <label>Start at sticker number (if part of a sheet is used)<input id="qstart" type="number" min="1" max="20" value="1" inputmode="numeric" style="max-width:120px"></label>
      <p id="qcount" class="small"></p>
      <div class="actions"><button class="btn primary" id="qpdf">Print stickers (PDF)</button><a class="btn" href="#/labels">Other label sizes…</a></div>
    </div>`;
  const draw = () => {
    $('#qitems').innerHTML = qrState.items.map((it, i) => `<div class="item qrrow"><div class="grow"><div class="t">${esc(it.label)}</div>
      <div class="small muted">${it.type === 'product_pieces' ? 'One sticker for each piece' : it.type === 'piece' ? 'This piece' : `${num(it.stock ?? 0)} in stock`}</div></div>
      <div class="qctl">${it.type === 'product' ? `<span class="small muted">Stickers</span><input type="number" min="1" max="500" value="${it.copies}" data-copies="${i}" aria-label="Number of stickers">${it.stock > 1 && it.copies !== it.stock ? `<button class="btn sm" data-one="${i}">1 per item (${num(it.stock)})</button>` : ''}` : ''}
      <button class="btn sm danger" data-rm="${i}" aria-label="Remove">✕</button></div></div>`).join('') || '<p class="empty">Add the products you want stickers for.</p>';
    drawCount();
  };
  const drawCount = () => {
    const n = qrState.items.reduce((s, it) => s + (it.type === 'product' ? it.copies : it.type === 'product_pieces' ? Math.max(0, it.stock || 0) : 1), 0);
    $('#qcount').innerHTML = qrState.items.length ? `About <b>${num(n)}</b> sticker(s) → <b>${Math.max(1, Math.ceil((n + (Number($('#qstart').value) || 1) - 1) / 20))}</b> A4 sheet(s).` : '';
  };
  $('#qitems').oninput = (e) => { const x = e.target.closest('[data-copies]'); if (x) { qrState.items[Number(x.dataset.copies)].copies = Math.max(1, Math.min(500, Number(x.value) || 1)); drawCount(); } };
  $('#qitems').onchange = (e) => { if (e.target.closest('[data-copies]')) draw(); };
  $('#qitems').onclick = (e) => {
    const rm = e.target.closest('[data-rm]'), one = e.target.closest('[data-one]');
    if (rm) { qrState.items.splice(Number(rm.dataset.rm), 1); draw(); }
    if (one) { const it = qrState.items[Number(one.dataset.one)]; it.copies = it.stock; draw(); }
  };
  $('#qstart').oninput = drawCount;
  $('#qadd').onclick = async () => { const r = await pickProduct('Sticker for which product?'); if (r) { qrAdd(r); draw(); } };
  $('#qall').onclick = async () => { (await api('/inventory?status=in')).forEach(qrAdd); draw(); };
  if ($('#qclr')) $('#qclr').onclick = () => { qrState.items = []; router(); };
  $('#qpdf').onclick = async () => {
    if (!qrState.items.length) return toast('Add at least one product', true);
    const opts = { price: $('#qprice').checked, cut: $('#qcut').checked };
    try { localStorage.setItem('ahs_qr_opts', JSON.stringify(opts)); } catch { /* ignore */ }
    const body = { template_id: tpl.id, content: 'qr', show_price: opts.price, show_piece_id: true, outline: opts.cut, start_at: Math.min(20, Math.max(1, Number($('#qstart').value) || 1)),
      items: qrState.items.map(({ type, id, copies }) => ({ type, id, copies })) };
    const w = window.open('', '_blank');
    try { const r = await api('/labels/pdf', { method: 'POST', body, raw: true }); const url = URL.createObjectURL(await r.blob()); if (w) w.location = url; else location.href = url; } catch (e) { if (w) w.close(); fail(e); }
  };
  draw();
});

// ---------------- More ----------------
route('more', async () => {
  view.innerHTML = `<h1>More</h1><div class="menu">
    ${can('labels') ? '<a href="#/qr">QR stickers (20 per A4 sheet) <span>›</span></a>' : ''}
    <a href="#/find">Showroom catalogue with photos <span>›</span></a>
    <a href="#/scan">Scan a QR / barcode <span>›</span></a>
    ${can('quote') ? '<a href="#/shortlists">Customer shortlists <span>›</span></a>' : ''}
    ${can('enquiry') ? '<a href="#/enquiries">Enquiries &amp; incoming orders <span>›</span></a>' : ''}
    <a href="#/ledger">Full stock ledger <span>›</span></a>
    ${can('labels') ? '<a href="#/labels">Other label sizes &amp; barcodes <span>›</span></a>' : ''}
    ${can('manage_settings') ? '<a href="#/settings">Shop details, GST &amp; settings <span>›</span></a><a href="#/locations">Locations <span>›</span></a>' : ''}
    ${can('manage_users') ? '<a href="#/users">Staff &amp; passwords <span>›</span></a>' : ''}
    <a href="#/password">Change my password <span>›</span></a>
    <a href="#" id="logout">Sign out <span>›</span></a></div><p class="small muted">Signed in as ${esc(ME.name)} (${esc(ME.role)})</p>`;
  $('#logout').onclick = async (e) => { e.preventDefault(); await api('/logout', { method: 'POST', body: {} }); ME = null; SETTINGS = null; current.set(null); location.hash = '#/login'; };
});
