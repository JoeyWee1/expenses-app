// Shared data model for the expenses tracker.
// Runs unchanged in the browser (the web app) and in Node (the CLI / GitHub Action).
// The same file lives at expenses-app/core.js and expenses-data/tools/core.mjs.
// If you change one, copy it over the other.

export const KINDS = ['cash', 'bank', 'savings', 'pension'];
// Pension money counts toward net worth but not toward cash you can spend.
export const LOCKED_KINDS = ['pension'];
export const HOLDING_KINDS = ['stock', 'etf', 'bond'];
export const DISPLAY_CURRENCIES = ['USD', 'GBP', 'MYR'];
export const SAVINGS_CHECK_DAYS = 30;
export const PENSION_CHECK_DAYS = 25; // the reminder runs on the 1st, so anything not updated last month is due
// Bill splitting: remind about money owed once it is this many days old, then again every REMIND_EVERY_DAYS.
export const OWED_REMIND_DAYS = 3;
export const OWED_REMIND_EVERY_DAYS = 7;
export const ME = 'me';

// ---------- small helpers ----------

export function uid(prefix = '') {
  const t = Date.now().toString(36);
  const r = Math.random().toString(36).slice(2, 8);
  return `${prefix}${t}${r}`;
}

export function round2(x) {
  return Math.round((Number(x) + Number.EPSILON) * 100) / 100;
}

export function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function fail(msg) {
  const e = new Error(msg);
  e.validation = true;
  throw e;
}

export function checkDate(d, field = 'date') {
  if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d) || isNaN(Date.parse(d))) {
    fail(`${field} must be YYYY-MM-DD, got "${d}"`);
  }
  return d;
}

