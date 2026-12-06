// Indexed Brain — a deliberately narrow, read-only MCP surface for the Brain service.
//
// Business rule (owner): Brain may see AR / cash inflow from customers ONLY. No vendors, AP, bank or
// cash balances, P&L, margins, CF statement, comments, fees / interbank / net-of-fee cash, internal
// notes, row ids or entity codes. Everything here is computed from ar_fcst (minus tombstones and
// intercompany rows); nothing else from the forecast_data row is ever read into a response.
//
// This module never touches the portal sandbox and registers no write tools, resources or prompts.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

// ── Client aliases ───────────────────────────────────────────────────────────
// Canonical name (as Brain uses it) → aliases. Aliases are used two ways, deliberately different:
//  * MERGING FP&A rows into a Brain client: only when the FP&A client name, normalised and with a trailing
//    legal suffix (LLC/Inc/Ltd/…) removed, EQUALS the canonical name or an alias exactly. A short alias such as
//    'pel' therefore never pulls in an unrelated 'PEL Logistics'.
//  * RESOLVING Brain's query string: fuzzy (see resolveClient) — it only picks a client, never merges rows.
// Add a line here (with the exact FP&A/Xero legal name) when a new client goes into Brain.
export const CLIENT_ALIASES = {
  'RecNation': ['recnation', 'rec nation', 'rrvs holdings', 'recnation storage', 'RRVS Holdings, LLC (RecNation Storage)'],
  'Smart Fog': ['smart fog', 'smartfog'],
  'Denver Beverage': ['denver beverage'],
  'Trusteel': ['trusteel', 'trusteel fabrications'],
  'OE Partners': ['oe partners', 'oepartners'],
  'PEL': ['pel', 'private equitylist', 'private equity list', 'privateequitylist'],
  'Knoqly': ['knoqly'],
  'Growth Horizons WM': ['growth horizons', 'growth horizons wm', 'growth horizons wealth management'],
  'Motto': ['motto'],
};

// Our own entities. Rows billed to them are intercompany and never shown; queries for them are refused.
// Matched on the lowercased name with every non-letter removed, as a substring — so 'Brave-Heart FZ - LLC',
// 'IndexedAI Inc' and 'Brave Core' are all caught (the portal's own entity detection is substring-based too).
// Over-matching only hides rows from Brain, which is the safe direction.
const INTERCO_KEYS = ['indexed', 'braveheart', 'bravecore'];
export const isInterco = s => { const t = String(s || '').toLowerCase().replace(/[^a-z]+/g, ''); return INTERCO_KEYS.some(k => t.includes(k)); };

