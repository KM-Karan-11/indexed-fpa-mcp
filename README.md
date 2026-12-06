# Indexed FP&A — MCP Server

Gives Claude full read/write access to the Indexed FP&A portal's data — everything a person can do manually on the portal, through conversation.

## How it works

The server runs the portal itself, headlessly. On every tool call it:

1. Fetches the live `forecast_data` row from Supabase (same row the portal syncs).
2. Loads the portal's `index.html` (from GitHub Pages, cached 5 min) and executes its `<script>` inside a sandboxed VM with a fake DOM, seeding the fake `localStorage` from the cloud row — exactly how a browser session hydrates.
3. Calls the portal's **own functions** (`getD`, `buildCFGroups`, `getFounderPayments`, `recalcARRow`, `parseXeroAccountTx`, …) to compute answers or apply changes.
4. For writes, PATCHes **only the touched columns** back to Supabase (`ar_fcst`, `ap_fcst`, `ct_map`, `gl_mappings`, `cf_tx_overrides`, `cf_net_overrides`, `actuals_snap`).

Because the portal's own code computes everything, the numbers Claude reports are always identical to what the portal shows — and when the portal's logic changes, the server picks it up automatically on the next HTML refresh. No drift, no re-implementation.

## Tools (25)

**Read** — `get_dashboard_metrics`, `get_cf_statement`, `get_cf_groups`, `get_cf_transactions`, `get_bank_breakdown`, `get_financials`, `get_ar`, `get_ap`, `get_client_history`, `get_contacts`, `get_comments`

**Analysis** — `forecast_client_cash` (collection-rate based cash proposals)

**Write** — `add/update/delete_ar_rows`, `add/update/delete_ap_rows`, `set_contact_mapping`, `set_gl_mapping`, `manage_dashboard_rows`, `set_cf_override`, `import_xero_data`, `add_comment`, `resolve_comment`

## Run locally

```bash
npm install
npm start                      # port 3000
DRY_RUN=1 npm start            # writes are logged, not sent — safe testing
node test-client.js            # full test suite against localhost:3000
```

No env vars needed — Supabase config is extracted from the portal source. Comment tools additionally need `SUPABASE_SERVICE_KEY` (see `.env.example`).

## Deploy (Railway — recommended)

Needs a full Node runtime (uses the `vm` module and `fetch`), so a container host works; edge platforms (Cloudflare Workers, Vercel Edge) do **not**.

```bash
npm i -g @railway/cli
cd indexed-fpa-mcp
railway login          # opens browser
railway init           # create a project
railway up             # build + deploy this folder (no GitHub needed)
railway domain         # generate a public HTTPS URL
```

Then set environment variables (Railway dashboard → Variables, or `railway variables set`):

| Variable | Required | Purpose |
|---|---|---|
| `MCP_AUTH_TOKEN` | **yes** | Comma-separated per-person tokens, each `label:token` — e.g. `karan:abc123,anjan:def456`. Any match authorizes; revoke one person by deleting their entry and redeploying. If unset (or no valid entry), `/mcp` returns **503** — it fails closed. |
| `MCP_ALLOW_OPEN` | local dev only | `1` makes `/mcp` open when `MCP_AUTH_TOKEN` is unset (e.g. for `test-client.js`). Never set on Railway. |
| `BRAIN_MCP_TOKEN` | for Brain | See the Brain section below. |
| `SUPABASE_SERVICE_KEY` | for comment tools | service_role key (Supabase → Settings → API). |

Generate a token per person: `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`.

Verify: `curl https://<app>.railway.app/health` → `{"status":"ok",...}`.

## Access control — restricting to specific people

Two layers, together, mean only people you personally hand a token to can use it:

1. **Server token gate** — `/mcp` rejects any request without a valid token (401). Each person gets their own.
2. **Personal connector in Claude.ai** — each authorized person adds the connector to *their own* account with *their own* token in the URL. It is never published to an org directory, so nobody else can discover or add it.

To revoke someone: remove their `label:token` entry from `MCP_AUTH_TOKEN` and redeploy. Everyone else is unaffected.

## Connect to Claude.ai

Each person, in their own account: Settings → Connectors → Add custom connector. URL (their own token):

```
https://<app>.railway.app/mcp?token=<their-token>
```

(The server also accepts the token as an `Authorization: Bearer` header.)

## Notes

- `GET /health` hydrates a full portal session and reports the actual months — good smoke test.
- The portal auto-pushes its **entire state** when a user edits there. If someone keeps a stale portal tab open for hours and then edits, their push can overwrite changes made through Claude in the meantime. Refreshing the portal (or "Pull latest") before editing avoids this — same rule as between two human users.
- Xero imports through Claude: attach the Xero .xlsx in chat, Claude converts the sheet to raw rows and calls `import_xero_data`; the portal's own parser processes them.

## Brain endpoint (`/brain/mcp`) — Indexed Brain, AR only

