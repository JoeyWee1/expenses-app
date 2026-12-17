import * as core from './core.js';
import { GitHubStore } from './github.js';

// ---------- local storage ----------

const LS = { settings: 'exp.settings', cache: 'exp.cache', pending: 'exp.pending' };
const loadLS = (k, d) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } };
const saveLS = (k, v) => localStorage.setItem(k, JSON.stringify(v));

let settings = Object.assign({ owner: '', repo: 'expenses-data', branch: 'main', token: '', ccy: 'GBP' }, loadLS(LS.settings, {}));
let remote = loadLS(LS.cache, null);       // { sha, files } as last seen on GitHub
let pending = loadLS(LS.pending, []);      // ops not yet committed
let state = core.emptyState();
let view = { tab: 'dashboard', account: null };
let sync = { busy: false, error: null, last: 0, timer: null };
const charts = [];

const configured = () => settings.owner && settings.repo && settings.token;
const store = () => new GitHubStore(settings);

// ---------- state ----------

function rebuild() {
  const s = remote ? core.stateFromFiles(remote.files) : core.emptyState();
  const kept = [];
  for (const o of pending) {
    try { core.applyOp(s, o); kept.push(o); } catch (e) { toast(`Dropped "${core.describeOp(o)}": ${e.message}`, true); }
  }
  if (kept.length !== pending.length) { pending = kept; saveLS(LS.pending, pending); }
  state = s;
}

// Validate an op against the current data, then queue it and save soon.
function act(o) {
  core.applyOp(core.cloneState(state), o); // throws a readable error if invalid
  pending.push(o);
  saveLS(LS.pending, pending);
  rebuild();
  render();
  scheduleSync(800);
}

// ---------- sync with GitHub ----------

function scheduleSync(ms = 1500) {
  clearTimeout(sync.timer);
  sync.timer = setTimeout(doSync, ms);
}

async function doSync() {
  if (!configured()) { renderStatus(); return; }
  if (sync.busy) { scheduleSync(); return; }
  sync.busy = true; sync.error = null; renderStatus();
  try {
    const gh = store();
    for (let attempt = 0; attempt < 5; attempt++) {
      const fresh = await gh.load();
      remote = fresh;
      const sending = pending.slice();
      if (!sending.length) break;
      const s = core.stateFromFiles(fresh.files);
      const applied = [];
      for (const o of sending) {
        try { core.applyOp(s, o); applied.push(o); } catch (e) { toast(`Dropped "${core.describeOp(o)}": ${e.message}`, true); }
      }
      const changes = core.changedFiles(fresh.files, core.filesFromState(s));
      if (Object.keys(changes).length) {
        const msg = applied.length === 1 ? `${core.describeOp(applied[0], s)} (via app)` : `${applied.length} changes (via app)\n\n${applied.map((o) => core.describeOp(o, s)).join('\n')}`;
        try {
          const sha = await gh.commit(fresh.sha, changes, msg);
          remote = { sha, files: { ...fresh.files, ...changes } };
        } catch (e) {
          if (e.conflict) continue; // someone else saved first: reload and replay
          throw e;
        }
      }
      pending = pending.filter((o) => !sending.includes(o));
      break;
    }
    saveLS(LS.cache, remote);
    saveLS(LS.pending, pending);
    sync.last = Date.now();
  } catch (e) {
    sync.error = navigator.onLine === false ? 'Offline' : e.message;
    if (e.status === 401) sync.error = 'Token rejected (401). Check Settings.';
    if (e.status === 404) sync.error = 'Repo or branch not found (404). Check Settings and token access.';
  } finally {
    sync.busy = false;
    rebuild();
    render();
    if (pending.length && !sync.error) scheduleSync();
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && pending.length) doSync();
  if (document.visibilityState === 'visible' && Date.now() - sync.last > 30000) doSync();
});
window.addEventListener('online', () => doSync());
window.addEventListener('beforeunload', (e) => { if (pending.length) { doSync(); e.preventDefault(); } });

