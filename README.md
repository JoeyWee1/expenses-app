# Expenses app

A personal expenses and net worth tracker that runs in the browser and installs on Android
as an app. It has no server: the app reads and writes your **private** data repo
([expenses-data](https://github.com/JoeyWee1/expenses-data)) directly through the GitHub
API, using a token stored only on your device.

This repo holds code only, never data, so it can be public (needed for free GitHub Pages).

## Features

- Accounts in any currency: cash, bank, savings, or pension (savings remind you monthly to check the real balance)
- Split a bill: itemise it, tap who had each item (or several people to share one), and service charge, tax, tips and discounts are shared in proportion to what each person had. Your share counts as spending, the rest as money lent. Add earlier debts for money people owed you before you started, record payments back, and send each person an itemised reminder (WhatsApp, share or copy). The Overview nags you when money has been owed for 3+ days
- Pensions count toward net worth but are shown apart from cash, so your spendable total stays honest. Update the value from your statement with **Update value**; you get a reminder on the 1st of each month
- Transactions with amount, date, type and note; transfers between accounts, across currencies too
- Stocks and ETFs tracked against what you paid, with daily prices; bonds with coupon and maturity
- Net worth in USD, GBP and MYR; charts of net worth, account balances, monthly income vs spending, and spending by type
- Loads the latest data when it opens and saves each change as a git commit within a couple of seconds. Works offline and saves when you're back online.
- If another device (or OpenClaw) saved in the meantime, your changes are replayed on top, so nothing is overwritten.

## Files

- `index.html`, `styles.css`, `app.js`: the interface
- `core.js`: the data model and all calculations (shared with the CLI in the data repo)
- `github.js`: reads and commits to the data repo
- `sw.js`, `manifest.webmanifest`, `icons/`: offline support and install as an app
- `vendor/chart.umd.min.js`: [Chart.js](https://www.chartjs.org) 4 (MIT)

No build step. To run it locally: `python3 -m http.server` in this folder, then open http://localhost:8000.