A separate, read-only MCP endpoint for **Indexed Brain** (client questions for proposals / account reviews: "what have they spent, did they pay on time"). Brain must never see vendor, AP, bank/cash balance, P&L, margin, CF-statement or comment data, so it does **not** use `/mcp` at all.

**URL:** `https://<app>.railway.app/brain/mcp`

**Auth:** `BRAIN_MCP_TOKEN` env var — comma-separated `label:token` list, same format as `MCP_AUTH_TOKEN`.
- `Authorization: Bearer <token>` header **only** — `?token=` query strings are refused (they leak into logs).
- Strict separation: Brain tokens are rejected on `/mcp`, `MCP_AUTH_TOKEN` tokens are rejected on `/brain/mcp`, and session ids never cross between the two endpoints. If any token appears in both lists, `/brain/mcp` is disabled.
- Fails closed: if `BRAIN_MCP_TOKEN` is unset or has no valid entry, `/brain/mcp` returns 503. Entries must be `label:token` with a token of at least 24 characters; anything else (`brain`, `:`, `x:`, short tokens) is ignored with an error in the log. Whitespace around `:` is trimmed. The `Bearer` scheme is case-insensitive on both endpoints.
- Stateless: each POST gets a fresh server and nothing is kept between requests (no session ids, GET/DELETE → 405), so Brain traffic can't accumulate memory. Request bodies are parsed only after auth, capped at 256 KB.
- **Revoke:** remove (or rotate) the entry in `BRAIN_MCP_TOKEN` on Railway and redeploy.

**Tools (3, read-only, nothing else registered — no write tools, resources or prompts):**

| Tool | Returns |
|---|---|
| `list_clients` | Client names with AR in FP&A and the FP&A/Xero names each maps to. No amounts. |
| `get_client_billing {client, from_month?, to_month?}` | Per month: billed (tax-excl, tax, tax-incl) by invoice month; collected (tax-excl, tax-incl) by payment month; totals. |
| `get_client_payment_history {client}` | Collection rate (count & value), time to pay (days where invoice + payment dates exist, else months), on-time rate where due dates exist, open invoices with expected collection month, upcoming **forecast** invoices, last 12 paid invoices. |

**Definitions** (also in every tool description):
- **billed** = invoice total issued (statuses Invoiced / Partial / Paid / Overdue). Draft rows are never in billed.
- **collected** = what the client paid, **gross** (before our payment-processing / interbank fees). Fully paid invoices only; partially paid invoices are listed but not counted (the amount received so far isn't tracked).
- **tax-incl** = the FP&A amount (= Xero invoice total). **tax-excl** = amount − `tax`. AR rows have an optional `tax` field (invoice currency); where absent, tax is $0 and the response says so. Non-USD invoices are converted at the invoice's own FX rate.
- **upcoming (forecast)** = Draft rows whose expected cash month (else invoice month) is after "books closed through" — the portal's own stale-pipeline rule. A draft whose planned invoice month has passed but whose cash month is still open is shown, marked "planned date passed".
- **collection rate** = paid ÷ invoices that are due (Paid, Overdue, due date on/before today, or — with no due date — expected collection month already ended). Open invoices not yet due are reported separately.
- **time to pay (days)** excludes invoices whose payment date is before the invoice date (counted in a note).
- **coverage** = FP&A AR records start at a fixed month (Nov 2026 in production today); every response states it, and totals are never lifetime figures.
- **data refresh** = live read of FP&A on every call; actuals reconciled monthly from Xero when books close.

**Always excluded:** tombstoned rows, intercompany rows (client name, with punctuation/spaces removed, contains indexed / braveheart / bravecore — so "Brave-Heart", "IndexedAI" are caught too; asking for "Indexed" returns an intercompany notice), row ids, invoice numbers, notes, entity codes, fees / interbank / net-of-fee cash, and every non-AR column. Brain reads only `ar_fcst, ct_map, updated_at` from Supabase (`ct_map` only for tombstones and the books-closed setting) and never runs the portal sandbox.

**Client names:** alias table `CLIENT_ALIASES` in `brain.js` (e.g. RecNation ↔ "RRVS Holdings, LLC (RecNation Storage)", PEL ↔ "Private EquityList", Growth Horizons WM ↔ "Growth Horizons Wealth Management LLC"), Rows are merged into a Brain client only when the FP&A name (normalised, trailing LLC/Inc/Ltd… removed) equals the canonical name or an alias exactly — so "PEL Logistics" never lands in PEL. Brain's query is matched more loosely (aliases, then case-insensitive substring) but that only chooses a client. Ambiguous → candidate names; unknown → "No client found" (no other client's data). Add a line there when a new client joins Brain.

**Audit:** every Brain tool call logs one JSON line to stdout (Railway logs): `{"audit":"brain","ts","who"(token label),"tool","client","from","to","rows"}`. Tokens are never logged. Errors returned to Brain are generic (no stack traces, URLs or keys).

Every response ends with `Coverage: AR records in Indexed FP&A start <month>; …` and `Source: Indexed FP&A · books closed through <month> · data as of <updated_at> · amounts in USD`.