// ---------- formatting ----------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function money(v, ccy, { sign = false } = {}) {
  if (v == null) return '–';
  let s;
  try { s = new Intl.NumberFormat(undefined, { style: 'currency', currency: ccy, currencyDisplay: 'narrowSymbol' }).format(Math.abs(v)); }
  catch { s = `${ccy} ${Math.abs(v).toFixed(2)}`; }
  const neg = v < 0 ? '−' : sign && v > 0 ? '+' : '';
  return neg + s;
}
const pct = (v) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}%`;
const monthLabel = (k) => new Date(`${k}-01T00:00:00`).toLocaleDateString(undefined, { month: 'short', year: '2-digit' });
const accountName = (id) => state.accounts.find((a) => a.id === id)?.name || '?';

// ---------- render ----------

const $ = (sel) => document.querySelector(sel);

function renderStatus() {
  const el = $('#status');
  let cls = 'ok', text = 'Saved';
  if (!configured()) { cls = 'warn'; text = 'Not connected'; }
  else if (sync.busy) { cls = 'busy'; text = pending.length ? 'Saving…' : 'Loading…'; }
  else if (sync.error) { cls = 'err'; text = pending.length ? `${pending.length} unsaved · ${sync.error}` : sync.error; }
  else if (pending.length) { cls = 'busy'; text = `${pending.length} unsaved`; }
  el.className = `status ${cls}`;
  el.textContent = text;
  el.title = sync.error || '';
}

function render() {
  renderStatus();
  for (const b of document.querySelectorAll('nav [data-tab]')) b.classList.toggle('active', b.dataset.tab === view.tab);
  while (charts.length) charts.pop().destroy();
  const main = $('#main');
  if (!configured() && view.tab !== 'settings') {
    main.innerHTML = `<section class="card empty"><h2>Connect your data repo</h2><p>Open <b>Settings</b> and enter your GitHub username, the private data repo name, and an access token.</p><button class="primary" data-action="tab" data-tab="settings">Open settings</button></section>`;
    return;
  }
  if (view.tab === 'dashboard') renderDashboard(main);
  else if (view.tab === 'accounts') view.account ? renderAccount(main) : renderAccounts(main);
  else if (view.tab === 'investments') renderInvestments(main);
  else if (view.tab === 'owed') renderOwed(main);
  else renderSettings(main);
}

function ccyToggle() {
  return `<div class="seg" role="group" aria-label="Display currency">${core.DISPLAY_CURRENCIES.map((c) => `<button data-action="ccy" data-ccy="${c}" class="${settings.ccy === c ? 'active' : ''}">${c}</button>`).join('')}</div>`;
}

function renderDashboard(main) {
  const ccy = settings.ccy;
  const totals = core.DISPLAY_CURRENCIES.map((c) => core.netWorth(state, c));
  const cur = totals.find((t) => t.currency === ccy);
  const due = core.savingsDue(state);
  const pensionDue = core.pensionDue(state);
  const month = core.today().slice(0, 7);
  const byType = core.spendingByType(state, ccy, month);
  const recent = state.accounts.flatMap((a) => core.liveTxns(state, a.id).map((t) => ({ ...t, acct: a }))).sort((x, y) => y.date.localeCompare(x.date) || (y.created || '').localeCompare(x.created || '')).slice(0, 8);

  main.innerHTML = `
    ${due.length ? `<section class="card banner"><b>Monthly savings check:</b> ${due.map((a) => `<button class="link" data-action="setBalance" data-id="${a.id}">${esc(a.name)}</button>`).join(', ')} ${due.length === 1 ? 'has' : 'have'} not been checked for 30+ days.</section>` : ''}
    ${owedBanner()}
    ${pensionDue.length ? `<section class="card banner"><b>Monthly pension update:</b> enter the current value of ${pensionDue.map((a) => `<button class="link" data-action="setBalance" data-id="${a.id}">${esc(a.name)}</button>`).join(', ')}.</section>` : ''}
    ${cur.missingFx.length ? `<section class="card banner warn">No exchange rate yet for ${cur.missingFx.join(', ')}, so those balances are left out of totals. Run the "Daily prices" Action once to fetch rates.</section>` : ''}
    <section class="tiles">
      ${totals.map((t) => `<div class="tile ${t.currency === ccy ? 'sel' : ''}"><div class="label">Net worth · ${t.currency}</div><div class="hero">${money(t.total, t.currency)}</div><div class="sub">Cash ${money(t.cash, t.currency)} · Investments ${money(t.investments, t.currency)}${t.pension ? ` · Pension ${money(t.pension, t.currency)}` : ''}</div></div>`).join('')}
    </section>
    <div class="row between"><h2>Trends</h2>${ccyToggle()}</div>
    <section class="grid">
      <div class="card"><h3>Net worth over time</h3>${state.history.filter((h) => h[ccy] != null).length >= 2 ? '<div class="chart"><canvas id="c-nw"></canvas></div>' : '<p class="muted">This fills in day by day once the daily prices Action is running.</p>'}</div>
      <div class="card"><h3>Account balances, month end</h3><div class="chart"><canvas id="c-bal"></canvas></div></div>
      <div class="card"><h3>Income and spending per month</h3><div class="chart"><canvas id="c-flow"></canvas></div></div>
      <div class="card"><h3>Spending this month by type</h3>${byType.length ? `<div class="chart" style="height:${Math.max(120, byType.length * 34 + 40)}px"><canvas id="c-type"></canvas></div>` : '<p class="muted">No spending recorded this month.</p>'}</div>
    </section>
    <section class="card"><div class="row between"><h3>Recent transactions</h3><button data-action="addTxn">Add</button></div>
      ${txnTable(recent, true)}
    </section>
    <p class="muted small">Values in ${ccy} use today's exchange rates. Prices updated ${state.prices.updated ? new Date(state.prices.updated).toLocaleString() : 'never'}.</p>`;

  const pal = palette();
  const hist = state.history.filter((h) => h[ccy] != null);
  if (hist.length >= 2) {
    lineChart('c-nw', hist.map((h) => h.date), [{ label: `Net worth (${ccy})`, data: hist.map((h) => h[ccy]), color: pal.series[0] }], ccy, false);
  }
  const series = core.balanceSeries(state, ccy).slice(0, 8);
  const months = core.lastMonths(12);
  lineChart('c-bal', months.map(monthLabel), series.map((s, i) => ({ label: s.name, data: s.points.map((p) => p.value), color: pal.series[i] })), ccy, series.length > 1);
  const flows = core.monthlyFlows(state, ccy);
  barChart('c-flow', flows.map((f) => monthLabel(f.month)), [
    { label: 'Income', data: flows.map((f) => f.income), color: pal.series[0] },
    { label: 'Spending', data: flows.map((f) => f.spending), color: pal.series[1] },
  ], ccy, true);
  if (byType.length) barChart('c-type', byType.map((r) => r[0]), [{ label: `Spending (${ccy})`, data: byType.map((r) => r[1]), color: pal.series[1] }], ccy, false, true);
}

function txnTable(list, showAccount) {
  if (!list.length) return '<p class="muted">No transactions yet.</p>';
  return `<table class="txns"><tbody>${list.map((t) => `
    <tr>
      <td class="date">${esc(t.date)}</td>
      <td><div>${esc(t.note || t.type)}</div><div class="muted small">${esc(t.type)}${showAccount ? ` · ${esc(t.acct.name)}` : ''}${t.transfer ? ` · ${t.amount < 0 ? 'to' : 'from'} ${esc(accountName(t.counterpart))}` : ''}</div></td>
      <td class="num ${t.amount < 0 ? 'neg' : 'pos'}">${money(t.amount, (t.acct || state.accounts.find((a) => (state.txns[a.id] || []).includes(t)))?.currency || 'USD', { sign: true })}</td>
      ${showAccount ? '' : `<td class="act"><button class="icon" title="Void" aria-label="Void transaction" data-action="void" data-txn="${esc(t.id)}">✕</button></td>`}
    </tr>`).join('')}</tbody></table>`;
}

function renderAccounts(main) {
  const ccy = settings.ccy;
  const groups = { bank: 'Bank', savings: 'Savings', cash: 'Cash', pension: 'Pension (locked, not counted as cash)' };
  const active = state.accounts.filter((a) => !a.archived);
  const archived = state.accounts.filter((a) => a.archived);
  main.innerHTML = `
    <div class="row between"><h2>Accounts</h2><div class="row">${ccyToggle()}<button class="primary" data-action="addAccount">New account</button></div></div>
    ${!active.length ? '<section class="card empty"><p>No accounts yet. Add your first one.</p></section>' : ''}
    ${Object.entries(groups).map(([k, label]) => {
      const list = active.filter((a) => a.kind === k);
      if (!list.length) return '';
      return `<h3>${label}</h3><section class="acct-list">${list.map((a) => {
        const b = core.balance(state, a.id);
        const conv = a.currency === ccy ? null : core.convert(b, a.currency, ccy, state.prices);
        const due = core.savingsDue(state).includes(a) || core.pensionDue(state).includes(a);
        return `<button class="card acct" data-action="openAccount" data-id="${a.id}">
          <div class="row between"><span class="name">${esc(a.name)}</span><span class="badge">${a.currency}</span></div>
          <div class="hero">${money(b, a.currency)}</div>
          <div class="muted small">${conv != null ? `≈ ${money(conv, ccy)}` : '&nbsp;'}${due ? ` · <span class="due">${a.kind === 'pension' ? 'update due' : 'check due'}</span>` : ''}</div>
        </button>`;
      }).join('')}</section>`;
    }).join('')}
    ${archived.length ? `<details><summary>Archived (${archived.length})</summary>${archived.map((a) => `<button class="link" data-action="openAccount" data-id="${a.id}">${esc(a.name)}</button>`).join(' · ')}</details>` : ''}`;
}