export function checkCurrency(c) {
  const v = String(c || '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(v)) fail(`currency must be a 3-letter code like GBP, got "${c}"`);
  return v;
}

export function checkNumber(n, field, { positive = false, nonZero = false } = {}) {
  const v = typeof n === 'string' ? Number(n.replace(/,/g, '')) : Number(n);
  if (!Number.isFinite(v)) fail(`${field} must be a number, got "${n}"`);
  if (positive && v <= 0) fail(`${field} must be greater than 0`);
  if (nonZero && v === 0) fail(`${field} must not be 0`);
  return v;
}

function cleanText(s, max = 200) {
  return String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

// ---------- state <-> files ----------
// Files in the data repo:
//   accounts.json              [{id, name, currency, kind, opened, archived, last_checked}]  kind: cash|bank|savings|pension
//   transactions/<acctId>.json [{id, date, amount, type, note, transfer, voided, created}]
//   investments.json           {holdings: [{id, kind, symbol, name, currency, units, buy_price, buy_date, ...}]}
//   prices.json                {updated, fx: {base:'USD', date, rates:{USD:1, GBP:.., MYR:..}}, quotes:{SYM:{price,currency,date}}}
//   history.json               [{date, USD, GBP, MYR}]  (daily net worth snapshots, written by the Action)
//   splits.json                {people, bills, owed, payments}  money other people owe you (see "bill splitting")

export function emptyState() {
  return {
    accounts: [],
    txns: {},
    investments: { holdings: [] },
    prices: { updated: null, fx: { base: 'USD', date: null, rates: { USD: 1 } }, quotes: {} },
    history: [],
    splits: emptySplits(),
  };
}

export function emptySplits() {
  return { people: [], bills: [], owed: [], payments: [] };
}

export function stateFromFiles(files) {
  const s = emptyState();
  const j = (p, d) => {
    if (files[p] == null || files[p] === '') return d;
    try { return JSON.parse(files[p]); } catch (e) { throw new Error(`Could not parse ${p}: ${e.message}`); }
  };
  s.accounts = j('accounts.json', []);
  s.investments = j('investments.json', { holdings: [] });
  if (!Array.isArray(s.investments.holdings)) s.investments.holdings = [];
  s.prices = Object.assign(emptyState().prices, j('prices.json', {}));
  s.prices.fx = Object.assign({ base: 'USD', rates: {} }, s.prices.fx);
  s.prices.fx.rates = Object.assign({ USD: 1 }, s.prices.fx.rates);
  s.prices.quotes = s.prices.quotes || {};
  s.history = j('history.json', []);
  s.splits = Object.assign(emptySplits(), j('splits.json', {}));
  for (const p of Object.keys(files)) {
    const m = p.match(/^transactions\/(.+)\.json$/);
    if (m) s.txns[m[1]] = j(p, []);
  }
  for (const a of s.accounts) if (!s.txns[a.id]) s.txns[a.id] = [];
  return s;
}

const stringify = (v) => JSON.stringify(v, null, 2) + '\n';

// Files the app and CLI write. prices.json and history.json belong to the price updater.
export function filesFromState(s, { includePrices = false } = {}) {
  const out = {
    'accounts.json': stringify(s.accounts),
    'investments.json': stringify(s.investments),
  };
  for (const [id, list] of Object.entries(s.txns)) {
    const sorted = [...list].sort((a, b) => (a.date === b.date ? (a.created || '').localeCompare(b.created || '') : a.date.localeCompare(b.date)));
    out[`transactions/${id}.json`] = stringify(sorted);
  }
  const sp = s.splits || emptySplits();
  if (sp.people.length || sp.bills.length || sp.owed.length || sp.payments.length) out['splits.json'] = stringify(sp);
  if (includePrices) {
    out['prices.json'] = stringify(s.prices);
    out['history.json'] = stringify(s.history);
  }
  return out;
}

// Only the files whose content changed.
export function changedFiles(before, after) {
  const out = {};
  for (const [p, c] of Object.entries(after)) if (before[p] !== c) out[p] = c;
  return out;
}

export function cloneState(s) {
  return JSON.parse(JSON.stringify(s));
}

// ---------- lookups ----------

export function findAccount(s, ref, { includeArchived = true } = {}) {
  if (!ref) fail('account is required');
  const pool = s.accounts.filter((a) => includeArchived || !a.archived);
  const r = String(ref).trim().toLowerCase();
  let a = pool.find((x) => x.id === ref) || pool.find((x) => x.name.toLowerCase() === r);
  if (!a) {
    const partial = pool.filter((x) => x.name.toLowerCase().includes(r));
    if (partial.length === 1) a = partial[0];
    else if (partial.length > 1) fail(`"${ref}" matches several accounts: ${partial.map((x) => x.name).join(', ')}`);
  }
  if (!a) fail(`no account named "${ref}". Accounts: ${pool.map((x) => x.name).join(', ') || '(none)'}`);
  return a;
}

export function findHolding(s, ref) {
  const r = String(ref || '').trim().toLowerCase();
  const hs = s.investments.holdings;
  const h = hs.find((x) => x.id === ref) ||
    hs.find((x) => (x.symbol || '').toLowerCase() === r) ||
    hs.find((x) => (x.name || '').toLowerCase() === r);
  if (!h) fail(`no holding "${ref}"`);
  return h;
}

// ---------- money ----------

export function liveTxns(s, acctId) {
  return (s.txns[acctId] || []).filter((t) => !t.voided);
}

export function balance(s, acctId, asOf = null) {
  let b = 0;
  for (const t of liveTxns(s, acctId)) if (!asOf || t.date <= asOf) b += t.amount;
  return round2(b);
}

export function fxRate(prices, from, to) {
  if (from === to) return 1;
  const r = prices.fx.rates;
  if (!r[from] || !r[to]) return null;
  return r[to] / r[from]; // rates are units of X per 1 USD
}

export function convert(amount, from, to, prices) {
  const r = fxRate(prices, from, to);
  return r == null ? null : amount * r;
}

export function holdingPrice(h, prices) {
  if (h.manual_price != null) return { price: h.manual_price, live: false, date: h.manual_price_date || null };
  if (h.kind !== 'bond' && h.symbol && prices.quotes[h.symbol]) {
    const q = prices.quotes[h.symbol];
    const p = q.currency && q.currency !== h.currency ? convert(q.price, q.currency, h.currency, prices) : q.price;
    if (p != null) return { price: p, live: true, date: q.date };
  }
  return { price: h.buy_price, live: false, date: null };
}

export function holdingValue(h, prices) {
  const { price, live, date } = holdingPrice(h, prices);
  const value = h.units * price;
  const cost = h.units * h.buy_price;
  return {
    price, live, date,
    value: round2(value),
    cost: round2(cost),
    gain: round2(value - cost),
    gainPct: cost ? (value - cost) / cost * 100 : 0,
    annualCoupon: h.kind === 'bond' && h.coupon_rate ? round2(h.units * (h.face_value || h.buy_price) * h.coupon_rate / 100) : 0,
  };
}

export function netWorth(s, ccy) {
  // cash = money you can spend; pension = locked away until retirement. Both count in total.
  const res = { currency: ccy, cash: 0, investments: 0, pension: 0, total: 0, missingFx: new Set(), accounts: [], holdings: [] };
  for (const a of s.accounts) {
    if (a.archived) continue;
    const b = balance(s, a.id);
    const c = convert(b, a.currency, ccy, s.prices);
    const bucket = LOCKED_KINDS.includes(a.kind) ? 'pension' : 'cash';
    if (c == null) res.missingFx.add(a.currency); else res[bucket] += c;
    res.accounts.push({ id: a.id, name: a.name, kind: a.kind, currency: a.currency, balance: b, converted: c });
  }
  for (const h of s.investments.holdings) {
    if (!h.units) continue;
    const v = holdingValue(h, s.prices);
    const c = convert(v.value, h.currency, ccy, s.prices);
    if (c == null) res.missingFx.add(h.currency); else res.investments += c;
    res.holdings.push({ id: h.id, name: h.name || h.symbol, ...v, converted: c });
  }
  res.cash = round2(res.cash);
  res.investments = round2(res.investments);
  res.pension = round2(res.pension);
  res.total = round2(res.cash + res.investments + res.pension);
  res.missingFx = [...res.missingFx];
  return res;
}

// Accounts of one kind whose balance has not been checked/updated within `days`.
export function checksDue(s, kind, on = today(), days = SAVINGS_CHECK_DAYS) {
  const limit = new Date(Date.parse(on) - days * 86400000).toISOString().slice(0, 10);
  return s.accounts.filter((a) => a.kind === kind && !a.archived && (!a.last_checked || a.last_checked <= limit));
}

export function savingsDue(s, on = today(), days = SAVINGS_CHECK_DAYS) {
  return checksDue(s, 'savings', on, days);
}

export function pensionDue(s, on = today(), days = PENSION_CHECK_DAYS) {
  return checksDue(s, 'pension', on, days);
}

// Month keys "YYYY-MM" for the last n months ending with the month of `end`.
export function lastMonths(n, end = today()) {
  let [y, m] = end.split('-').map(Number);
  const out = [];
  for (let i = 0; i < n; i++) {
    out.unshift(`${y}-${String(m).padStart(2, '0')}`);
    m -= 1; if (m === 0) { m = 12; y -= 1; }
  }
  return out;
}

// "lent" = the part of a bill you paid for other people, "repaid" = them paying you back.
// Neither is your own spending or income.
export const FLOW_EXCLUDE = new Set(['transfer', 'opening', 'adjustment', 'investment', 'lent', 'repaid']);

// Income and spending per month, converted at today's rate. Transfers, opening balances
// and balance checks are not counted as income or spending.
export function monthlyFlows(s, ccy, months = 12) {
  const keys = lastMonths(months);
  const income = Object.fromEntries(keys.map((k) => [k, 0]));
  const spend = Object.fromEntries(keys.map((k) => [k, 0]));
  for (const a of s.accounts) {
    for (const t of liveTxns(s, a.id)) {
      if (FLOW_EXCLUDE.has(t.type)) continue;
      const k = t.date.slice(0, 7);
      if (!(k in income)) continue;
      const v = convert(t.amount, a.currency, ccy, s.prices);
      if (v == null) continue;
      if (v >= 0) income[k] += v; else spend[k] += -v;
    }
  }
  return keys.map((k) => ({ month: k, income: round2(income[k]), spending: round2(spend[k]) }));
}

export function spendingByType(s, ccy, monthKey) {
  const out = {};
  for (const a of s.accounts) {
    for (const t of liveTxns(s, a.id)) {
      if (FLOW_EXCLUDE.has(t.type) || t.amount >= 0 || !t.date.startsWith(monthKey)) continue;
      const v = convert(-t.amount, a.currency, ccy, s.prices);
      if (v == null) continue;
      const k = t.type || 'other';
      out[k] = round2((out[k] || 0) + v);
    }
  }
  return Object.entries(out).sort((a, b) => b[1] - a[1]);
}

// Month-end balance per account (in the display currency at today's rate).
export function balanceSeries(s, ccy, months = 12) {
  const keys = lastMonths(months);
  return s.accounts.filter((a) => !a.archived).map((a) => ({
    id: a.id,
    name: a.name,
    points: keys.map((k) => {
      const [y, m] = k.split('-').map(Number);
      const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
      const v = convert(balance(s, a.id, end), a.currency, ccy, s.prices);
      return { month: k, value: v == null ? null : round2(v) };
    }),
  }));
}

// ---------- bill splitting ----------
// A bill is a list of items, each assigned to one or more people ("me" for your own share).
// Extras (service charge, tax, tip, discount) are shared in proportion to each person's items.
// Earlier debts ("owed" entries) cover money people owed you before these records started.
// Payments people make are matched to their oldest debts first.

const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
const isMe = (ref) => ['me', 'i', 'myself', 'self'].includes(String(ref || '').trim().toLowerCase());

export function findPerson(s, ref) {
  if (!ref) fail('person is required');
  const people = s.splits.people;
  const p = people.find((x) => x.id === ref) || people.find((x) => sameName(x.name, String(ref)));
  if (!p) fail(`no person named "${ref}". People: ${people.map((x) => x.name).join(', ') || '(none)'}`);
  return p;
}

// Find a person by exact name, or add them. `id` must be deterministic so ops can be replayed.
function personFor(s, ref, id) {
  if (isMe(ref)) return ME;
  const people = s.splits.people;
  const hit = people.find((x) => x.id === ref) || people.find((x) => sameName(x.name, String(ref)));
  if (hit) return hit.id;
  const name = cleanText(ref, 60);
  if (!name) fail('every item needs at least one person');
  people.push({ id, name, last_reminded: null });
  return id;
}

export const personName = (s, id) => (id === ME ? 'Me' : s.splits.people.find((p) => p.id === id)?.name || '?');

// Spread `total` over weights so the rounded parts add up to exactly `total`.
function shareOut(total, weights) {
  const keys = Object.keys(weights);
  const sumW = keys.reduce((t, k) => t + weights[k], 0);
  const cents = Math.round(total * 100);
  if (!sumW) return Object.fromEntries(keys.map((k) => [k, 0]));
  const exact = keys.map((k) => ({ k, v: (weights[k] / sumW) * cents }));
  const out = Object.fromEntries(exact.map((e) => [e.k, Math.floor(e.v)]));
  let left = cents - exact.reduce((t, e) => t + Math.floor(e.v), 0);
  for (const e of [...exact].sort((a, b) => (b.v - Math.floor(b.v)) - (a.v - Math.floor(a.v)))) {
    if (left <= 0) break;
    out[e.k] += 1; left -= 1;
  }
  return Object.fromEntries(keys.map((k) => [k, out[k] / 100]));
}

// Works out a bill. Percentage extras apply to the running total (subtotal plus the extras
// above them), which is how receipts usually stack service charge and then tax.
export function splitBill(bill) {
  const raw = {};
  const lines = {}; // who -> [{name, amount}]
  let subtotal = 0;
  for (const it of bill.items) {
    subtotal += it.amount;
    const n = it.who.length;
    for (const w of it.who) {
      raw[w] = (raw[w] || 0) + it.amount / n;
      (lines[w] = lines[w] || []).push({ name: it.name, amount: round2(it.amount / n), of: n > 1 ? it.amount : null, split: n });
    }
  }
  subtotal = round2(subtotal);
  let running = subtotal;
  const extras = (bill.extras || []).map((x) => {
    const amount = round2(x.percent != null ? running * x.percent / 100 : x.amount);
    running = round2(running + amount);
    return { name: x.name, percent: x.percent ?? null, amount };
  });
  const total = running;
  const itemShares = shareOut(subtotal, raw);
  const totals = shareOut(total, raw);
  const shares = Object.keys(raw).map((who) => ({
    who, items: itemShares[who], extras: round2(totals[who] - itemShares[who]), total: totals[who], lines: lines[who],
  }));
  return { subtotal, extras, total, shares };
}

// Everything each person owes you, per currency, with payments matched oldest-first.
export function owedSummary(s) {
  const sp = s.splits;
  const out = [];
  for (const p of sp.people) {
    const debts = [];
    for (const b of sp.bills) {
      if (b.voided) continue;
      const sh = b.shares.find((x) => x.who === p.id);
      if (sh && sh.total) debts.push({ kind: 'bill', ref: b.id, date: b.date, currency: b.currency, label: b.title, amount: sh.total, share: sh, bill: b });
    }
    for (const o of sp.owed) if (!o.voided && o.person === p.id) debts.push({ kind: 'owed', ref: o.id, date: o.date, currency: o.currency, label: o.note || 'Owed from before', amount: o.amount });
    const pays = sp.payments.filter((x) => !x.voided && x.person === p.id);
    const byCcy = {};
    const ccys = new Set([...debts.map((d) => d.currency), ...pays.map((x) => x.currency)]);
    for (const c of ccys) {
      const ds = debts.filter((d) => d.currency === c).sort((a, b) => a.date.localeCompare(b.date));
      const ps = pays.filter((x) => x.currency === c).sort((a, b) => a.date.localeCompare(b.date));
      let paid = round2(ps.reduce((t, x) => t + x.amount, 0));
      let pool = paid;
      const items = ds.map((d) => {
        const used = Math.min(pool, d.amount);
        pool = round2(pool - used);
        return { ...d, remaining: round2(d.amount - used) };
      });
      const owed = round2(ds.reduce((t, d) => t + d.amount, 0));
      const open = items.filter((d) => d.remaining > 0.004);
      byCcy[c] = { currency: c, owed, paid, outstanding: round2(owed - paid), oldest: open[0]?.date || null, items, payments: ps };
    }
    out.push({ person: p, byCcy, outstanding: Object.values(byCcy).filter((x) => Math.abs(x.outstanding) > 0.004) });
  }
  return out.sort((a, b) => b.outstanding.length - a.outstanding.length || a.person.name.localeCompare(b.person.name));
}

const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

// People who owe you money that is at least OWED_REMIND_DAYS old and who have not been
// reminded in the last OWED_REMIND_EVERY_DAYS.
export function owedDue(s, on = today()) {
  return owedSummary(s).filter((r) => {
    const open = r.outstanding.filter((x) => x.outstanding > 0.004 && x.oldest && daysBetween(x.oldest, on) >= OWED_REMIND_DAYS);
    if (!open.length) return false;
    return !r.person.last_reminded || daysBetween(r.person.last_reminded, on) >= OWED_REMIND_EVERY_DAYS;
  });
}

const fmtMoney = (v, c) => `${c} ${Number(v).toFixed(2)}`;

// A ready-to-send message listing what one person still owes, item by item.
export function reminderText(s, personRef) {
  const p = findPerson(s, personRef);
  const r = owedSummary(s).find((x) => x.person.id === p.id);
  const open = r.outstanding.filter((x) => x.outstanding > 0.004);
  if (!open.length) return `${p.name} doesn't owe you anything.`;
  const lines = [`Hi ${p.name}, a quick reminder of what's still outstanding:`];
  for (const c of open) {
    lines.push('');
    for (const d of c.items.filter((x) => x.remaining > 0.004)) {
      const part = d.remaining < d.amount - 0.004 ? ` (${fmtMoney(d.remaining, c.currency)} left of ${fmtMoney(d.amount, c.currency)})` : '';
      lines.push(`• ${d.date} ${d.label}: ${fmtMoney(d.amount, c.currency)}${part}`);
      if (d.share) {
        for (const l of d.share.lines) lines.push(`    ${l.name}${l.split > 1 ? ` (1/${l.split} of ${Number(l.of).toFixed(2)})` : ''}: ${l.amount.toFixed(2)}`);
        if (d.share.extras) lines.push(`    Your share of ${d.bill.extras.map((x) => x.name).join(', ')}: ${d.share.extras.toFixed(2)}`);
      }
    }
    if (c.paid) lines.push(`Already paid: ${fmtMoney(c.paid, c.currency)}`);
    lines.push(`Total outstanding: ${fmtMoney(c.outstanding, c.currency)}`);
  }
  lines.push('', 'Thanks!');
  return lines.join('\n');
}

// Parses the CLI shorthand: "Pasta=24.90@Ali; Pizza=30@Ali+Me" and "Service charge=10%; SST=6%".
export function parseItems(text) {
  return String(text || '').split(/[;\n]/).map((x) => x.trim()).filter(Boolean).map((x) => {
    const m = x.match(/^(.*?)=\s*(-?[\d.,]+)\s*@\s*(.+)$/);
    if (!m) fail(`item "${x}" should look like "Pasta=24.90@Ali" or "Pizza=30@Ali+Me"`);
    return { name: m[1].trim(), amount: m[2], who: m[3].split(/[+,&]/).map((w) => w.trim()).filter(Boolean) };
  });
}

export function parseExtras(text) {
  return String(text || '').split(/[;\n]/).map((x) => x.trim()).filter(Boolean).map((x) => {
    const m = x.match(/^(.*?)=\s*(-?[\d.,]+)\s*(%?)$/);
    if (!m) fail(`extra "${x}" should look like "Service charge=10%" or "Tip=5"`);
    return m[3] ? { name: m[1].trim(), percent: m[2] } : { name: m[1].trim(), amount: m[2] };
  });
}

function accountAmount(s, a, amount, ccy) {
  if (a.currency === ccy) return round2(amount);
  const v = convert(amount, ccy, a.currency, s.prices);
  if (v == null) fail(`no exchange rate for ${ccy}->${a.currency}`);
  return round2(v);
}

function voidTxnIds(s, refs) {
  for (const r of refs || []) {
    const t = (s.txns[r.account] || []).find((x) => x.id === r.id);
    if (t) t.voided = true;
  }
}

// ---------- operations ----------
// Every change is an "op". Ops carry their own ids, so they can be replayed on top of
// a fresher copy of the data (after someone else pushed) without creating duplicates.

function pushTxn(s, acctId, t) {
  const list = s.txns[acctId] || (s.txns[acctId] = []);
  if (list.some((x) => x.id === t.id)) return false;
  list.push(t);
  return true;
}

export function makeOp(kind, fields) {
  return { op: kind, id: uid(), created: new Date().toISOString(), ...fields };
}

export function applyOp(s, o) {
  const created = o.created || new Date().toISOString();
  switch (o.op) {
    case 'addAccount': {
      if (s.accounts.some((a) => a.id === o.id)) return s;
      const name = cleanText(o.name, 60);
      if (!name) fail('account name is required');
      if (s.accounts.some((a) => a.name.toLowerCase() === name.toLowerCase())) fail(`an account named "${name}" already exists`);
      const kind = String(o.kind || 'bank').toLowerCase();
      if (!KINDS.includes(kind)) fail(`kind must be one of ${KINDS.join(', ')}`);
      const date = checkDate(o.date || today());
      s.accounts.push({ id: o.id, name, currency: checkCurrency(o.currency), kind, opened: date, archived: false, last_checked: kind === 'savings' || kind === 'pension' ? date : null });
      s.txns[o.id] = s.txns[o.id] || [];
      const opening = checkNumber(o.opening ?? 0, 'opening balance');
      if (opening) pushTxn(s, o.id, { id: `${o.id}-open`, date, amount: round2(opening), type: 'opening', note: 'Opening balance', created });
      return s;
    }
    case 'updateAccount': {
      const a = findAccount(s, o.account);
      if (o.name != null) {
        const name = cleanText(o.name, 60);
        if (!name) fail('account name is required');
        if (s.accounts.some((x) => x !== a && x.name.toLowerCase() === name.toLowerCase())) fail(`an account named "${name}" already exists`);
        a.name = name;
      }
      if (o.kind != null) {
        if (!KINDS.includes(o.kind)) fail(`kind must be one of ${KINDS.join(', ')}`);
        a.kind = o.kind;
      }
      if (o.archived != null) a.archived = !!o.archived;
      return s;
    }
    case 'addTxn': {
      const a = findAccount(s, o.account);
      const amount = round2(checkNumber(o.amount, 'amount', { nonZero: true }));
      pushTxn(s, a.id, { id: o.id, date: checkDate(o.date || today()), amount, type: cleanText(o.type || (amount < 0 ? 'expense' : 'income'), 40).toLowerCase(), note: cleanText(o.note), created });
      return s;
    }
    case 'voidTxn': {
      const a = findAccount(s, o.account);
      const t = (s.txns[a.id] || []).find((x) => x.id === o.txn);
      if (!t) fail(`no transaction ${o.txn} in ${a.name}`);
      const ids = t.transfer ? Object.values(s.txns).flat().filter((x) => x.transfer === t.transfer) : [t];
      for (const x of ids) x.voided = true;
      return s;
    }
    case 'transfer': {
      const from = findAccount(s, o.from);
      const to = findAccount(s, o.to);
      if (from.id === to.id) fail('cannot transfer to the same account');
      const amount = round2(checkNumber(o.amount, 'amount', { positive: true }));
      let toAmount = o.to_amount != null && o.to_amount !== '' ? checkNumber(o.to_amount, 'received amount', { positive: true }) : null;
      if (toAmount == null) {
        if (from.currency === to.currency) toAmount = amount;
        else {
          toAmount = convert(amount, from.currency, to.currency, s.prices);
          if (toAmount == null) fail(`no exchange rate for ${from.currency}->${to.currency}; give the received amount`);
        }
      }
      toAmount = round2(toAmount);
      const date = checkDate(o.date || today());
      const note = cleanText(o.note) || `${from.name} -> ${to.name}`;
      pushTxn(s, from.id, { id: `${o.id}-out`, date, amount: -amount, type: 'transfer', note, transfer: o.id, counterpart: to.id, created });
      pushTxn(s, to.id, { id: `${o.id}-in`, date, amount: toAmount, type: 'transfer', note, transfer: o.id, counterpart: from.id, created });
      return s;
    }
    case 'setBalance': {
      // A balance check: records the difference as an "adjustment" and marks the account checked.
      const a = findAccount(s, o.account);
      const target = round2(checkNumber(o.balance, 'balance'));
      const date = checkDate(o.date || today());
      if (a.last_checked_op === o.id) return s;
      const diff = round2(target - balance(s, a.id));
      if (diff !== 0) pushTxn(s, a.id, { id: o.id, date, amount: diff, type: 'adjustment', note: cleanText(o.note) || `Balance check: ${target}`, created });
      a.last_checked = date;
      a.last_checked_op = o.id;
      return s;
    }
    case 'addHolding': {
      if (s.investments.holdings.some((h) => h.id === o.id)) return s;
      const kind = String(o.kind || 'stock').toLowerCase();
      if (!HOLDING_KINDS.includes(kind)) fail(`kind must be one of ${HOLDING_KINDS.join(', ')}`);
      const symbol = cleanText(o.symbol, 20).toUpperCase();
      if (kind !== 'bond' && !symbol) fail('stocks and ETFs need a ticker symbol (Yahoo format, e.g. AAPL, VUSA.L, 1155.KL)');
      const h = {
        id: o.id, kind, symbol: symbol || null,
        name: cleanText(o.name, 80) || symbol,
        currency: checkCurrency(o.currency),
        units: checkNumber(o.units, 'units', { positive: true }),
        buy_price: checkNumber(o.buy_price, 'buy price', { positive: true }),
        buy_date: checkDate(o.date || today()),
        note: cleanText(o.note),
      };
      if (kind === 'bond') {
        h.face_value = o.face_value != null && o.face_value !== '' ? checkNumber(o.face_value, 'face value', { positive: true }) : h.buy_price;
        h.coupon_rate = o.coupon_rate != null && o.coupon_rate !== '' ? checkNumber(o.coupon_rate, 'coupon rate') : 0;
        h.maturity = o.maturity ? checkDate(o.maturity, 'maturity') : null;
      }
      s.investments.holdings.push(h);
      if (o.from_account) {
        const a = findAccount(s, o.from_account);
        let cost = h.units * h.buy_price;
        if (a.currency !== h.currency) {
          cost = convert(cost, h.currency, a.currency, s.prices);
          if (cost == null) fail(`no exchange rate for ${h.currency}->${a.currency}`);
        }
        pushTxn(s, a.id, { id: `${o.id}-buy`, date: h.buy_date, amount: -round2(cost), type: 'investment', note: `Bought ${h.units} ${h.symbol || h.name}`, created });
      }
      return s;
    }
    case 'updateHolding': {
      const h = findHolding(s, o.holding);
      if (o.manual_price !== undefined) {
        h.manual_price = o.manual_price === null || o.manual_price === '' ? null : checkNumber(o.manual_price, 'price', { positive: true });
        h.manual_price_date = h.manual_price == null ? null : checkDate(o.date || today());
      }
      if (o.name != null) h.name = cleanText(o.name, 80) || h.name;
      if (o.symbol != null) h.symbol = cleanText(o.symbol, 20).toUpperCase() || h.symbol;
      if (o.note != null) h.note = cleanText(o.note);
      return s;
    }
    case 'sellHolding': {
      const h = findHolding(s, o.holding);
      h.sales = h.sales || [];
      if (h.sales.some((x) => x.id === o.id)) return s;
      const units = checkNumber(o.units, 'units', { positive: true });
      if (units > h.units + 1e-9) fail(`only ${h.units} units held`);
      const price = checkNumber(o.price, 'sell price', { positive: true });
      const date = checkDate(o.date || today());
      h.units = Math.round((h.units - units) * 1e8) / 1e8;
      h.sales.push({ id: o.id, date, units, price });
      if (o.to_account) {
        const a = findAccount(s, o.to_account);
        let proceeds = units * price;
        if (a.currency !== h.currency) {
          proceeds = convert(proceeds, h.currency, a.currency, s.prices);
          if (proceeds == null) fail(`no exchange rate for ${h.currency}->${a.currency}`);
        }
        pushTxn(s, a.id, { id: `${o.id}-sell`, date, amount: round2(proceeds), type: 'investment', note: `Sold ${units} ${h.symbol || h.name}`, created });
      }
      return s;
    }
    case 'addPerson': {
      const name = cleanText(o.name, 60);
      if (!name) fail('name is required');
      if (isMe(name)) fail('"Me" is reserved for your own share');
      if (s.splits.people.some((p) => p.id === o.id)) return s;
      if (s.splits.people.some((p) => sameName(p.name, name))) fail(`"${name}" already exists`);
      s.splits.people.push({ id: o.id, name, last_reminded: null });
      return s;
    }
    case 'addBill': {
      if (s.splits.bills.some((b) => b.id === o.id)) return s;
      const title = cleanText(o.title, 80);
      if (!title) fail('give the bill a name, e.g. "Dinner at Nando\'s"');
      const currency = checkCurrency(o.currency);
      const date = checkDate(o.date || today());
      const rawItems = typeof o.items === 'string' ? parseItems(o.items) : o.items || [];
      if (!rawItems.length) fail('add at least one item');
      let n = 0;
      const items = rawItems.map((it, i) => {
        const who = [...new Set((Array.isArray(it.who) ? it.who : String(it.who || '').split(/[+,&]/)).map((w) => String(w).trim()).filter(Boolean))];
        if (!who.length) fail(`item ${i + 1} (${it.name || 'no name'}) is not assigned to anyone`);
        return {
          name: cleanText(it.name, 80) || `Item ${i + 1}`,
          amount: round2(checkNumber(it.amount, `amount of ${it.name || `item ${i + 1}`}`, { nonZero: true })),
          who: who.map((w) => personFor(s, w, `${o.id}-p${n++}`)),
        };
      });
      const rawExtras = typeof o.extras === 'string' ? parseExtras(o.extras) : o.extras || [];
      const extras = rawExtras.filter((x) => x && (x.amount !== '' && x.amount != null || x.percent !== '' && x.percent != null)).map((x) => {
        const name = cleanText(x.name, 60) || 'Extra';
        return x.percent != null && x.percent !== '' ? { name, percent: checkNumber(x.percent, `${name} %`) } : { name, amount: round2(checkNumber(x.amount, name)) };
      });
      const calc = splitBill({ items, extras });
      if (calc.subtotal <= 0) fail('the items must add up to more than 0');
      const bill = {
        id: o.id, date, title, currency, items, extras: calc.extras, subtotal: calc.subtotal, total: calc.total,
        shares: calc.shares.map(({ lines, ...x }) => ({ ...x, lines })), note: cleanText(o.note), txns: [], created,
      };
      if (o.account) {
        const a = findAccount(s, o.account);
        const mine = calc.shares.find((x) => x.who === ME)?.total || 0;
        const lent = round2(calc.total - mine);
        if (mine) { const t = { id: `${o.id}-me`, date, amount: -accountAmount(s, a, mine, currency), type: cleanText(o.type || 'food', 40).toLowerCase(), note: `${title} (my share)`, bill: o.id, created }; pushTxn(s, a.id, t); bill.txns.push({ account: a.id, id: t.id }); }
        if (lent) { const t = { id: `${o.id}-lent`, date, amount: -accountAmount(s, a, lent, currency), type: 'lent', note: `${title} (paid for others)`, bill: o.id, created }; pushTxn(s, a.id, t); bill.txns.push({ account: a.id, id: t.id }); }
      }
      s.splits.bills.push(bill);
      return s;
    }
    case 'addOwed': {
      // Money someone owed you before these records started (or from anything that isn't a bill).
      if (s.splits.owed.some((x) => x.id === o.id)) return s;
      const person = personFor(s, o.person, `${o.id}-p`);
      if (person === ME) fail('pick who owes you');
      s.splits.owed.push({ id: o.id, person, date: checkDate(o.date || today()), amount: round2(checkNumber(o.amount, 'amount', { positive: true })), currency: checkCurrency(o.currency), note: cleanText(o.note), created });
      return s;
    }
    case 'addPayment': {
      if (s.splits.payments.some((x) => x.id === o.id)) return s;
      const p = findPerson(s, o.person);
      const pay = { id: o.id, person: p.id, date: checkDate(o.date || today()), amount: round2(checkNumber(o.amount, 'amount', { positive: true })), currency: checkCurrency(o.currency), note: cleanText(o.note), txns: [], created };
      if (o.account) {
        const a = findAccount(s, o.account);
        const t = { id: `${o.id}-in`, date: pay.date, amount: accountAmount(s, a, pay.amount, pay.currency), type: 'repaid', note: `${p.name} paid me back${pay.note ? ` (${pay.note})` : ''}`, payment: o.id, created };
        pushTxn(s, a.id, t);
        pay.txns.push({ account: a.id, id: t.id });
      }
      s.splits.payments.push(pay);
      return s;
    }
    case 'voidSplit': {
      // kind: bill | owed | payment. Also voids the bank transactions it created.
      const list = { bill: s.splits.bills, owed: s.splits.owed, payment: s.splits.payments }[o.kind];
      if (!list) fail('kind must be bill, owed or payment');
      const x = list.find((y) => y.id === o.ref);
      if (!x) fail(`no ${o.kind} ${o.ref}`);
      x.voided = true;
      voidTxnIds(s, x.txns);
      return s;
    }
    case 'markReminded': {
      const p = findPerson(s, o.person);
      p.last_reminded = checkDate(o.date || today());
      return s;
    }
    default:
      fail(`unknown operation "${o.op}"`);
  }
}

const personRefName = (s, ref) => s.splits?.people.find((p) => p.id === ref || sameName(p.name, String(ref)))?.name || ref;

export function describeOp(o, s = null) {
  // With state given, account/holding ids are shown as names.
  const n = (ref) => {
    if (!s || !ref) return ref;
    const a = s.accounts.find((x) => x.id === ref);
    if (a) return a.name;
    const h = s.investments.holdings.find((x) => x.id === ref);
    return h ? h.symbol || h.name : ref;
  };
  o = { ...o, account: n(o.account), from: n(o.from), to: n(o.to), holding: n(o.holding) };
  switch (o.op) {
    case 'addAccount': return `Add account ${o.name}`;
    case 'updateAccount': return `Update account ${o.account}`;
    case 'addTxn': return `${o.amount} ${o.type || ''} on ${o.account}${o.note ? ` (${o.note})` : ''}`.replace(/\s+/g, ' ');
    case 'voidTxn': return `Void transaction ${o.txn}`;
    case 'transfer': return `Transfer ${o.amount} ${o.from} -> ${o.to}`;
    case 'setBalance': return `Balance check ${o.account} = ${o.balance}`;
    case 'addHolding': return `Add holding ${o.symbol || o.name}`;
    case 'updateHolding': return `Update holding ${o.holding}`;
    case 'sellHolding': return `Sell ${o.units} ${o.holding}`;
    case 'addPerson': return `Add person ${o.name}`;
    case 'addBill': return `Split bill ${o.title}${o.currency ? ` (${o.currency})` : ''}`;
    case 'addOwed': return `${o.person} owes ${o.amount} ${o.currency || ''} from before`.trim();
    case 'addPayment': return `${s ? personRefName(s, o.person) : o.person} paid back ${o.amount} ${o.currency || ''}`.trim();
    case 'voidSplit': return `Remove ${o.kind} ${o.ref}`;
    case 'markReminded': return `Reminded ${s ? personRefName(s, o.person) : o.person}`;
    default: return o.op;
  }
}

// ---------- prices ----------

export function currenciesInUse(s) {
  const set = new Set(DISPLAY_CURRENCIES);
  for (const a of s.accounts) set.add(a.currency);
  for (const h of s.investments.holdings) set.add(h.currency);
  return [...set];
}

export function snapshot(s, date = today()) {
  const row = { date };
  for (const c of DISPLAY_CURRENCIES) {
    const nw = netWorth(s, c);
    row[c] = nw.missingFx.length ? null : nw.total; // never record a total that silently skips accounts
  }
  const i = s.history.findIndex((h) => h.date === date);
  if (i >= 0) s.history[i] = row; else s.history.push(row);
  s.history.sort((a, b) => a.date.localeCompare(b.date));
  return row;
}
