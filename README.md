# Tally Playground

Minimal, database-free, authentication-free Proof of Concept (PoC) built with **TanStack Start**, **React**, **TypeScript**, and a zero-dependency **Node.js local connector** to test reliable connectivity and CRUD operations against a local Windows **TallyPrime** installation from an online hosted website.

---

## Architecture

```text
Browser  -->  Hosted TanStack Start Server (In-Memory Job Queue)  <-- outbound HTTPS --  Local Node.js Connector  -->  TallyPrime (http://127.0.0.1:9000)
```

Why this solves production connectivity issues from the previous Next.js setup:
- The hosted website **never** attempts to call `localhost` or `127.0.0.1`.
- The browser **never** makes `no-cors` or mixed-content `https -> http://localhost` calls.
- No Ngrok, Cloudflare Tunnel, port forwarding, or local port `3005` HTTP bridge is needed.
- The local connector initiates all requests **outbound over HTTPS** to `/api/tally/connector` every 3 seconds and forwards XML locally to `http://127.0.0.1:9000`.
- Both local development and online hosting use the exact same queue + connector flow.

> **Important PoC Notice:** Because this PoC intentionally has **no database and no authentication**, only connect it to a **separate TallyPrime test company with dummy data**, and protect your hosted test deployment at the network/hosting layer (e.g., Render/Railway access controls, IP allowlist, or reverse-proxy basic auth) before connecting a local PC.

---

## Project Structure

```text
tally-playground/
├── src/
│   ├── routes/
│   │   ├── __root.tsx               # HTML shell
│   │   ├── index.tsx                # Single-page 4-tab UI + collapsible XML debug
│   │   └── api/tally/connector.ts   # Single POST API route (heartbeat/claim/complete/fail)
│   ├── lib/tally/
│   │   ├── types.ts                 # Shared types, operation allowlist, payload validation
│   │   ├── xml.ts                   # Portable Tally XML builders (escaping, dates, masters, SO)
│   │   ├── response.ts              # Zero-XXE XML parser + CREATED/ALTERED/ERROR verification
│   │   └── queue.server.ts          # In-memory Map queue + connector status + auto-pruning
│   ├── server/
│   │   └── tally.ts                 # TanStack Start server functions (create/get job, status)
│   ├── router.tsx
│   └── styles.css
├── connector/
│   ├── tally-connector.mjs          # Standalone zero-dependency Node.js connector
│   └── start-connector.bat          # Windows launcher
├── tests/
│   └── tally.test.mjs               # Automated unit + local mock connector tests
├── server.mjs                       # Minimal zero-dependency Node.js production server
├── package.json
├── vite.config.ts
└── README.md
```

**Portability:** `src/lib/tally/*`, `src/routes/api/tally/connector.ts`, `src/server/tally.ts`, and `connector/tally-connector.mjs` are decoupled from the UI and can be moved directly into your main TanStack Start website (replacing `queue.server.ts` with PostgreSQL/Supabase and adding auth when ready for production).

---

## 1. Prerequisites

- **Node.js 20.11+** (Node.js 22 LTS recommended)
- **TallyPrime** installed on Windows with a **separate test company** open

---

## 2. Configure TallyPrime XML/HTTP Interface (Port 9000)

1. Open **TallyPrime** on your Windows PC.
2. Press **F1 (Help)** → **Settings** → **Connectivity** → **Client/Server configuration**.
3. Configure:
   - **TallyPrime acts as:** `Both` (or `Server`)
   - **Enable ODBC Server:** `Yes`
   - **Port:** `9000`
4. Restart TallyPrime if prompted.
5. Open a **dedicated test company** (back up your data first).
6. For **Sales Orders**, ensure the Sales Order voucher type is active:
   - **Gateway of Tally** → **Alter** → **Voucher Type** → **Sales Order** → set **Activate this Voucher Type** to `Yes`.

---

## 3. Run Locally

### Step 1: Install dependencies and start the website

```bash
cd tally-playground
npm install
npm run dev
```

The website runs at `http://localhost:3000`.

### Step 2: Start the local connector (in a second terminal on the Windows PC)

```bash
node connector/tally-connector.mjs
```

Or double-click `connector/start-connector.bat`.

### Step 3: Verify connectivity

1. Open `http://localhost:3000` in your browser.
2. Confirm **Local Connector: Online** and **TallyPrime: Connected** appear in the header.
3. Click **Test Connection** to run a real `List of Companies` XML query through the queue and connector.
4. Select your test company in the active company dropdown and test all four tabs (**Companies**, **Items**, **Customers**, **Sales Orders**).

---

## 4. Deploy Online (Vercel, Render, or Railway)