function renderAccount(main) {
  const a = state.accounts.find((x) => x.id === view.account);
  if (!a) { view.account = null; return renderAccounts(main); }
  const list = core.liveTxns(state, a.id).map((t) => ({ ...t, acct: a })).sort((x, y) => y.date.localeCompare(x.date) || (y.created || '').localeCompare(x.created || ''));
  const months = core.lastMonths(12);
  main.innerHTML = `
    <button class="link" data-action="back">← Accounts</button>
    <div class="row between"><div><h2>${esc(a.name)}</h2><div class="muted">${a.kind} · ${a.currency}${a.kind === 'savings' ? ` · last checked ${esc(a.last_checked || 'never')}` : ''}${a.kind === 'pension' ? ` · value last updated ${esc(a.last_checked || 'never')}` : ''}</div></div>
      <div class="hero">${money(core.balance(state, a.id), a.currency)}</div></div>
    <div class="row wrap">
      <button ${a.kind === 'pension' ? '' : 'class="primary" '}data-action="addTxn" data-id="${a.id}">Add transaction</button>
      <button data-action="transfer" data-id="${a.id}">Transfer</button>
      <button ${a.kind === 'pension' ? 'class="primary" ' : ''}data-action="setBalance" data-id="${a.id}">${a.kind === 'pension' ? 'Update value' : 'Update balance'}</button>
      <button data-action="editAccount" data-id="${a.id}">Edit</button>
    </div>
    <section class="card"><h3>Balance, month end</h3><div class="chart"><canvas id="c-acct"></canvas></div></section>
    <section class="card">${txnTableAccount(list)}</section>`;
  lineChart('c-acct', months.map(monthLabel), [{ label: a.name, data: months.map((k) => { const [y, m] = k.split('-').map(Number); return core.balance(state, a.id, new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)); }), color: palette().series[0] }], a.currency, false);
}

function txnTableAccount(list) { return txnTable(list, false); }

function renderInvestments(main) {
  const ccy = settings.ccy;
  const nw = core.netWorth(state, ccy);
  const hs = state.investments.holdings.filter((h) => h.units > 0);
  const sold = state.investments.holdings.filter((h) => !(h.units > 0));
  const costTotal = hs.reduce((t, h) => t + (core.convert(h.units * h.buy_price, h.currency, ccy, state.prices) || 0), 0);
  main.innerHTML = `
    <div class="row between"><h2>Investments</h2><div class="row">${ccyToggle()}<button class="primary" data-action="addHolding">Add holding</button></div></div>
    <section class="tiles">
      <div class="tile sel"><div class="label">Value · ${ccy}</div><div class="hero">${money(nw.investments, ccy)}</div><div class="sub">Cost ${money(costTotal, ccy)} · ${money(nw.investments - costTotal, ccy, { sign: true })} ${costTotal ? `(${pct((nw.investments - costTotal) / costTotal * 100)})` : ''}</div></div>
    </section>
    <section class="card scroll">
      ${hs.length ? `<table class="holdings"><thead><tr><th>Holding</th><th class="num">Units</th><th class="num">Bought at</th><th class="num">Now</th><th class="num">Value</th><th class="num">Gain</th><th></th></tr></thead><tbody>
      ${hs.map((h) => {
        const v = core.holdingValue(h, state.prices);
        return `<tr>
          <td><div>${esc(h.name || h.symbol)}</div><div class="muted small">${h.kind.toUpperCase()}${h.symbol && h.symbol !== h.name ? ` · ${esc(h.symbol)}` : ''}${h.kind === 'bond' && h.maturity ? ` · matures ${esc(h.maturity)}` : ''}${h.kind === 'bond' && h.coupon_rate ? ` · ${h.coupon_rate}% (${money(v.annualCoupon, h.currency)}/yr)` : ''}</div></td>
          <td class="num">${h.units}</td>
          <td class="num">${money(h.buy_price, h.currency)}</td>
          <td class="num">${money(v.price, h.currency)}${v.live ? '' : ` <span class="muted small" title="${h.manual_price != null ? 'Manual price' : 'No live price yet, using buy price'}">${h.manual_price != null ? 'manual' : 'no quote'}</span>`}</td>
          <td class="num">${money(v.value, h.currency)}</td>
          <td class="num ${v.gain < 0 ? 'neg' : 'pos'}">${money(v.gain, h.currency, { sign: true })}<div class="small">${pct(v.gainPct)}</div></td>
          <td class="act"><button data-action="setPrice" data-id="${h.id}">Price</button> <button data-action="sell" data-id="${h.id}">Sell</button></td>
        </tr>`;
      }).join('')}</tbody></table>` : '<p class="muted">No holdings yet.</p>'}
    </section>
    ${sold.length ? `<p class="muted small">Fully sold: ${sold.map((h) => esc(h.symbol || h.name)).join(', ')}</p>` : ''}
    <p class="muted small">Stock and ETF prices come from the daily Action (Yahoo Finance symbols, e.g. AAPL, VUSA.L, 1155.KL). Bonds use your manual price, or the buy price until you set one.</p>`;
}

function renderSettings(main) {
  main.innerHTML = `
    <h2>Settings</h2>
    <form class="card form" id="settings-form">
      <label>GitHub username<input name="owner" value="${esc(settings.owner)}" required autocomplete="off" autocapitalize="off"></label>
      <label>Data repo name<input name="repo" value="${esc(settings.repo)}" required autocomplete="off" autocapitalize="off"></label>
      <label>Branch<input name="branch" value="${esc(settings.branch)}" required autocapitalize="off"></label>
      <label>Access token<input name="token" type="password" value="${esc(settings.token)}" required autocomplete="off" placeholder="github_pat_…"></label>
      <p class="muted small">Use a fine-grained token limited to the data repo with Contents: Read and write. It is stored only in this browser.</p>
      <div class="row"><button class="primary" type="submit">Save and connect</button></div>
    </form>
    <section class="card">
      <h3>Sync</h3>
      <p class="muted">${pending.length ? `${pending.length} change(s) waiting to be saved.` : 'Everything is saved.'} ${sync.error ? `Last error: ${esc(sync.error)}` : ''}</p>
      <div class="row wrap">
        <button data-action="pull">Sync now</button>
        <button data-action="export">Download backup</button>
        ${pending.length ? '<button class="danger" data-action="discard">Discard unsaved changes</button>' : ''}
      </div>
      ${pending.length ? `<ul class="small">${pending.map((o) => `<li>${esc(core.describeOp(o, state))}</li>`).join('')}</ul>` : ''}
    </section>`;
  $('#settings-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    settings = { ...settings, owner: f.get('owner').trim(), repo: f.get('repo').trim(), branch: f.get('branch').trim() || 'main', token: f.get('token').trim() };
    saveLS(LS.settings, settings);
    remote = null; saveLS(LS.cache, null);
    rebuild();
    toast('Connecting…');
    doSync().then(() => { if (!sync.error) { toast('Connected'); view.tab = 'dashboard'; render(); } });
  });
}

// ---------- money owed (bill splitting) ----------

