'use strict';
/** MRP and discount. selling_price is always the price after discount; the discount % is derived, never stored. */
const fail = (message) => Object.assign(new Error(message), { status: 400 });

/** Discount in % (one decimal at most), or null when there is no MRP or nothing is taken off. */
function discountPct(mrp, price) {
  if (mrp == null || price == null || !(mrp > 0) || price >= mrp) return null;
  return Math.round(((mrp - price) / mrp) * 1000) / 10 || null;
}

const afterDiscount = (mrp, pct) => Math.round(mrp * (100 - pct)) / 100;

function checkPrices(mrp, price) {
  for (const [v, label] of [[mrp, 'MRP'], [price, 'Selling price']]) {
    if (v != null && !(Number.isFinite(Number(v)) && Number(v) >= 0)) throw fail(`${label} must be a number`);
  }
  if (mrp != null && price != null && Number(price) > Number(mrp)) throw fail('MRP cannot be less than the price after discount');
}

module.exports = { discountPct, afterDiscount, checkPrices };
