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

export function emptyState() {
  return {
    accounts: [],
    txns: {},
    investments: { holdings: [] },
    prices: { updated: null, fx: { base: 'USD', date: null, rates: { USD: 1 } }, quotes: {} },
    history: [],
  };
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

const FLOW_EXCLUDE = new Set(['transfer', 'opening', 'adjustment', 'investment']);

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
    default:
      fail(`unknown operation "${o.op}"`);
  }
}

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