const fmtDate = (d) => (d ? new Date(`${d}T00:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.slice(0, 4) === core.today().slice(0, 4) ? undefined : 'numeric' }) : '');
const daysAgo = (d) => Math.round((Date.parse(core.today()) - Date.parse(d)) / 86400000);
const agoText = (d) => { const n = daysAgo(d); return n <= 0 ? 'today' : n === 1 ? 'yesterday' : `${n} days ago`; };

function owedLine(c) {
  return c.outstanding > 0 ? `owes you <b>${money(c.outstanding, c.currency)}</b>` : `you owe them <b>${money(-c.outstanding, c.currency)}</b>`;
}

function owedBanner() {
  const due = core.owedDue(state);
  if (!due.length) return '';
  return `<section class="card banner"><b>Time to chase money owed:</b> ${due.map((r) => {
    const c = r.outstanding.filter((x) => x.outstanding > 0);
    return `<button class="link" data-action="remind" data-id="${r.person.id}">${esc(r.person.name)}</button> (${c.map((x) => money(x.outstanding, x.currency)).join(' + ')}, since ${fmtDate(c.map((x) => x.oldest).sort()[0])})`;
  }).join(', ')}.</section>`;
}

function renderOwed(main) {
  const rows = core.owedSummary(state);
  const open = rows.filter((r) => r.outstanding.length);
  const settled = rows.filter((r) => !r.outstanding.length);
  const totals = {};
  for (const r of open) for (const c of r.outstanding) if (c.outstanding > 0) totals[c.currency] = core.round2((totals[c.currency] || 0) + c.outstanding);
  const bills = state.splits.bills.filter((b) => !b.voided).sort((a, b) => b.date.localeCompare(a.date) || (b.created || '').localeCompare(a.created || ''));
  const pname = (id) => esc(core.personName(state, id));

  const personCard = (r) => `
    <div class="card person">
      <div class="row between"><span class="name">${esc(r.person.name)}</span>
        <span class="row">${r.outstanding.some((x) => x.outstanding > 0) ? `<button class="primary" data-action="remind" data-id="${r.person.id}">Remind</button>` : ''}<button data-action="addPayment" data-id="${r.person.id}">Paid back</button></span></div>
      ${r.outstanding.map((c) => `<div>${owedLine(c)}${c.oldest && c.outstanding > 0 ? ` <span class="muted small">· oldest ${fmtDate(c.oldest)} (${agoText(c.oldest)})</span>` : ''}</div>`).join('')}
      <div class="muted small">${r.person.last_reminded ? `Last reminded ${fmtDate(r.person.last_reminded)}` : 'Not reminded yet'}</div>
      ${personDetails(r)}
    </div>`;

  main.innerHTML = `
    <div class="row between"><h2>Money owed</h2><div class="row wrap0"><button class="primary" data-action="splitBill">Split a bill</button><button data-action="addOwed">Add earlier debt</button></div></div>
    ${owedBanner()}
    <section class="tiles">${Object.keys(totals).length ? Object.entries(totals).map(([c, v]) => `<div class="tile sel"><div class="label">Owed to you · ${c}</div><div class="hero">${money(v, c)}</div></div>`).join('') : '<div class="tile"><div class="label">Owed to you</div><div class="hero">Nothing</div><div class="sub">Everyone is settled up.</div></div>'}</section>
    ${open.length ? `<h3>Outstanding</h3><section class="acct-list">${open.map(personCard).join('')}</section>` : ''}
    ${!rows.length ? '<section class="card empty"><p>Paid for a group? Use <b>Split a bill</b> to itemise it and see who owes what. Use <b>Add earlier debt</b> for money people owed you before you started using this.</p></section>' : ''}
    ${settled.length ? `<details><summary>Settled up (${settled.length})</summary><section class="acct-list">${settled.map(personCard).join('')}</section></details>` : ''}
    ${bills.length ? `<h3>Bills</h3><section class="card">${bills.map((b) => `
      <details class="bill"><summary><span class="date">${fmtDate(b.date)}</span> <b>${esc(b.title)}</b> <span class="num">${money(b.total, b.currency)}</span>
        <span class="muted small">· ${b.shares.filter((x) => x.who !== core.ME).map((x) => pname(x.who)).join(', ')}</span></summary>
        <table class="txns"><thead><tr><th>Item</th><th>Who</th><th class="num">Amount</th></tr></thead><tbody>
          ${b.items.map((it) => `<tr><td>${esc(it.name)}</td><td>${it.who.map(pname).join(', ')}</td><td class="num">${money(it.amount, b.currency)}</td></tr>`).join('')}
          <tr><td colspan="2" class="muted">Subtotal</td><td class="num">${money(b.subtotal, b.currency)}</td></tr>
          ${b.extras.map((x) => `<tr><td colspan="2" class="muted">${esc(x.name)}${x.percent != null ? ` (${x.percent}%)` : ''}</td><td class="num">${money(x.amount, b.currency)}</td></tr>`).join('')}
          <tr><td colspan="2"><b>Total</b></td><td class="num"><b>${money(b.total, b.currency)}</b></td></tr>
        </tbody></table>
        <h4>Each person's share</h4>
        <table class="txns"><tbody>${b.shares.map((x) => `<tr><td>${pname(x.who)}</td><td class="muted small">items ${money(x.items, b.currency)} + extras ${money(x.extras, b.currency)}</td><td class="num">${money(x.total, b.currency)}</td></tr>`).join('')}</tbody></table>
        ${b.txns?.length ? `<p class="muted small">Paid from ${esc(accountName(b.txns[0].account))}: your share as spending, the rest as "lent".</p>` : ''}
        <div class="row end"><button data-action="editBill" data-id="${b.id}">Edit</button><button class="danger" data-action="voidBill" data-id="${b.id}">Remove</button></div>
      </details>`).join('')}</section>` : ''}
    <p class="muted small">Service charge, tax and other extras are shared in proportion to what each person had. Payments are matched to the oldest debt first. Reminders show on the Overview when money has been owed for ${core.OWED_REMIND_DAYS}+ days, and again every ${core.OWED_REMIND_EVERY_DAYS} days until it is paid.</p>`;
}

function personDetails(r) {
  const all = Object.values(r.byCcy);
  if (!all.length) return '';
  const rowsD = all.flatMap((c) => c.items.map((d) => ({ ...d, c: c.currency }))).sort((a, b) => b.date.localeCompare(a.date));
  const rowsP = all.flatMap((c) => c.payments.map((p) => ({ ...p, c: c.currency }))).sort((a, b) => b.date.localeCompare(a.date));
  return `<details><summary class="small">History</summary><table class="txns"><tbody>
    ${rowsD.map((d) => `<tr><td class="date">${fmtDate(d.date)}</td><td>${esc(d.label)}<div class="muted small">${d.kind === 'owed' ? 'earlier debt' : 'bill'}${d.remaining <= 0.004 ? ' · paid' : d.remaining < d.amount ? ` · ${money(d.remaining, d.c)} left` : ''}</div></td><td class="num">${money(d.amount, d.c)}</td>
      <td class="act">${d.kind === 'owed' ? `<button class="icon" title="Remove" aria-label="Remove earlier debt" data-action="voidOwed" data-id="${d.ref}">✕</button>` : ''}</td></tr>`).join('')}
    ${rowsP.map((p) => `<tr><td class="date">${fmtDate(p.date)}</td><td>Paid you back${p.note ? ` · ${esc(p.note)}` : ''}</td><td class="num pos">${money(-p.amount, p.c)}</td>
      <td class="act"><button class="icon" title="Remove" aria-label="Remove payment" data-action="voidPayment" data-id="${p.id}">✕</button></td></tr>`).join('')}
  </tbody></table></details>`;
}

// The split-a-bill form. Kept in a model so rows can be added and removed without losing input.
function openBillForm(existing = null) {
  const people = state.splits.people;
  const accts = accountOptions();
  const m = existing ? {
    title: existing.title, date: existing.date, currency: existing.currency, note: existing.note || '',
    account: existing.txns?.[0]?.account || '', type: (existing.txns || []).map((r) => (state.txns[r.account] || []).find((t) => t.id === r.id)).find((t) => t && t.type !== 'lent')?.type || 'food',
    on: [...new Set(existing.items.flatMap((it) => it.who).filter((w) => w !== core.ME))],
    items: existing.items.map((it) => ({ name: it.name, amount: String(it.amount), who: [...it.who] })),
    extras: existing.extras.map((x) => (x.percent != null ? { name: x.name, value: String(x.percent), unit: '%' } : { name: x.name, value: String(x.amount), unit: 'amt' })),
  } : {
    title: '', date: core.today(), currency: state.accounts.find((a) => a.id === accts[0]?.[0])?.currency || settings.ccy, note: '',
    account: accts[0]?.[0] || '', type: 'food', on: [],
    items: [{ name: '', amount: '', who: [] }],
    extras: [{ name: 'Service charge', value: '', unit: '%' }, { name: 'Tax', value: '', unit: '%' }],
  };
  const label = (k) => (k === core.ME ? 'Me' : people.find((p) => p.id === k)?.name || k);
  const dlg = $('#dialog');

  const build = () => {
    const opts = { items: m.items.map((it) => ({ name: it.name, amount: it.amount, who: it.who })), extras: m.extras.map((x) => (x.unit === '%' ? { name: x.name, percent: x.value } : { name: x.name, amount: x.value })) };
    const items = opts.items.filter((it) => it.amount !== '' && Number(it.amount) && it.who.length).map((it) => ({ ...it, amount: Number(it.amount) }));
    const extras = opts.extras.filter((x) => (x.percent ?? x.amount) !== '' && !isNaN(Number(x.percent ?? x.amount))).map((x) => (x.percent != null ? { name: x.name, percent: Number(x.percent) } : { name: x.name, amount: Number(x.amount) }));
    return items.length ? core.splitBill({ items, extras }) : null;
  };

  const summary = () => {
    const c = build();
    const el = dlg.querySelector('.bill-summary');
    if (!el) return;
    if (!c) { el.innerHTML = '<p class="muted small">Add items and tap who had each one to see the split.</p>'; return; }
    el.innerHTML = `<table class="txns"><tbody>
      <tr><td class="muted">Subtotal</td><td class="num">${money(c.subtotal, m.currency || 'USD')}</td></tr>
      ${c.extras.map((x) => `<tr><td class="muted">${esc(x.name)}${x.percent != null ? ` ${x.percent}%` : ''}</td><td class="num">${money(x.amount, m.currency || 'USD')}</td></tr>`).join('')}
      <tr><td><b>Total</b> <span class="muted small">check this matches the receipt</span></td><td class="num"><b>${money(c.total, m.currency || 'USD')}</b></td></tr>
      ${c.shares.map((x) => `<tr><td>${esc(label(x.who))}</td><td class="num">${money(x.total, m.currency || 'USD')}</td></tr>`).join('')}
    </tbody></table>`;
  };

  const chip = (k, on, attrs) => `<button type="button" class="chip ${on ? 'on' : ''}" ${attrs} aria-pressed="${on}">${esc(label(k))}</button>`;

  const draw = () => {
    const onBill = [core.ME, ...m.on];
    dlg.innerHTML = `<form class="form bill-form">
      <h2>${existing ? 'Edit bill' : 'Split a bill'}</h2>
      <label>What was it<input name="title" value="${esc(m.title)}" required placeholder="e.g. Dinner at Madam Kwan's" autocomplete="off"></label>
      <div class="row two"><label>Date<input name="date" type="date" value="${esc(m.date)}"></label><label>Currency<input name="currency" value="${esc(m.currency)}" list="bill-ccy" autocomplete="off"><datalist id="bill-ccy">${['MYR', 'GBP', 'USD', 'EUR', 'SGD'].map((c) => `<option value="${c}">`).join('')}</datalist></label></div>
      <label>Paid from<select name="account"><option value="">Don't record a payment</option>${accts.map(([v, l]) => `<option value="${esc(v)}" ${v === m.account ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select><span class="hint">Your share is recorded as spending, the rest as "lent" (not counted as your spending).</span></label>
      <label ${m.account ? '' : 'hidden'}>Type for your share<input name="type" value="${esc(m.type)}" list="bill-types" autocomplete="off"><datalist id="bill-types">${(knownTypes().length ? knownTypes() : ['food', 'drinks', 'groceries', 'transport']).map((t) => `<option value="${esc(t)}">`).join('')}</datalist></label>
      <div class="field"><div class="flabel">Who was there</div>
        <div class="chips">${chip(core.ME, true, 'disabled')}${people.map((p) => chip(p.id, m.on.includes(p.id), `data-b="on" data-k="${esc(p.id)}"`)).join('')}${m.on.filter((k) => !people.some((p) => p.id === k)).map((k) => chip(k, true, `data-b="on" data-k="${esc(k)}"`)).join('')}</div>
        <div class="row"><input class="grow" name="newperson" placeholder="Add someone new" autocomplete="off"><button type="button" data-b="addperson">Add</button></div></div>
      <div class="field"><div class="flabel">Items <span class="hint">tap who had each one; tap several to share it equally</span></div>
        ${m.items.map((it, i) => `<div class="item-row">
          <div class="row"><input class="grow" data-i="${i}" data-f="name" value="${esc(it.name)}" placeholder="Item" autocomplete="off"><input class="amt" data-i="${i}" data-f="amount" type="number" step="any" inputmode="decimal" value="${esc(it.amount)}" placeholder="0.00"><button type="button" class="icon" data-b="delitem" data-i="${i}" aria-label="Remove item">✕</button></div>
          <div class="chips">${onBill.map((k) => chip(k, it.who.includes(k), `data-b="who" data-i="${i}" data-k="${esc(k)}"`)).join('')}${onBill.length > 2 ? `<button type="button" class="chip ghost" data-b="all" data-i="${i}">Everyone</button>` : ''}</div>
        </div>`).join('')}
        <button type="button" data-b="additem">+ Add item</button></div>
      <div class="field"><div class="flabel">Service charge, tax, tip, discount <span class="hint">shared by what each person had; % is of the running total. Use a minus for a discount.</span></div>
        ${m.extras.map((x, i) => `<div class="row"><input class="grow" data-x="${i}" data-f="name" value="${esc(x.name)}" placeholder="e.g. SST" autocomplete="off"><input class="amt" data-x="${i}" data-f="value" type="number" step="any" inputmode="decimal" value="${esc(x.value)}" placeholder="0"><select data-x="${i}" data-f="unit"><option value="%" ${x.unit === '%' ? 'selected' : ''}>%</option><option value="amt" ${x.unit !== '%' ? 'selected' : ''}>amount</option></select><button type="button" class="icon" data-b="delextra" data-i="${i}" aria-label="Remove">✕</button></div>`).join('')}
        <button type="button" data-b="addextra">+ Add extra</button></div>
      <div class="bill-summary"></div>
      <label>Note<input name="note" value="${esc(m.note)}" autocomplete="off"></label>
      <p class="error" hidden></p>
      <div class="row end"><button type="button" data-close>Cancel</button><button class="primary" type="submit">${existing ? 'Save changes' : 'Save bill'}</button></div>
    </form>`;
    summary();
  };

  dlg.oninput = (e) => {
    const t = e.target;
    if (t.dataset.i != null && t.dataset.f) m.items[t.dataset.i][t.dataset.f] = t.value;
    else if (t.dataset.x != null) m.extras[t.dataset.x][t.dataset.f] = t.value;
    else if (['title', 'date', 'currency', 'note', 'type'].includes(t.name)) m[t.name] = t.name === 'currency' ? t.value.toUpperCase() : t.value;
    else if (t.name === 'account') {
      m.account = t.value;
      const a = state.accounts.find((x) => x.id === t.value);
      if (a) m.currency = a.currency;
      draw(); return;
    }
    summary();
  };
  dlg.onchange = dlg.oninput;
  dlg.onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.hasAttribute('data-close')) { dlg.close(); return; }
    const i = Number(b.dataset.i);
    switch (b.dataset.b) {
      case 'on': {
        const k = b.dataset.k;
        if (m.on.includes(k)) { m.on = m.on.filter((x) => x !== k); m.items.forEach((it) => { it.who = it.who.filter((w) => w !== k); }); } else m.on.push(k);
        break;
      }
      case 'addperson': {
        const inp = dlg.querySelector('[name=newperson]');
        const name = inp.value.trim();
        if (!name) return;
        const hit = people.find((p) => p.name.toLowerCase() === name.toLowerCase());
        const k = hit ? hit.id : name;
        if (/^(me|i|myself)$/i.test(name)) return;
        if (!m.on.includes(k)) m.on.push(k);
        break;
      }
      case 'who': { const it = m.items[i]; const k = b.dataset.k; it.who = it.who.includes(k) ? it.who.filter((w) => w !== k) : [...it.who, k]; break; }
      case 'all': m.items[i].who = [core.ME, ...m.on]; break;
      case 'additem': m.items.push({ name: '', amount: '', who: [] }); break;
      case 'delitem': m.items.splice(i, 1); if (!m.items.length) m.items.push({ name: '', amount: '', who: [] }); break;
      case 'addextra': m.extras.push({ name: '', value: '', unit: 'amt' }); break;
      case 'delextra': m.extras.splice(i, 1); break;
      default: return;
    }
    draw();
    if (b.dataset.b === 'additem') dlg.querySelector(`[data-i="${m.items.length - 1}"][data-f=name]`)?.focus();
    if (b.dataset.b === 'addperson') dlg.querySelector('[name=newperson]')?.focus();
  };
  dlg.onsubmit = (e) => {
    e.preventDefault();
    const err = dlg.querySelector('.error');
    try {
      const items = m.items.filter((it) => it.name.trim() || it.amount !== '');
      items.forEach((it, n) => { if (!it.who.length) throw new Error(`Tap who had "${it.name || `item ${n + 1}`}"`); });
      const fields = {
        title: m.title, date: m.date, currency: m.currency, note: m.note, account: m.account || undefined, type: m.type,
        items: items.map((it) => ({ name: it.name, amount: it.amount, who: it.who })),
        extras: m.extras.filter((x) => x.value !== '').map((x) => (x.unit === '%' ? { name: x.name, percent: x.value } : { name: x.name, amount: x.value })),
      };
      if (existing) {
        const v = core.makeOp('voidSplit', { kind: 'bill', ref: existing.id });
        const add = core.makeOp('addBill', fields);
        const test = core.cloneState(state);
        core.applyOp(test, v); core.applyOp(test, add);
        act(v); act(add);
      } else act(core.makeOp('addBill', fields));
      dlg.close();
      toast('Bill saved');
    } catch (ex) { err.textContent = ex.message; err.hidden = false; }
  };
  dlg.onclose = () => { dlg.oninput = dlg.onchange = dlg.onclick = dlg.onsubmit = dlg.onclose = null; };
  draw();
  dlg.showModal();
  dlg.querySelector('[name=title]').focus();
}

function openReminder(personId) {
  const p = core.findPerson(state, personId);
  const text = core.reminderText(state, personId);
  const dlg = $('#dialog');
  dlg.innerHTML = `<div class="form">
    <h2>Remind ${esc(p.name)}</h2>
    <textarea rows="12" class="reminder">${esc(text)}</textarea>
    <p class="muted small">Edit if you like, then send it. Sending or copying marks ${esc(p.name)} as reminded, so the Overview stops nagging for ${core.OWED_REMIND_EVERY_DAYS} days.</p>
    <div class="row end wrap0">
      <button type="button" data-r="close">Close</button>
      <button type="button" data-r="copy">Copy</button>
      <button type="button" data-r="wa">WhatsApp</button>
      ${navigator.share ? '<button type="button" class="primary" data-r="share">Share…</button>' : ''}
    </div></div>`;
  const done = () => { act(core.makeOp('markReminded', { person: p.id, date: core.today() })); dlg.close(); };
  dlg.onclick = async (e) => {
    const b = e.target.closest('[data-r]');
    if (!b) return;
    const msg = dlg.querySelector('textarea').value;
    try {
      if (b.dataset.r === 'close') dlg.close();
      if (b.dataset.r === 'copy') { await navigator.clipboard.writeText(msg); toast('Copied'); done(); }
      if (b.dataset.r === 'wa') { window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`, '_blank', 'noopener'); done(); }
      if (b.dataset.r === 'share') { await navigator.share({ text: msg }); done(); }
    } catch (ex) { if (ex.name !== 'AbortError') toast(ex.message, true); }
  };
  dlg.onclose = () => { dlg.onclick = dlg.onclose = null; };
  dlg.showModal();
}

