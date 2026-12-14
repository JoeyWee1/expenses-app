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
const knownTypes = () => [...new Set(Object.values(state.txns).flat().map((t) => t.type).filter((t) => !['transfer', 'opening', 'adjustment', 'investment'].includes(t)))].sort();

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