### Option A: Deploy to Vercel (Ready Out of the Box)

`vercel.json` and `scripts/build-vercel.mjs` emit a complete **Vercel Build Output API v3** bundle (`.vercel/output`) with zero extra dependencies.

1. Push your repo to GitHub (`git add . && git commit -m "Enable Vercel production" && git push`).
2. Import the repo in Vercel — Vercel automatically reads `vercel.json` (`npm run build:vercel`).
3. **Recommended for 100% reliable serverless queue on Vercel (Supabase):**
   - Run [supabase-schema.sql](supabase-schema.sql) once in your **Supabase SQL Editor**.
   - In **Vercel → Project Settings → Environment Variables**, add:
     - `SUPABASE_URL` = your Supabase project URL (`https://xxxx.supabase.co`)
     - `SUPABASE_SERVICE_ROLE_KEY` = your Supabase `service_role` key (server-only — never prefix with `VITE_`)
   - Redeploy so Vercel loads the new env vars.
   - *(Without those two env vars, the app still runs on Vercel using the in-memory queue, though serverless cold starts/multiple instances can reset or split in-memory state.)*

### Option B: Deploy to Render or Railway (Single Node.js Server, Zero Database)

Because temporary jobs live in server memory (`Map`) when Supabase env vars are omitted, you can also deploy as a **single Node.js process** on **Render**, **Railway**, or a **VPS** with automatic HTTPS:

1. In Render Dashboard, click **New + → Web Service** and connect your GitHub repository.
2. Configure:
   - **Runtime:** `Node`
   - **Build Command:** `npm install && npm run build`
   - **Start Command:** `npm run start`
   - **Instance Count:** `1` (do **not** enable autoscaling)
3. Click **Deploy Web Service**.

### Connect Your Local Windows PC Connector to Your Hosted URL

Once deployed, run on the Windows PC where TallyPrime is open:

```powershell
node connector/tally-connector.mjs https://your-hosted-url.vercel.app
```

*(Works identically with Render/Railway URLs — e.g. `node connector/tally-connector.mjs https://tally-playground.onrender.com`.)*

---

## 5. TallyPrime Company Creation & Alteration Notes

- **Company Creation:** TallyPrime does **not** natively support creating a new company database folder on disk through external XML or TDL requests. Companies must be created manually inside TallyPrime (`Alt+K → Create`) and opened before refreshing the Companies tab. The UI explains this clearly and never simulates fake company creation.
- **Company Alteration:** Supported profile fields (`Mailing Name`, `Address`, `State`, `Country`, `PIN Code`) are sent via `<COMPANY NAME="..." ACTION="Alter">` and verified against Tally's `<ALTERED>` response count. Core container rename, TallyPrime 3.0+ Tax Unit GSTIN settings, and financial/books dates should be altered inside TallyPrime (`Alt+K → Alter` / `F11`).

---

## 6. Commands & Automated Tests

```bash
npm install      # Install dependencies
npm run dev      # Start local dev server (http://localhost:3000)
npm run build    # Build production client & server bundle (dist/)
npm run start    # Start production Node.js server (node server.mjs)
npm run typecheck
npm test         # Run automated unit + local mock connector tests
```

---

## 7. Live TallyPrime Verification Checklist

Use a **test company** and back up Tally data first:

1. Start TallyPrime (port 9000) with a test company loaded.
2. Start `node connector/tally-connector.mjs` pointed at your local or hosted URL.
3. Open the website and verify **Local Connector: Online** and **TallyPrime: Connected**.
4. Click **Test Connection** and verify loaded companies appear.
5. **Companies:** Click Refresh, select active test company, test Edit on Mailing Name/Address, verify in TallyPrime.
6. **Items:** Click Refresh, create a test item (try special chars like `A & B <Test>`), edit and rename it, confirm no duplicate is created in Tally.
7. **Customers:** Click Refresh, create a test customer under `Sundry Debtors`, edit and rename it, confirm no duplicate ledger is created.
8. **Sales Orders:** Click Refresh (verify Sales Order voucher type is active), create a multi-item Sales Order, view its details, edit it via Master ID, verify in TallyPrime under **Day Book / Sales Order Book** that it is a **Sales Order** (not a Sales Invoice).
9. Close TallyPrime → verify header flips to **TallyPrime: Disconnected** while **Local Connector: Online**. Restart TallyPrime → verify it recovers automatically.
10. Stop the connector → verify header flips to **Local Connector: Offline** and **TallyPrime: Disconnected**. Restart connector → verify automatic reconnection.
11. Restart the hosted server → verify temporary in-memory queue resets cleanly without crashing the connector.