// ---------- charts ----------

function palette() {
  const cs = getComputedStyle(document.documentElement);
  return {
    series: [1, 2, 3, 4, 5, 6, 7, 8].map((i) => cs.getPropertyValue(`--series-${i}`).trim()),
    text: cs.getPropertyValue('--text-secondary').trim(),
    grid: cs.getPropertyValue('--grid').trim(),
    surface: cs.getPropertyValue('--surface').trim(),
  };
}

function baseOptions(ccy, legend, horizontal = false) {
  const p = palette();
  const tick = { color: p.text, font: { size: 11 } };
  const valueAxis = { grid: { color: p.grid }, border: { display: false }, ticks: { ...tick, callback: (v) => compact(v, ccy) } };
  const catAxis = { grid: { display: false }, border: { color: p.grid }, ticks: { ...tick, maxRotation: 0, autoSkipPadding: 8 } };
  return {
    responsive: true, maintainAspectRatio: false, animation: false,
    indexAxis: horizontal ? 'y' : 'x',
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { display: legend, position: 'bottom', labels: { color: p.text, usePointStyle: true, boxWidth: 8, boxHeight: 8 } },
      tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${money(c.parsed[horizontal ? 'x' : 'y'], ccy)}` } },
    },
    scales: horizontal ? { x: valueAxis, y: catAxis } : { x: catAxis, y: valueAxis },
  };
}

function compact(v, ccy) {
  try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: ccy, currencyDisplay: 'narrowSymbol', notation: 'compact', maximumFractionDigits: 1 }).format(v); }
  catch { return v; }
}

function lineChart(id, labels, sets, ccy, legend) {
  const el = document.getElementById(id);
  if (!el || !window.Chart) return;
  charts.push(new Chart(el, {
    type: 'line',
    data: { labels, datasets: sets.map((s) => ({ label: s.label, data: s.data, borderColor: s.color, backgroundColor: s.color, borderWidth: 2, pointRadius: 0, pointHoverRadius: 5, pointHoverBorderWidth: 2, pointHoverBorderColor: palette().surface, tension: 0, spanGaps: true })) },
    options: baseOptions(ccy, legend),
  }));
}

function barChart(id, labels, sets, ccy, legend, horizontal = false) {
  const el = document.getElementById(id);
  if (!el || !window.Chart) return;
  charts.push(new Chart(el, {
    type: 'bar',
    data: { labels, datasets: sets.map((s) => ({ label: s.label, data: s.data, backgroundColor: s.color, borderRadius: 4, borderSkipped: 'start', maxBarThickness: 22, categoryPercentage: 0.7, barPercentage: 0.9 })) },
    options: baseOptions(ccy, legend, horizontal),
  }));
}

// ---------- forms ----------

const accountOptions = (filter = () => true) => state.accounts.filter((a) => !a.archived && filter(a)).map((a) => [a.id, `${a.name} (${a.currency})`]);
const knownTypes = () => [...new Set(Object.values(state.txns).flat().map((t) => t.type).filter((t) => !core.FLOW_EXCLUDE.has(t)))].sort();
const personOptions = () => state.splits.people.map((p) => [p.id, p.name]);

function openForm(title, fields, onSubmit, submitLabel = 'Save') {
  const dlg = $('#dialog');
  dlg.innerHTML = `<form method="dialog" class="form">
    <h2>${esc(title)}</h2>
    ${fields.map((f) => {
      if (f.type === 'select') return `<label>${esc(f.label)}<select name="${f.name}">${f.options.map(([v, l]) => `<option value="${esc(v)}" ${v === f.value ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
      if (f.type === 'html') return f.html;
      return `<label>${esc(f.label)}<input name="${f.name}" type="${f.type || 'text'}" ${f.type === 'number' ? 'step="any" inputmode="decimal"' : ''} value="${esc(f.value ?? '')}" ${f.required ? 'required' : ''} ${f.list ? `list="${f.name}-list"` : ''} placeholder="${esc(f.placeholder || '')}" autocomplete="off">${f.list ? `<datalist id="${f.name}-list">${f.list.map((x) => `<option value="${esc(x)}">`).join('')}</datalist>` : ''}${f.hint ? `<span class="hint">${esc(f.hint)}</span>` : ''}</label>`;
    }).join('')}
    <p class="error" hidden></p>
    <div class="row end"><button type="button" data-close>Cancel</button><button class="primary" type="submit">${esc(submitLabel)}</button></div>
  </form>`;
  const form = dlg.querySelector('form');
  form.querySelector('[data-close]').onclick = () => dlg.close();
  form.addEventListener('change', () => fields.forEach((f) => f.onChange && f.onChange(form)));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const vals = Object.fromEntries(new FormData(form));
    try { onSubmit(vals); dlg.close(); } catch (err) {
      const p = form.querySelector('.error'); p.textContent = err.message; p.hidden = false;
    }
  });
  dlg.showModal();
  form.querySelector('input,select')?.focus();
}

const forms = {
  splitBill() { openBillForm(); },
  editBill(id) { openBillForm(state.splits.bills.find((b) => b.id === id)); },
  voidBill(id) {
    const b = state.splits.bills.find((x) => x.id === id);
    if (confirm(`Remove "${b.title}"? What people owe for it is removed${b.txns?.length ? ', and so are the payments it recorded on your account' : ''}.`)) act(core.makeOp('voidSplit', { kind: 'bill', ref: id }));
  },
  voidOwed(id) { if (confirm('Remove this earlier debt?')) act(core.makeOp('voidSplit', { kind: 'owed', ref: id })); },
  voidPayment(id) { if (confirm('Remove this payment?')) act(core.makeOp('voidSplit', { kind: 'payment', ref: id })); },
  remind(id) { openReminder(id); },
  addOwed() {
    openForm('Add earlier debt', [
      { name: 'person', label: 'Who owes you', required: true, list: state.splits.people.map((p) => p.name), placeholder: 'Name' },
      { name: 'amount', label: 'Amount they owe', type: 'number', required: true },
      { name: 'currency', label: 'Currency', required: true, value: settings.ccy, list: ['MYR', 'GBP', 'USD', 'EUR', 'SGD'] },
      { name: 'note', label: 'What for', placeholder: 'e.g. Concert tickets' },
      { name: 'date', label: 'Since', type: 'date', value: core.today(), hint: 'When they started owing it. Used to order reminders and match payments.' },
    ], (v) => act(core.makeOp('addOwed', v)), 'Add');
  },
  addPayment(id) {
    const r = core.owedSummary(state).find((x) => x.person.id === id);
    const open = r?.outstanding.find((x) => x.outstanding > 0);
    openForm(`${core.personName(state, id)} paid you back`, [
      { name: 'amount', label: 'Amount', type: 'number', required: true, value: open ? open.outstanding : '' },
      { name: 'currency', label: 'Currency', required: true, value: open?.currency || settings.ccy, list: ['MYR', 'GBP', 'USD', 'EUR', 'SGD'] },
      { name: 'account', label: 'Paid into', type: 'select', options: [['', "Don't record on an account"], ...accountOptions()], value: '', hint: 'Recorded as "repaid", not income.' },
      { name: 'note', label: 'Note' },
      { name: 'date', label: 'Date', type: 'date', value: core.today() },
    ], (v) => act(core.makeOp('addPayment', { person: id, ...v, account: v.account || undefined })), 'Save');
  },
  addAccount() {
    openForm('New account', [
      { name: 'name', label: 'Name', required: true, placeholder: 'e.g. HSBC Current' },
      { name: 'kind', label: 'Type', type: 'select', options: [['bank', 'Bank'], ['savings', 'Savings (monthly check reminder)'], ['cash', 'Cash'], ['pension', 'Pension (counts in net worth, not cash; monthly update reminder)']], value: 'bank' },
      { name: 'currency', label: 'Currency', required: true, value: settings.ccy, list: ['GBP', 'USD', 'MYR', 'EUR', 'SGD'], hint: '3-letter code' },
      { name: 'opening', label: 'Current balance', type: 'number', value: 0 },
      { name: 'date', label: 'As of', type: 'date', value: core.today() },
    ], (v) => act(core.makeOp('addAccount', v)), 'Add account');
  },
  editAccount(id) {
    const a = state.accounts.find((x) => x.id === id);
    openForm(`Edit ${a.name}`, [
      { name: 'name', label: 'Name', value: a.name, required: true },
      { name: 'kind', label: 'Type', type: 'select', options: [['bank', 'Bank'], ['savings', 'Savings'], ['cash', 'Cash'], ['pension', 'Pension']], value: a.kind },
      { name: 'archived', label: 'Status', type: 'select', options: [['', 'Active'], ['1', 'Archived (hidden, kept in history)']], value: a.archived ? '1' : '' },
    ], (v) => act(core.makeOp('updateAccount', { account: id, name: v.name, kind: v.kind, archived: !!v.archived })));
  },
  addTxn(id) {
    const opts = accountOptions();
    if (!opts.length) { toast('Add an account first', true); return; }
    openForm('Add transaction', [
      { name: 'account', label: 'Account', type: 'select', options: opts, value: id || opts[0][0] },
      { name: 'direction', label: 'Direction', type: 'select', options: [['out', 'Money out (spending)'], ['in', 'Money in (income)']], value: 'out' },
      { name: 'amount', label: 'Amount', type: 'number', required: true },
      { name: 'type', label: 'Type', list: knownTypes().length ? knownTypes() : ['food', 'groceries', 'transport', 'rent', 'bills', 'shopping', 'salary'], placeholder: 'e.g. food' },
      { name: 'note', label: 'Note' },
      { name: 'date', label: 'Date', type: 'date', value: core.today() },
    ], (v) => {
      const amt = Math.abs(core.checkNumber(v.amount, 'amount', { nonZero: true }));
      act(core.makeOp('addTxn', { account: v.account, amount: v.direction === 'out' ? -amt : amt, type: v.type || (v.direction === 'out' ? 'expense' : 'income'), note: v.note, date: v.date }));
    }, 'Add');
  },
  transfer(id) {
    const opts = accountOptions();
    if (opts.length < 2) { toast('You need two accounts to transfer', true); return; }
    const from = id || opts[0][0];
    const to = opts.find((o) => o[0] !== from)[0];
    const toggle = (form) => {
      const a = state.accounts.find((x) => x.id === form.from.value), b = state.accounts.find((x) => x.id === form.to.value);
      const row = form.querySelector('.to-amount');
      row.hidden = !a || !b || a.currency === b.currency;
      if (!row.hidden) {
        const est = core.convert(Number(form.amount.value) || 0, a.currency, b.currency, state.prices);
        row.querySelector('.hint').textContent = `Amount that arrived in ${b.currency}${est ? `. At today's rate about ${est.toFixed(2)}` : ''}. Leave blank to use today's rate.`;
      }
    };
    openForm('Transfer', [
      { name: 'from', label: 'From', type: 'select', options: opts, value: from, onChange: toggle },
      { name: 'to', label: 'To', type: 'select', options: opts, value: to },
      { name: 'amount', label: 'Amount sent', type: 'number', required: true },
      { type: 'html', html: '<label class="to-amount" hidden>Amount received<input name="to_amount" type="number" step="any" inputmode="decimal"><span class="hint"></span></label>' },
      { name: 'note', label: 'Note' },
      { name: 'date', label: 'Date', type: 'date', value: core.today() },
    ], (v) => act(core.makeOp('transfer', v)), 'Transfer');
    toggle($('#dialog form'));
  },
  setBalance(id) {
    const a = state.accounts.find((x) => x.id === id);
    const pension = a.kind === 'pension';
    openForm(`${pension ? 'Update value' : 'Update balance'}: ${a.name}`, [
      { name: 'balance', label: pension ? `Current value (${a.currency})` : `Actual balance now (${a.currency})`, type: 'number', required: true, value: core.balance(state, a.id), hint: pension ? 'Take this from your latest statement or the provider\'s website. The change is recorded as an adjustment (growth or fees), not income.' : 'The difference is recorded as an adjustment, and the account is marked as checked.' },
      { name: 'date', label: pension ? 'Value as of' : 'Date', type: 'date', value: core.today() },
    ], (v) => act(core.makeOp('setBalance', { account: id, ...v })));
  },
  addHolding() {
    const bondOnly = (form) => form.querySelectorAll('.bond').forEach((el) => { el.hidden = form.kind.value !== 'bond'; });
    openForm('Add holding', [
      { name: 'kind', label: 'Type', type: 'select', options: [['stock', 'Stock'], ['etf', 'ETF'], ['bond', 'Bond']], value: 'etf', onChange: bondOnly },
      { name: 'symbol', label: 'Ticker (Yahoo format)', placeholder: 'AAPL, VUSA.L, 1155.KL', hint: 'Leave blank for bonds' },
      { name: 'name', label: 'Name' },
      { name: 'currency', label: 'Currency', value: settings.ccy, required: true, list: ['GBP', 'USD', 'MYR', 'EUR'] },
      { name: 'units', label: 'Units', type: 'number', required: true },
      { name: 'buy_price', label: 'Price paid per unit', type: 'number', required: true },
      { type: 'html', html: '<label class="bond" hidden>Face value per unit<input name="face_value" type="number" step="any"></label><label class="bond" hidden>Coupon rate (% a year)<input name="coupon_rate" type="number" step="any"></label><label class="bond" hidden>Maturity date<input name="maturity" type="date"></label>' },
      { name: 'date', label: 'Bought on', type: 'date', value: core.today() },
      { name: 'from_account', label: 'Paid from', type: 'select', options: [['', "Don't record a payment"], ...accountOptions()], value: '' },
    ], (v) => act(core.makeOp('addHolding', v)), 'Add');
  },
  setPrice(id) {
    const h = state.investments.holdings.find((x) => x.id === id);
    openForm(`Price for ${h.name || h.symbol}`, [
      { name: 'manual_price', label: `Current price per unit (${h.currency})`, type: 'number', value: h.manual_price ?? '', hint: 'Leave blank to go back to the live price (stocks/ETFs) or buy price (bonds).' },
    ], (v) => act(core.makeOp('updateHolding', { holding: id, manual_price: v.manual_price === '' ? null : v.manual_price })));
  },
  sell(id) {
    const h = state.investments.holdings.find((x) => x.id === id);
    openForm(`Sell ${h.name || h.symbol}`, [
      { name: 'units', label: `Units (you hold ${h.units})`, type: 'number', required: true, value: h.units },
      { name: 'price', label: `Price per unit (${h.currency})`, type: 'number', required: true, value: core.holdingPrice(h, state.prices).price },
      { name: 'to_account', label: 'Money went to', type: 'select', options: [['', "Don't record"], ...accountOptions()], value: '' },
      { name: 'date', label: 'Date', type: 'date', value: core.today() },
    ], (v) => act(core.makeOp('sellHolding', { holding: id, ...v })), 'Sell');
  },
};

