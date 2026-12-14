# Setup

The code is already in both repos, and the daily prices Action has run once successfully.
These are the steps left for you.

## 1. Turn on GitHub Pages (2 minutes)

1. Open **expenses-app → Settings → Pages**.
2. Under **Build and deployment**, set Source to **Deploy from a branch**, Branch **main**, folder **/ (root)**, then **Save**.
3. After about a minute the app is live at **https://joeywee1.github.io/expenses-app/**

## 2. Create an access token for the app

1. Go to **GitHub → Settings → Developer settings → Fine-grained tokens → Generate new token**
   (https://github.com/settings/personal-access-tokens/new).
2. Name it `expenses-app`, and pick an expiry (up to a year; you'll paste a new one when it runs out).
3. **Repository access:** Only select repositories → **expenses-data**.
4. **Permissions → Repository permissions → Contents: Read and write.** Nothing else.
5. Generate it and copy it.
6. Open the app → **Settings**: username `JoeyWee1`, repo `expenses-data`, branch `main`,
   paste the token, **Save and connect**.

The token is stored only in that browser. Do this once on the PC and once on the tablet.

## 3. Install on the Android tablet

Open https://joeywee1.github.io/expenses-app/ in Chrome → ⋮ menu → **Add to home screen** (or
**Install app**). Then do step 2.6 on the tablet.

## 4. Price APIs and Actions secrets

- **Nothing is required.** Exchange rates come from Frankfurter (ECB data) and stock/ETF
  prices from Yahoo Finance; neither needs a key.
- Optional fallback: get a free key at https://www.alphavantage.co/support/#api-key and add it
  in **expenses-data → Settings → Secrets and variables → Actions → New repository secret**,
  name `ALPHAVANTAGE_API_KEY`.
- The savings and pension reminders open issues in expenses-data on the 1st of each month. GitHub emails
  you about it as long as you're watching the repo (you are by default as the owner).

Tickers use Yahoo format: `AAPL`, `VUSA.L` (London), `1155.KL` (Bursa Malaysia).

## 5. OpenClaw

On the machine that runs OpenClaw (needs Node 18+ and git):

1. Make a second fine-grained token exactly like step 2, named `openclaw`.
2. Clone the data repo with it and set a commit name:
   ```
   git clone https://x-access-token:YOUR_OPENCLAW_TOKEN@github.com/JoeyWee1/expenses-data.git ~/expenses-data
   cd ~/expenses-data
   git config user.name "OpenClaw"
   git config user.email "openclaw@localhost"
   node tools/expenses.mjs summary
   ```
3. Install the skill:
   ```
   mkdir -p ~/.openclaw/workspace/skills
   cp -r ~/expenses-data/openclaw/expenses-tracker ~/.openclaw/workspace/skills/
   openclaw skills list        # should list expenses-tracker
   ```
   If it doesn't appear, run `openclaw gateway restart` or send `/new` in WhatsApp.
4. Try it in WhatsApp: "Add an account called HSBC, GBP, bank, balance 1500", then
   "spent 12.50 on lunch from HSBC", then "how much do I have in MYR?"

The CLI pulls before every change and pushes after, so the app and OpenClaw stay in step.