const norm = s => ` ${String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
const hasWord = (hay, needle) => norm(hay).includes(norm(needle));
const LEGAL_SUFFIX = / (llc|l l c|inc|incorporated|ltd|limited|corp|corporation|co|company|plc|lp|llp|fz|fze|fzco|fz llc|pte|pty|gmbh)$/;
const key = s => { let t = norm(s).trim(); for (let i = 0; i < 3; i++) t = t.replace(LEGAL_SUFFIX, ''); return t; };

function canonicalOf(rawClient) {
  const k = key(rawClient);
  for (const [canon, aliases] of Object.entries(CLIENT_ALIASES)) {
    if (k === key(canon) || aliases.some(a => k === key(a))) return canon;
  }
  return String(rawClient).trim();
}

// ── Months ───────────────────────────────────────────────────────────────────
// Same rule as the portal's mOrd: 'Mon YYYY', full month names ('September 2026'), 'Sept', and a bare
// month ('Nov') meaning BASE_YEAR 2026. Also accepts ISO 'YYYY-MM[-DD]'.
const MO = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MOF = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const BASE_YEAR = 2026;
export function monthOrd(s) {
  const t = String(s ?? '').trim();
  let m = /^(\d{4})-(\d{2})(?:-\d{2}.*)?$/.exec(t);
  if (m) return +m[2] >= 1 && +m[2] <= 12 ? +m[1] * 12 + (+m[2] - 1) : null;
  m = /^([A-Za-z]+)\.?(?:\s+(\d{4}))?$/.exec(t);
  if (!m) return null;
  const w = m[1].toLowerCase();
  const i = MO.findIndex((x, j) => w === x.toLowerCase() || w === MOF[j] || (j === 8 && w === 'sept'));
  return i < 0 ? null : (m[2] ? +m[2] : BASE_YEAR) * 12 + i;
}
const ordName = o => (o == null ? '—' : `${MO[o % 12]} ${Math.floor(o / 12)}`);
const isoDate = s => (/^\d{4}-\d{2}-\d{2}/.test(String(s || '')) ? String(s).slice(0, 10) : null);
const dayDiff = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

// ── Formatting ───────────────────────────────────────────────────────────────
const r2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
const usd = n => `${n < 0 ? '-' : ''}$${Math.abs(r2(n)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '—');

export class BrainUserError extends Error {}

// ── Data shaping ─────────────────────────────────────────────────────────────
const BOOKED = new Set(['Invoiced', 'Partial', 'Paid', 'Overdue']);
const OPEN = new Set(['Invoiced', 'Partial', 'Overdue']);

// Reduce the raw forecast_data row to the only things Brain may see. Raw AR rows never leave here:
// the returned objects carry no id, notes, entity, fee, interbank, ibPct, cash or source.
export function brainView(row, now = new Date()) {
  const ct = row.ct_map || {};
  const tomb = new Set(Object.keys((ct['__tomb__||ar_fcst'] || {}).ids || {}));
  const setting = (ct['__settings__||booksClosedThrough'] || {}).value;
  let booksClosed, booksClosedAuto = false;
  if (setting && monthOrd(setting) != null) booksClosed = monthOrd(setting);
  else { booksClosed = now.getUTCFullYear() * 12 + now.getUTCMonth() - 1; booksClosedAuto = true; }
  const today = now.toISOString().slice(0, 10), curOrd = now.getUTCFullYear() * 12 + now.getUTCMonth();

  const rows = [];
  for (const r of row.ar_fcst || []) {
    if (!r || tomb.has(String(r.id))) continue;
    const raw = String(r.client || '').trim();
    if (!raw || isInterco(raw)) continue;
    const fx = Number(r.fx) > 0 ? Number(r.fx) : 1;
    const amt = Number(r.amount);
    const incl = Number.isFinite(amt) && amt !== 0 ? amt * fx : Number(r.usdValue) || 0;
    const taxNum = Number(r.tax);
    const taxRecorded = r.tax !== undefined && r.tax !== null && r.tax !== '' && Number.isFinite(taxNum);
    const tax = taxRecorded ? taxNum * fx : 0;
    const status = r.status && String(r.status).trim() ? String(r.status).trim() : 'Draft';
    const paymentDate = isoDate(r.paymentDate);
    const invOrd = monthOrd(r.invoiceMonth) ?? monthOrd(r.invoiceDate);
    const cashOrd = monthOrd(r.cashMonth);
    rows.push({
      canon: canonicalOf(raw), raw, status,
      invOrd, cashOrd,
      payOrd: status === 'Paid' ? (paymentDate ? monthOrd(paymentDate) : cashOrd) : null,
      invoiceDate: isoDate(r.invoiceDate), dueDate: isoDate(r.dueDate), paymentDate,
      currency: String(r.currency || 'USD').toUpperCase(),
      incl: r2(incl), tax: r2(tax), excl: r2(incl - tax), taxRecorded,
    });
  }
  // Coverage: ar_fcst only holds invoices from a certain month on (older billing was never loaded). Every
  // response states that start month so a total is never read as lifetime billing.
  const ords = rows.filter(r => BOOKED.has(r.status) && r.invOrd != null).map(r => r.invOrd);
  const allOrds = rows.filter(r => r.invOrd != null).map(r => r.invOrd);
  const startOrd = ords.length ? Math.min(...ords) : allOrds.length ? Math.min(...allOrds) : null;
  return { rows, booksClosed, booksClosedAuto, updatedAt: row.updated_at || null, startOrd, today, curOrd };
}

export function clientIndex(view) {
  const idx = new Map();
  for (const r of view.rows) {
    if (!idx.has(r.canon)) idx.set(r.canon, new Set());
    idx.get(r.canon).add(r.raw);
  }
  return idx;
}

// Resolve Brain's client name to exactly one canonical client, or explain why not. Never returns data.
export function resolveClient(view, query) {
  const q = String(query || '').trim();
  if (!q || !norm(q).trim()) return { error: 'Please give a client name.' };
  if (isInterco(q)) return { error: 'That name is one of our own entities (intercompany). Intercompany billing is excluded from Brain — no client data to show.' };
  const idx = clientIndex(view);
  const names = [...idx.keys()];
  const aliasesOf = c => [c, ...(CLIENT_ALIASES[c] || []), ...idx.get(c)];
  // 1) exact canonical / alias / FP&A name
  const exact = names.filter(c => aliasesOf(c).some(a => norm(a) === norm(q)));
  if (exact.length === 1) return { client: exact[0] };
  // 2) query contains an alias as a whole word, or a name contains the query (case-insensitive substring)
  const cand = names.filter(c => aliasesOf(c).some(a => (norm(a).trim().length >= 3 && hasWord(q, a)) || norm(a).includes(norm(q).trim())));
  if (cand.length === 1) return { client: cand[0] };
  if (cand.length > 1) return { error: `"${q}" matches more than one client: ${cand.sort().join(', ')}. Please be more specific.` };
  // 3) a known Brain client with no FP&A rows yet
  const known = Object.keys(CLIENT_ALIASES).find(c => [c, ...CLIENT_ALIASES[c]].some(a => norm(a) === norm(q) || hasWord(q, a)));
  if (known) return { error: `No AR invoices are recorded in FP&A for ${known}${since(view)}.` };
  return { error: `No client found matching "${q}".` };
}

const since = view => (view.startOrd == null ? '' : ` since ${ordName(view.startOrd)}`);
function coverage(view) {
  return view.startOrd == null
    ? 'Coverage: no AR invoices are recorded in Indexed FP&A yet.'
    : `Coverage: AR records in Indexed FP&A start ${ordName(view.startOrd)}; earlier billing and payments are not covered, so totals are NOT lifetime figures.`;
}

function footer(view) {
  const bc = `${ordName(view.booksClosed)}${view.booksClosedAuto ? ' (auto)' : ''}`;
  const asOf = view.updatedAt ? new Date(view.updatedAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'unknown';
  return `\n\n---\n${coverage(view)}\nSource: Indexed FP&A · books closed through ${bc} · data as of ${asOf} · amounts in USD`;
}

function taxNote(rows) {
  const missing = rows.filter(r => !r.taxRecorded).length;
  if (!rows.length) return null;
  if (missing === rows.length) return 'Tax: no sales tax recorded in FP&A for these invoices — tax shown as $0, so tax-inclusive = tax-exclusive.';
  if (missing) return `Tax: no sales tax recorded in FP&A for ${missing} of ${rows.length} invoice(s) — tax shown as $0 for those.`;
  return null;
}
function currencyNote(rows) {
  const cur = [...new Set(rows.map(r => r.currency))].filter(c => c !== 'USD');
  return cur.length
    ? `Currency: all figures in USD. Invoices in ${cur.join(', ')} are converted at the FX rate recorded on each invoice.`
    : 'Currency: all figures in USD (all invoices issued in USD).';
}

const DEFS = [
  'Definitions: billed = invoice total issued to the client (excludes forecast/draft invoices);',
  'collected = amount the client paid, gross (before our payment-processing fees);',
  'tax-incl = invoice total incl. sales tax/VAT; tax-excl = tax-incl minus recorded tax; tax is $0 where none is recorded;',
  'data refresh = live read of Indexed FP&A; actuals are reconciled monthly from Xero when books close.',
  'Covers customer invoices and payments only.',
  'Coverage: FP&A AR records start at a fixed month (stated in every response); earlier billing is not included, so totals are not lifetime figures.',
].join(' ');

// ── Tool bodies (pure: view in, text out) ────────────────────────────────────

export function listClients(view) {
  const idx = clientIndex(view);
  const lines = ['## Clients with AR in Indexed FP&A', ''];
  [...idx.keys()].sort((a, b) => a.localeCompare(b)).forEach(c => {
    const fpa = [...idx.get(c)].filter(n => norm(n) !== norm(c)).sort();
    lines.push(`- **${c}**${fpa.length ? ` — FP&A name(s): ${fpa.join('; ')}` : ''}`);
  });
  lines.push('', 'Intercompany billing between our own entities is excluded.');
  return { text: lines.join('\n') + footer(view), count: idx.size };
}

function monthArg(v, label) {
  if (v === undefined || v === null || v === '') return null;
  const o = monthOrd(v);
  if (o == null) throw new BrainUserError(`Invalid ${label} "${v}" — use 'Mon YYYY', e.g. 'Mar 2026'.`);
  return o;
}

// Draft rows are planned invoices. Same rule as the portal's closedPipelineRows: a draft whose expected cash
// month is in a closed month is stale; otherwise it is still forecast inflow (by cash month, falling back to
// invoice month) — even if its planned invoice month has already passed.
const isUpcoming = (view, r) => r.status === 'Draft' && ((r.cashOrd ?? r.invOrd) ?? -1) > view.booksClosed;
// An open invoice counts toward the collection rate only once it is due: Overdue, a due date on/before today,
// or (no due date) its expected collection month has ended. Paid invoices always count.
const isDue = (view, r) => r.status === 'Paid' || r.status === 'Overdue'
  || (r.dueDate ? r.dueDate <= view.today : r.cashOrd != null ? r.cashOrd < view.curOrd : r.invOrd != null && r.invOrd < view.curOrd);

export function clientBilling(view, { client, from_month, to_month }) {
  const res = resolveClient(view, client);
  if (res.error) return { text: res.error + footer(view), count: 0 };
  const from = monthArg(from_month, 'from_month'), to = monthArg(to_month, 'to_month');
  const inRange = o => o != null && (from == null || o >= from) && (to == null || o <= to);
  const mine = view.rows.filter(r => r.canon === res.client);
  const billed = mine.filter(r => BOOKED.has(r.status) && inRange(r.invOrd));
  const paid = mine.filter(r => r.status === 'Paid' && inRange(r.payOrd));
  const partial = billed.filter(r => r.status === 'Partial');
  const drafts = mine.filter(r => isUpcoming(view, r) && inRange(r.invOrd));
  const undated = mine.filter(r => BOOKED.has(r.status) && r.invOrd == null).length;

  const months = new Map();
  const m = o => { if (!months.has(o)) months.set(o, { n: 0, excl: 0, tax: 0, incl: 0, cExcl: 0, cIncl: 0, cn: 0 }); return months.get(o); };
  billed.forEach(r => { const x = m(r.invOrd); x.n++; x.excl += r.excl; x.tax += r.tax; x.incl += r.incl; });
  paid.forEach(r => { const x = m(r.payOrd); x.cn++; x.cExcl += r.excl; x.cIncl += r.incl; });
  const T = { n: 0, excl: 0, tax: 0, incl: 0, cExcl: 0, cIncl: 0, cn: 0 };
  [...months.values()].forEach(x => Object.keys(T).forEach(k => { T[k] += x[k]; }));

  const range = from != null || to != null ? ` (${from != null ? ordName(from) : 'start'} – ${to != null ? ordName(to) : 'latest'})` : '';
  const lines = [`## ${res.client} — billing & collections${range}`, ''];
  if (!months.size) lines.push(`No billed or collected invoices in this period${from == null ? since(view) : ''}.`);
  else {
    lines.push('| Month | Invoices billed | Billed (tax-excl) | Tax | Billed (tax-incl) | Collected (tax-excl) | Collected (tax-incl) |', '|---|---|---|---|---|---|---|');
    [...months.keys()].sort((a, b) => a - b).forEach(o => {
      const x = months.get(o);
      lines.push(`| ${ordName(o)} | ${x.n} | ${usd(x.excl)} | ${usd(x.tax)} | ${usd(x.incl)} | ${usd(x.cExcl)} | ${usd(x.cIncl)} |`);
    });
    lines.push(`| **Total** | **${T.n}** | **${usd(T.excl)}** | **${usd(T.tax)}** | **${usd(T.incl)}** | **${usd(T.cExcl)}** | **${usd(T.cIncl)}** |`);
  }
  lines.push('', 'Billed is by invoice month; collected is by the month the client paid (payment date where recorded, otherwise the recorded collection month). Collected counts fully paid invoices only.');
  if (partial.length) lines.push(`Partially paid: ${partial.length} invoice(s) totalling ${usd(partial.reduce((s, r) => s + r.incl, 0))} (tax-incl) are partially paid — the amount received so far is not tracked here, so they are not counted in collected.`);
  if (drafts.length) lines.push(`Not included: ${drafts.length} forecast (not yet issued) invoice(s) in this period — see get_client_payment_history for upcoming invoices.`);
  if (undated) lines.push(`Not included: ${undated} issued invoice(s) with no invoice month recorded.`);
  const tn = taxNote(billed.concat(paid)); if (tn) lines.push(tn);
  lines.push(currencyNote(billed.concat(paid)));
  return { text: lines.join('\n') + footer(view), count: billed.length + paid.length };
}

export function clientPaymentHistory(view, { client }) {
  const res = resolveClient(view, client);
  if (res.error) return { text: res.error + footer(view), count: 0 };
  const mine = view.rows.filter(r => r.canon === res.client);
  const booked = mine.filter(r => BOOKED.has(r.status));
  const paid = booked.filter(r => r.status === 'Paid');
  const open = booked.filter(r => OPEN.has(r.status)).sort((a, b) => (a.invOrd ?? 0) - (b.invOrd ?? 0));
  const upcoming = mine.filter(r => isUpcoming(view, r))
    .sort((a, b) => (a.invOrd ?? a.cashOrd ?? 0) - (b.invOrd ?? b.cashOrd ?? 0));
  const sum = (a, k = 'incl') => a.reduce((s, r) => s + r[k], 0);

  const lines = [`## ${res.client} — payment history`, ''];
  if (!booked.length) lines.push(`No issued invoices recorded${since(view)}.`);
  else {
    const due = booked.filter(r => isDue(view, r));
    const notDue = booked.filter(r => !isDue(view, r));
    if (due.length) lines.push(`**Collection rate (invoices due so far):** ${paid.length} of ${due.length} due invoice(s) fully paid (${pct(paid.length, due.length)} by count) · ${usd(sum(paid))} of ${usd(sum(due))} (${pct(sum(paid), sum(due))} by value, tax-incl).`);
    else lines.push('**Collection rate:** not yet measurable — no invoice has fallen due yet.');
    if (notDue.length) lines.push(`**Open, not yet due:** ${notDue.length} invoice(s), ${usd(sum(notDue))} tax-incl — excluded from the collection rate.`);
    const both = paid.filter(r => r.invoiceDate && r.paymentDate);
    const dated = both.filter(r => r.paymentDate >= r.invoiceDate);
    const preDated = both.length - dated.length;
    const monthly = paid.filter(r => r.invOrd != null && r.payOrd != null);
    if (dated.length) {
      const d = dated.map(r => dayDiff(r.invoiceDate, r.paymentDate));
      lines.push(`**Time to pay:** average ${Math.round(d.reduce((s, v) => s + v, 0) / d.length)} days from invoice date to payment date (${dated.length} invoice(s) with both dates recorded).`);
    }
    if (preDated) lines.push(`**Time to pay (days):** ${preDated} paid invoice(s) excluded because the recorded payment date is before the invoice date (prepayment or a data-entry issue).`);
    if (monthly.length) {
      const d = monthly.map(r => Math.max(0, r.payOrd - r.invOrd));
      lines.push(`**Time to pay (month granularity):** average ${(d.reduce((s, v) => s + v, 0) / d.length).toFixed(1)} month(s) from invoice month to payment month across ${monthly.length} paid invoice(s); ${d.filter(v => v === 0).length} paid in the invoice month, ${d.filter(v => v === 1).length} the month after, ${d.filter(v => v >= 2).length} two or more months later.`);
    }
    const det = paid.filter(r => r.dueDate && r.paymentDate);
    if (det.length) {
      const onTime = det.filter(r => r.paymentDate <= r.dueDate).length;
      lines.push(`**On time:** ${onTime} of ${det.length} paid invoice(s) with a due date were paid on or before it (${pct(onTime, det.length)}).`);
    } else lines.push('**On time:** not determinable — FP&A has no due date + payment date pair for these invoices.');
    const overdue = open.filter(r => r.status === 'Overdue').length;
    if (overdue) lines.push(`**Currently overdue:** ${overdue} invoice(s).`);
  }

  lines.push('', `### Open invoices (${open.length})`);
  if (!open.length) lines.push('None.');
  else {
    lines.push('| Invoice month | Status | Tax-excl | Tax | Tax-incl | Due date | Expected collection month |', '|---|---|---|---|---|---|---|');
    open.forEach(r => lines.push(`| ${ordName(r.invOrd)} | ${r.status === 'Partial' ? 'Partially paid' : r.status} | ${usd(r.excl)} | ${usd(r.tax)} | ${usd(r.incl)} | ${r.dueDate || '—'} | ${ordName(r.cashOrd)} |`));
    lines.push(`Total open: ${usd(sum(open, 'excl'))} tax-excl · ${usd(sum(open))} tax-incl (full invoice value; for partially paid invoices the amount already received is not tracked here). Expected collection month is our internal estimate.`);
  }

  lines.push('', `### Upcoming invoices — FORECAST, not yet issued (${upcoming.length})`);
  if (!upcoming.length) lines.push('None planned.');
  else {
    lines.push('| Planned invoice month | Tax-excl | Tax | Tax-incl | Expected collection month |', '|---|---|---|---|---|');
    upcoming.forEach(r => lines.push(`| ${ordName(r.invOrd)}${r.invOrd != null && r.invOrd <= view.booksClosed ? ' (planned date passed, not yet issued)' : ''} | ${usd(r.excl)} | ${usd(r.tax)} | ${usd(r.incl)} | ${ordName(r.cashOrd)} |`));
    lines.push(`Forecast total: ${usd(sum(upcoming))} tax-incl. These are planned amounts and may change; they are not included in billed or collection figures.`);
  }

  const last = paid.slice().sort((a, b) => (b.payOrd ?? -1) - (a.payOrd ?? -1) || (b.invOrd ?? -1) - (a.invOrd ?? -1)).slice(0, 12);
  lines.push('', `### Last ${last.length} paid invoice(s)`);
  if (!last.length) lines.push('None yet.');
  else {
    lines.push('| Invoice month | Paid (date or month) | Tax-excl | Tax-incl |', '|---|---|---|---|');
    last.forEach(r => lines.push(`| ${ordName(r.invOrd)} | ${r.paymentDate || ordName(r.payOrd)} | ${usd(r.excl)} | ${usd(r.incl)} |`));
  }
  const all = booked.concat(upcoming);
  lines.push('');
  const tn = taxNote(all); if (tn) lines.push(tn);
  lines.push(currencyNote(all));
  return { text: lines.join('\n') + footer(view), count: booked.length + upcoming.length };
}

// ── MCP server ───────────────────────────────────────────────────────────────

const GENERIC_ERROR = 'Sorry — Indexed FP&A data is temporarily unavailable. Please try again shortly.';

// fetchRow: async () => forecast_data row (only ar_fcst, ct_map, updated_at are used).
// who: token label of the caller, for the audit log.
export function buildBrainServer({ fetchRow, who }) {
  const server = new McpServer({ name: 'indexed-fpa-brain', version: '1.0.0' });

  const wrap = (tool, fn) => async (args = {}) => {
    const ts = new Date().toISOString();
    try {
      const view = brainView(await fetchRow());
      const out = fn(view, args);
      console.log(JSON.stringify({ audit: 'brain', ts, who, tool, client: args.client ?? null, from: args.from_month ?? null, to: args.to_month ?? null, rows: out.count }));
      return { content: [{ type: 'text', text: out.text }] };
    } catch (e) {
      const user = e instanceof BrainUserError;
      console.log(JSON.stringify({ audit: 'brain', ts, who, tool, client: args.client ?? null, rows: 0, error: user ? 'bad_input' : 'internal' }));
      if (!user) console.error('brain tool error:', tool, e?.message || e);
      return { isError: true, content: [{ type: 'text', text: user ? e.message : GENERIC_ERROR }] };
    }
  };

  const clientArg = z.string().min(1).max(200).describe("Client name as Brain knows it, e.g. 'RecNation', 'PEL', 'Growth Horizons WM' (case-insensitive; FP&A legal names also work)");

  server.tool(
    'list_clients',
    `Read-only. Lists the client names that have AR (invoices) in Indexed FP&A, with the FP&A/Xero names each one maps to. No amounts. ${DEFS}`,
    {},
    wrap('list_clients', view => listClients(view)),
  );

  server.tool(
    'get_client_billing',
    `Read-only. Month-by-month billing and collections for ONE client: invoices billed (tax-excl, tax, tax-incl) by invoice month and amount collected by payment month, with totals. Partially paid and forecast invoices are noted but not counted. ${DEFS}`,
    {
      client: clientArg,
      from_month: z.string().max(20).optional().describe("First month to include, 'Mon YYYY' (e.g. 'Jan 2026')"),
      to_month: z.string().max(20).optional().describe("Last month to include, 'Mon YYYY'"),
    },
    wrap('get_client_billing', (view, a) => clientBilling(view, a)),
  );

  server.tool(
    'get_client_payment_history',
    `Read-only. Payment behaviour for ONE client: collection rate (count and value), time from invoice to payment (in days where invoice and payment dates are recorded, otherwise in months), on-time rate where due dates exist, open invoices with their expected collection month, upcoming FORECAST invoices (planned, not yet issued), and the last 12 paid invoices. ${DEFS}`,
    { client: clientArg },
    wrap('get_client_payment_history', (view, a) => clientPaymentHistory(view, a)),
  );

  return server;
}