// ---------- events ----------

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-action],[data-tab]');
  if (!b) return;
  const a = b.dataset.action || 'tab';
  const id = b.dataset.id;
  try {
    switch (a) {
      case 'tab': view = { tab: b.dataset.tab, account: null }; render(); window.scrollTo(0, 0); break;
      case 'ccy': settings.ccy = b.dataset.ccy; saveLS(LS.settings, settings); render(); break;
      case 'openAccount': view = { tab: 'accounts', account: id }; render(); window.scrollTo(0, 0); break;
      case 'back': view.account = null; render(); break;
      case 'void': {
        const t = core.liveTxns(state, view.account).find((x) => x.id === b.dataset.txn);
        if (t && confirm(`Void "${t.note || t.type}" (${t.amount})?${t.transfer ? ' Both sides of the transfer will be voided.' : ''}`)) act(core.makeOp('voidTxn', { account: view.account, txn: t.id }));
        break;
      }
      case 'pull': doSync(); break;
      case 'discard': if (confirm('Discard all unsaved changes on this device?')) { pending = []; saveLS(LS.pending, pending); rebuild(); render(); } break;
      case 'export': {
        const blob = new Blob([JSON.stringify(core.filesFromState(state, { includePrices: true }), null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        Object.assign(document.createElement('a'), { href: url, download: `expenses-backup-${core.today()}.json` }).click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        break;
      }
      default: if (forms[a]) forms[a](id);
    }
  } catch (err) { toast(err.message, true); }
});

function toast(msg, isErr = false) {
  const el = document.createElement('div');
  el.className = `toast ${isErr ? 'err' : ''}`;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), isErr ? 6000 : 2500);
}

matchMedia('(prefers-color-scheme: dark)').addEventListener('change', render);

// ---------- start ----------

rebuild();
render();
doSync();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
