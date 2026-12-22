#!/usr/bin/env node
"use strict";

/**
 * billcom.js — minimal BILL (Bill.com) v3 API CLI (gateway.prod.bill.com /
 * gateway.stage.bill.com).
 *
 * Zero npm dependencies; uses Node's global `fetch` (Node 18+). Inside the
 * MarvinOS sandbox `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY` route every request
 * through the mbx-proxy sidecar, which mints the BILL access token (OAuth2
 * client_credentials: the vaulted developer-app Client ID + Client Secret are
 * POSTed to https://auth.bill.com/authx/token, sandbox auth.stage.bill.com;
 * 1-hour token, refreshed before expiry) and swaps the
 * `Authorization: Bearer proxy-internal` sentinel for the real token. There
 * are no devKey / sessionId headers. This script never sees or stores a
 * credential or a token — do not add token handling here.
 *
 * API facts this script leans on (https://developer.bill.com, OpenAPI
 * https://developer.bill.com/openapi/bill-v3-api.json):
 *   - JSON over HTTPS; errors are a JSON ARRAY of {timestamp, code BDC_xxxx,
 *     severity, category, message} with a real HTTP status;
 *   - rate limits: 20,000 calls / hour per app (BDC_1144), 3 concurrent
 *     requests per organization (BDC_1322) — 429 / 5xx / BDC_1322 are retried
 *     with a bounded backoff;
 *   - lists take max 1-100 (default 20), page (opaque nextPage token),
 *     filters=<field>:<op>:<value>[,…] and sort=<field>:asc|desc and answer
 *     {results[], nextPage, prevPage}; a missing nextPage ends the walk;
 *   - 401 = token rejected (expired secret, deactivated app, wrong
 *     environment; the proxy re-mints once), BDC_1361 = untrusted session
 *     (MFA-protected operation — payments, auto-pay, bank accounts); apps
 *     created with the "Accounting data access" scope get 403 / a BDC error
 *     on payment and funding-account endpoints;
 *   - money is a decimal number in the org's base currency; dates YYYY-MM-DD;
 *     times ISO-8601 UTC.
 *
 * Usage: node billcom.js <resource> <action> [args] [--flags]   (see --help)
 */

const fs = require("fs");
const path = require("path");

const pkg = { name: "MarvinOS-BillCom", version: "0.1.0" };

const PRODUCTION_API = "https://gateway.prod.bill.com/connect/v3";
const SANDBOX_API = "https://gateway.stage.bill.com/connect/v3";
const BASE_URL_RE = /^https:\/\/gateway\.(prod|stage)\.bill\.com(\/connect(\/v3)?)?\/?$/;
const SENTINEL = "proxy-internal";

const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 20;
const MAX_UPLOAD_BYTES = 6 * 1024 * 1024;
const CLASSIFICATION_KINDS = ["chart-of-accounts", "items", "departments", "locations", "jobs", "accounting-classes", "employees"];
const APPROVAL_ACTIONS = ["APPROVE", "DENY"];
const RETRYABLE_CODES = new Set(["BDC_1322"]); // concurrency limit — transient
const RATE_LIMIT_CODES = new Set(["BDC_1144", "BDC_1322"]);

// Retry policy for 429 / 5xx / BDC_1322: bounded attempts, Retry-After honoured but capped.
const RETRY = { maxAttempts: 4, baseDelayMs: 1000, maxDelayMs: 20000 };

const HELP = `billcom — BILL (Bill.com) v3 API CLI (auth injected by mbx-proxy)

Usage: node billcom.js <resource> <action> [args] [--flags]

Session
  health                                     GET /health — is the API up (unauthenticated)
  whoami                                     GET /login/session — organizationId, userId, mfaStatus (documented for
                                             sessionId logins; UNVERIFIED with a Bearer token — fall back to org <organizationId>)
  org [organizationId]                       GET /organizations/{organizationId} (id from /login/session when omitted)

AP (accounts payable)
  vendors list [list flags]                  List vendors (id begins with 009)
  vendors get <vendorId>                     One vendor
  vendors create --body '{json}' | --file vendor.json --allow-write
                                             WRITE: create a vendor (name + address required)
  vendors update <vendorId> --body '{json}' | --file patch.json --allow-write
                                             WRITE: PATCH a vendor
  vendors archive <vendorId> --allow-write   WRITE: archive a vendor (restore is done in BILL)
  bills list [list flags]                    List bills (id begins with 00n); line items are embedded
  bills get <billId>                         One bill
  bills create --body '{json}' | --file bill.json --allow-write
                                             WRITE: create a bill (vendorId, dueDate, invoice{invoiceNumber,
                                             invoiceDate}, billLineItems[] required)
  bills update <billId> --body '{json}' | --file patch.json --allow-write
                                             WRITE: PATCH a bill (details / existing line items)
  bills archive <billId> --allow-write       WRITE: archive a bill
  bills pending-approvals                    Bills waiting for the API user's approval
  bills approve <billId>... [--deny] [--comment "..."] --allow-write
                                             WRITE: approve (or --deny) bills as the API user
  payments list [list flags]                 List AP payments (money sent to vendors)
  payments get <paymentId>                   One payment
  payments create --body '{json}' | --file payment.json --allow-write
                                             WRITE: create a payment (amount, fundingAccount, processingOptions
                                             required). Needs a "Full access" app AND an MFA-trusted session —
                                             BILL usually answers 403 / BDC_1361; hand it to a person in that case.
  vendor-credits list [list flags]           List vendor credits
  vendor-credits get <vendorCreditId>        One vendor credit
  recurring-bills list [list flags]          Recurring bill templates

AR (accounts receivable)
  customers list [list flags]                List customers (id begins with 0cu)
  customers get <customerId>                 One customer
  invoices list [list flags]                 List invoices (id begins with 00e); line items are embedded
  invoices get <invoiceId>                   One invoice
  invoices create --body '{json}' | --file invoice.json --allow-write
                                             WRITE: create an invoice (customer{id}, invoiceLineItems[] required)
  invoices update <invoiceId> --body '{json}' | --file patch.json --allow-write
                                             WRITE: PATCH an invoice
  received-payments list [list flags]        List received (AR) payments
  received-payments get <receivedPaymentId>  One received payment
  credit-memos list [list flags]             List credit memos
  credit-memos get <creditMemoId>            One credit memo

Reference data
  accounts list [list flags]                 Chart of accounts (GL accounts)
  classifications <kind> list [list flags]   kind: ${CLASSIFICATION_KINDS.join(" | ")}
  funding-accounts list [list flags]         Organization bank accounts that fund payments
  users list [list flags]                    Organization users
  documents list <billId> [list flags]       Documents attached to a bill (downloadLink per document)
  documents get <documentId>                 One document's details
  documents upload <billId> <file> [--name file.pdf] --allow-write
                                             WRITE: attach a file (≤ 6 MB) to a bill

List flags (every "list" command)
  --max 100           page size 1-${MAX_PAGE_SIZE} (BILL default is 20; the CLI asks for ${DEFAULT_PAGE_SIZE})
  --page <token>      start from a nextPage / prevPage token
  --all               follow nextPage until BILL stops returning one (bounded by --max-pages, default ${DEFAULT_MAX_PAGES})
  --max-pages 20      upper bound for --all
  --filter "field:op:value[,field:op:value]"   passed through as filters= (ops eq ne gt gte lt lte in nin sw fz;
                      e.g. --filter 'updatedTime:gte:"2026-01-01T00:00:00.000Z"' or --filter archived:eq:false)
  --sort "field:asc|desc[,…]"                  passed through as sort=

Conventions
  --allow-write  required for every write; only pass it when the user explicitly asked
  --dry-run      print the request that would be sent (method, url, headers, body) and exit without calling
  --json         print the raw API response (disables the small summaries the CLI adds, such as counts)
  --compact      single-line JSON (default is pretty-printed)
  --body <json> / --file <path>   raw JSON body for the create / update commands
  --base-url <url> or BILLCOM_BASE_URL   ${PRODUCTION_API} (default) or ${SANDBOX_API}
                                         (sandbox); accepted as host, host/connect or host/connect/v3

Exit codes
  0 ok · 1 API error (incl. 400 validation, 403, 404, BDC_1361 untrusted session) · 2 usage error · 3 network
  error · 4 auth (401/407: connect / update the Bill.com app credentials on the Bill.com App page) · 5 refused write
  (re-run with --allow-write only when the user explicitly asked) · 6 rate limited / BILL unavailable after
  ${RETRY.maxAttempts} attempts (429 / 5xx / BDC_1322 are retried automatically, honouring Retry-After; BDC_1144 is the
  hourly cap and is not retried)

Examples
  node billcom.js whoami
  node billcom.js vendors list --filter 'name:sw:"Acme"' --sort name:asc
  node billcom.js bills list --all --filter 'paymentStatus:eq:UNPAID' --sort dueDate:asc --compact
  node billcom.js bills get 00n01ABCDEFGHIJKLMNO
  node billcom.js bills create --file ./bill.json --dry-run
  node billcom.js bills approve 00n01ABCDEFGHIJKLMNO --comment "ok to pay" --allow-write
  node billcom.js invoices list --filter 'updatedTime:gte:"2026-01-01T00:00:00.000Z"' --all
  node billcom.js classifications departments list
  node billcom.js documents upload 00n01ABCDEFGHIJKLMNO ./invoice.pdf --allow-write
  BILLCOM_BASE_URL=${SANDBOX_API} node billcom.js vendors list
`;

// ---------------------------------------------------------------------------
// arg parsing
// ---------------------------------------------------------------------------

const BOOLEAN_FLAGS = new Set(["allow-write", "dry-run", "json", "compact", "all", "deny", "help", "h"]);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    const m = /^--([a-zA-Z][a-zA-Z0-9-]*)(?:=(.*))?$/.exec(a);
    if (!m) {
      positional.push(a);
      continue;
    }
    const key = m[1];
    if (m[2] !== undefined) {
      flags[key] = m[2];
    } else if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true;
    } else if (i + 1 < argv.length && !/^--[a-zA-Z]/.test(argv[i + 1])) {
      flags[key] = argv[++i];
    } else {
      flags[key] = true;
    }
  }
  return { positional, flags };
}

class UsageError extends Error {
  constructor(msg) {
    super(msg);
    this.code = 2;
  }
}

function fail(msg, code = 2) {
  process.stderr.write(`billcom: ${msg}\n`);
  process.exit(code);
}

function note(msg) {
  process.stderr.write(`billcom: ${msg}\n`);
}

function str(v) {
  return v === undefined || v === true ? undefined : String(v);
}

function int(v, label, fallback) {
  if (v === undefined || v === true) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n)) throw new UsageError(`${label} must be an integer`);
  return n;
}

function requireArg(v, label) {
  if (v === undefined || v === true || String(v).trim() === "") throw new UsageError(`missing <${label}>`);
  return String(v).trim();
}

function enc(s) {
  return encodeURIComponent(String(s));
}

// ---------------------------------------------------------------------------
// pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/**
 * Normalise --base-url / BILLCOM_BASE_URL to `https://gateway.<env>.bill.com/connect/v3`.
 * Accepts the bare host, host/connect or host/connect/v3 (trailing slash ok);
 * anything that is not a BILL gateway is a usage error.
 */
function resolveBaseUrl(value) {
  if (value === undefined || value === null || String(value).trim() === "") return PRODUCTION_API;
  const v = String(value).trim().replace(/\/+$/, "");
  const m = BASE_URL_RE.exec(v + "/");
  if (!m) throw new UsageError(`base URL "${value}" is not a BILL gateway (expected ${PRODUCTION_API} or ${SANDBOX_API})`);
  return `https://gateway.${m[1]}.bill.com/connect/v3`;
}

/** Parse a JSON object from text; arrays and scalars are rejected. */
function parseJsonObject(text, label) {
  let v;
  try {
    v = JSON.parse(text);
  } catch (e) {
    throw new UsageError(`${label}: invalid JSON (${e.message})`);
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new UsageError(`${label}: expected a JSON object`);
  return v;
}

/** Build the query for a list call from the common list flags; validates bounds. */
function listQuery(flags) {
  const max = int(flags.max, "--max", DEFAULT_PAGE_SIZE);
  if (max < 1 || max > MAX_PAGE_SIZE) throw new UsageError(`--max must be 1-${MAX_PAGE_SIZE}`);
  const filters = str(flags.filter);
  if (filters !== undefined && !/^[^:]+:[a-z]+:.+/.test(filters)) throw new UsageError(`--filter must look like field:op:value (e.g. archived:eq:false), got "${filters}"`);
  const sort = str(flags.sort);
  if (sort !== undefined && !/^[A-Za-z0-9_.]+(:(asc|desc))?(,[A-Za-z0-9_.]+(:(asc|desc))?)*$/.test(sort)) throw new UsageError(`--sort must look like field:asc|desc[,field:asc|desc], got "${sort}"`);
  return { max, page: str(flags.page), filters, sort };
}

/** Require a body object with the given top-level keys present (client-side sanity check before any call). */
function requireKeys(body, keys, label) {
  const missing = keys.filter((k) => body[k] === undefined || body[k] === null || body[k] === "");
  if (missing.length) throw new UsageError(`${label}: body is missing ${missing.join(", ")}`);
  return body;
}

/** Body for POST /bill-approvals/actions: one entry per bill id, de-duplicated. */
function buildApprovalBody(ids, { deny, comment } = {}) {
  const unique = [...new Set((ids || []).map((s) => String(s).trim()).filter(Boolean))];
  if (!unique.length) throw new UsageError("bills approve: pass at least one <billId>");
  const action = deny ? "DENY" : "APPROVE";
  if (!APPROVAL_ACTIONS.includes(action)) throw new UsageError("bills approve: action must be APPROVE or DENY");
  if (comment !== undefined && String(comment).length > 500) throw new UsageError("bills approve: --comment must be ≤ 500 characters");
  return unique.map((billId) => ({ billId, action, ...(comment !== undefined ? { comment: String(comment) } : {}) }));
}

/** Error code from a BILL failure body (a JSON array of BdcError, or {errors:[…]} defensively). */
function errorCode(body) {
  if (Array.isArray(body) && body[0] && typeof body[0].code === "string") return body[0].code;
  if (body && Array.isArray(body.errors) && body.errors[0] && typeof body.errors[0].code === "string") return body.errors[0].code;
  if (body && typeof body.code === "string") return body.code;
  return undefined;
}

/**
 * Delay before retry `attempt` (1-based) of a 429 / 5xx. Honours a numeric
 * or HTTP-date Retry-After header, otherwise exponential backoff; always
 * bounded by RETRY.maxDelayMs.
 */
function retryDelayMs(attempt, retryAfter, policy = RETRY, now = Date.now()) {
  let ms;
  if (retryAfter !== undefined && retryAfter !== null && String(retryAfter).trim() !== "") {
    const s = String(retryAfter).trim();
    if (/^\d+$/.test(s)) ms = Number(s) * 1000;
    else {
      const t = Date.parse(s);
      if (!Number.isNaN(t)) ms = t - now;
    }
  }
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) ms = policy.baseDelayMs * 2 ** (attempt - 1);
  return Math.min(policy.maxDelayMs, Math.max(0, Math.round(ms)));
}

/** Is this response worth retrying? 429, 5xx, or BILL's concurrency limit (BDC_1322) at any status. */
function isRetryable(status, body) {
  if (status === 429 || (status >= 500 && status <= 599)) return true;
  const code = errorCode(body);
  return code !== undefined && RETRYABLE_CODES.has(code);
}

/**
 * Map a failed call to an exit code + guidance. 401/407/BDC_1109 → 4
 * (reconnect), exhausted 429/5xx/rate-limit codes → 6, everything else → 1.
 */
function classifyFailure(result) {
  const status = result && result.status;
  const code = errorCode(result && result.body);
  if (status === 407 || status === 401 || code === "BDC_1109") {
    return { code: 4, note: `${status}${code ? ` ${code}` : ""} — no Bill.com connection, or BILL rejected the access token (the proxy re-mints it once; a persistent 401 means the client secret expired — BILL secrets last 2 years — the app was deactivated in BILL, or the credentials belong to the other environment: sandbox vs production). Ask an org admin to connect / update the developer app's Client ID + Client Secret on the Bill.com App page in MarvinOS. Never ask for these in chat.` };
  }
  if (code === "BDC_1101" || code === "BDC_1102") {
    return { code: 4, note: `${code} — BILL rejected the credential (${code === "BDC_1101" ? "user name / password" : "developer key"} — a legacy login error; this app uses OAuth client credentials, so the connection is misconfigured). The org admin must update the connection on the Bill.com App page.` };
  }
  if (status === 429 || (code && RATE_LIMIT_CODES.has(code))) {
    return { code: 6, note: `${status}${code ? ` ${code}` : ""} — ${code === "BDC_1144" ? "hourly cap reached (20,000 calls per app per hour); wait for the next hour" : "still rate limited after retries (3 concurrent requests per organization); wait before retrying"}. Do not loop.` };
  }
  if (status >= 500) return { code: 6, note: `${status} — BILL is unavailable after ${RETRY.maxAttempts} attempts. Check \`health\`, then retry later.` };
  if (code === "BDC_1361") return { code: 1, note: "BDC_1361 untrusted session — this operation (creating payments, enabling auto-pay, adding bank accounts) needs an MFA-trusted session, which a client-credentials token does not carry. A person must do it in the BILL web app." };
  if (status === 403) return { code: 1, note: `403 ${code || "forbidden"} — the connected app may not do this: either it was created with the \"Accounting data access\" scope (no payment creation / funding-account updates — a new app with \"Full access to my BILL org(s)\" is needed) or the user who created it lacks the BILL permission (an admin grants it in BILL → Settings → Users).` };
  if (status === 404) return { code: 1, note: `404 ${code || "not found"} — no such id in the connected organization (sandbox and production share no data; BDC_1121 = unsupported path).` };
  if (status === 400) return { code: 1, note: `400 ${code || "bad request"} — BILL rejected the request body or query; read message/params in the error array.` };
  return { code: 1 };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function baseHeaders() {
  return {
    Authorization: `Bearer ${SENTINEL}`,
    Accept: "application/json",
    "User-Agent": `${pkg.name}/${pkg.version}`,
  };
}

function withQuery(url, params) {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === "" || v === false) continue;
    u.searchParams.set(k, String(v));
  }
  return u.toString();
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One API call with bounded retries on 429 / 5xx / BDC_1322. Resolves to
 * {ok, status, url, body, proxyHint?, attempts}; never throws on HTTP
 * errors. Throws {code: 3} on a network failure. `fetchImpl` / `sleep` /
 * `baseUrl` are injectable for tests. `rawBody` + `contentType` send bytes
 * as-is (document upload); `body` is JSON-encoded.
 */
async function request(method, apiPath, { query, body, rawBody, contentType, fetchImpl = fetch, sleep = sleepMs, policy = RETRY, onRetry, baseUrl = PRODUCTION_API } = {}) {
  const url = withQuery(`${baseUrl}${apiPath}`, query);
  const init = { method, headers: baseHeaders() };
  if (rawBody !== undefined) {
    init.headers["Content-Type"] = contentType || "application/octet-stream";
    init.body = rawBody;
  } else if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let attempt = 0;
  for (;;) {
    attempt++;
    let res;
    try {
      res = await fetchImpl(url, init);
    } catch (e) {
      const err = new Error(`network error calling ${url}: ${e.message}`);
      err.code = 3;
      throw err;
    }
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    const hint = res.headers && typeof res.headers.get === "function" ? res.headers.get("x-marvinos-proxy-hint") : null;
    const result = { ok: res.ok, status: res.status, url, body: data, attempts: attempt, ...(hint ? { proxyHint: hint } : {}) };
    if (res.ok || !isRetryable(res.status, data) || attempt >= policy.maxAttempts) return result;
    const retryAfter = res.headers && typeof res.headers.get === "function" ? res.headers.get("retry-after") : null;
    const delay = retryDelayMs(attempt, retryAfter, policy);
    if (onRetry) onRetry({ status: res.status, code: errorCode(data), attempt, delay, retryAfter });
    await sleep(delay);
  }
}

/**
 * Walk a BILL list endpoint: GET `apiPath` with {max, page, filters, sort},
 * following `nextPage` while `all` is set (bounded by maxPages). Resolves to
 * {pages, results, nextPage, truncated, last}. `requestImpl` is injectable
 * for tests; it must resolve to a successful request() result or throw.
 */
async function paginate(apiPath, { query = {}, all = false, maxPages = DEFAULT_MAX_PAGES, requestImpl = call, onPage } = {}) {
  const results = [];
  let page = query.page;
  let pages = 0;
  let last;
  let truncated = false;
  const seen = new Set();
  for (;;) {
    last = await requestImpl("GET", apiPath, { query: { ...query, page } });
    pages++;
    results.push(...(Array.isArray(last && last.results) ? last.results : []));
    if (onPage) onPage({ page: pages, count: results.length });
    const next = last && typeof last.nextPage === "string" && last.nextPage ? last.nextPage : undefined;
    if (!all || !next) break;
    if (seen.has(next) || next === page) break; // defensive: a repeated token would loop forever
    seen.add(next);
    if (pages >= maxPages) {
      truncated = true;
      break;
    }
    page = next;
  }
  return { pages, results, nextPage: last && last.nextPage !== undefined ? last.nextPage : null, truncated, last };
}

let activeBaseUrl = PRODUCTION_API;

/** CLI wrapper: run the request, print + exit on failure, return the body on success. */
async function call(method, apiPath, opts = {}) {
  let result;
  try {
    result = await request(method, apiPath, {
      baseUrl: activeBaseUrl,
      ...opts,
      onRetry: ({ status, code, attempt, delay }) => note(`${status}${code ? ` ${code}` : ""} on attempt ${attempt} — retrying in ${delay} ms`),
    });
  } catch (e) {
    if (e.code === 3) fail(e.message, 3);
    throw e;
  }
  if (!result.ok) {
    const { ok, attempts, ...err } = result;
    process.stderr.write(JSON.stringify(err, null, 2) + "\n");
    const c = classifyFailure(result);
    if (c.note) note(c.note);
    process.exit(c.code);
  }
  return result.body;
}

// ---------------------------------------------------------------------------
// output + input
// ---------------------------------------------------------------------------

function print(data, flags) {
  process.stdout.write(flags.compact ? JSON.stringify(data) + "\n" : JSON.stringify(data, null, 2) + "\n");
}

function readInput(spec) {
  if (spec === "-") return fs.readFileSync(0, "utf8");
  try {
    return fs.readFileSync(spec, "utf8");
  } catch (e) {
    throw new UsageError(`cannot read ${spec}: ${e.message}`);
  }
}

/** Raw body from --body '<json>' or --file <path> (required for the create / update commands). */
function bodyFromFlags(flags, label) {
  if (flags.body !== undefined && flags.file !== undefined) throw new UsageError(`${label}: pass either --body or --file, not both`);
  if (flags.body !== undefined) return parseJsonObject(requireArg(flags.body, "--body"), `${label}: --body`);
  if (flags.file !== undefined) return parseJsonObject(readInput(requireArg(flags.file, "--file")), `${label}: --file`);
  throw new UsageError(`${label}: a JSON body is required (--body '<json>' or --file <path>)`);
}

function requireWrite(flags, what) {
  if (flags["dry-run"]) return;
  if (!flags["allow-write"]) {
    fail(`${what} changes the BILL organization — re-run with --allow-write only if the user explicitly asked for this change (or --dry-run to preview)`, 5);
  }
}

function dryRun(method, apiPath, body, flags, { query, contentType, rawBytes } = {}) {
  const headers = { ...baseHeaders() };
  if (rawBytes !== undefined) headers["Content-Type"] = contentType || "application/octet-stream";
  else if (body !== undefined) headers["Content-Type"] = "application/json";
  print({ dryRun: true, method, url: withQuery(`${activeBaseUrl}${apiPath}`, query), headers, ...(body !== undefined ? { body } : {}), ...(rawBytes !== undefined ? { bodyBytes: rawBytes } : {}) }, flags);
}

// ---------------------------------------------------------------------------
// generic list / get
// ---------------------------------------------------------------------------

async function listCommand(apiPath, label, flags) {
  const query = listQuery(flags);
  const maxPages = int(flags["max-pages"], "--max-pages", DEFAULT_MAX_PAGES);
  if (maxPages < 1) throw new UsageError("--max-pages must be ≥ 1");
  const walk = await paginate(apiPath, { query, all: !!flags.all, maxPages });
  if (walk.truncated) note(`stopped after ${maxPages} page(s) with more available — resume with --page ${walk.nextPage}`);
  if (flags.json && !flags.all) return print(walk.last, flags);
  const extras = {};
  for (const k of ["count", "totalDueAmount", "totalAmount"]) if (walk.last && walk.last[k] !== undefined) extras[k] = walk.last[k];
  print({ resource: label, ...(query.filters ? { filters: query.filters } : {}), ...(query.sort ? { sort: query.sort } : {}), pages: walk.pages, returned: walk.results.length, ...extras, results: walk.results, nextPage: walk.nextPage ?? null, prevPage: walk.last && walk.last.prevPage !== undefined ? walk.last.prevPage : null }, flags);
}

function listFor(apiPath, label) {
  return (pos, flags) => listCommand(apiPath, label, flags);
}

function getFor(apiPath, idLabel) {
  return async (pos, flags) => {
    const id = requireArg(pos[2], idLabel);
    print(await call("GET", `${apiPath}/${enc(id)}`), flags);
  };
}

function createFor(apiPath, label, requiredKeys) {
  return async (pos, flags) => {
    const body = requireKeys(bodyFromFlags(flags, label), requiredKeys, label);
    requireWrite(flags, label);
    if (flags["dry-run"]) return dryRun("POST", apiPath, body, flags);
    print(await call("POST", apiPath, { body }), flags);
  };
}

function updateFor(apiPath, label, idLabel) {
  return async (pos, flags) => {
    const id = requireArg(pos[2], idLabel);
    const body = bodyFromFlags(flags, label);
    if (!Object.keys(body).length) throw new UsageError(`${label}: body must set at least one field`);
    requireWrite(flags, label);
    if (flags["dry-run"]) return dryRun("PATCH", `${apiPath}/${enc(id)}`, body, flags);
    print(await call("PATCH", `${apiPath}/${enc(id)}`, { body }), flags);
  };
}

function archiveFor(apiPath, label, idLabel) {
  return async (pos, flags) => {
    const id = requireArg(pos[2], idLabel);
    requireWrite(flags, label);
    if (flags["dry-run"]) return dryRun("POST", `${apiPath}/${enc(id)}/archive`, undefined, flags);
    print(await call("POST", `${apiPath}/${enc(id)}/archive`), flags);
  };
}

// ---------------------------------------------------------------------------
// specific commands
// ---------------------------------------------------------------------------

async function cmdHealth(pos, flags) {
  print(await call("GET", "/health"), flags);
}

// GET /login/session is documented for sessionId logins; whether it answers for
// an OAuth Bearer token is UNVERIFIED (README). Keep it, but tell the agent to
// fall back to `org <organizationId>` when it fails while other reads work.
async function cmdWhoami(pos, flags) {
  print(await call("GET", "/login/session"), flags);
}

async function cmdOrg(pos, flags) {
  let id = pos[1];
  if (!id) {
    const session = await call("GET", "/login/session");
    id = session && session.organizationId;
    if (!id) fail("GET /login/session returned no organizationId — pass the organization id (begins with 008) explicitly: org <organizationId>", 1);
  }
  print(await call("GET", `/organizations/${enc(id)}`), flags);
}

async function cmdBillsPendingApprovals(pos, flags) {
  const raw = await call("GET", "/bill-approvals/pending-user-approvals");
  if (flags.json) return print(raw, flags);
  const bills = (raw && raw.bills) || [];
  print({ count: bills.length, bills }, flags);
}

async function cmdBillsApprove(pos, flags) {
  const body = buildApprovalBody(pos.slice(2), { deny: !!flags.deny, comment: str(flags.comment) });
  requireWrite(flags, `bills ${flags.deny ? "deny" : "approve"}`);
  if (flags["dry-run"]) return dryRun("POST", "/bill-approvals/actions", body, flags);
  print(await call("POST", "/bill-approvals/actions", { body }), flags);
}

async function cmdPaymentsCreate(pos, flags) {
  const body = requireKeys(bodyFromFlags(flags, "payments create"), ["amount", "fundingAccount", "processingOptions"], "payments create");
  requireWrite(flags, "payments create");
  note("warning: creating a payment needs a \"Full access\" BILL app AND an MFA-trusted session; a client-credentials token is not MFA-trusted, so BILL may answer 403 or BDC_1361 — a person then has to pay in the BILL web app");
  if (flags["dry-run"]) return dryRun("POST", "/payments", body, flags);
  print(await call("POST", "/payments", { body }), flags);
}

async function cmdClassifications(pos, flags) {
  const kind = requireArg(pos[1], "kind");
  if (!CLASSIFICATION_KINDS.includes(kind)) throw new UsageError(`classifications kind must be one of ${CLASSIFICATION_KINDS.join(", ")}`);
  const action = pos[2] || "list";
  if (action !== "list") throw new UsageError(`unknown action "${action}" for classifications ${kind} — expected list`);
  return listCommand(`/classifications/${kind}`, `classifications/${kind}`, flags);
}

async function cmdDocumentsList(pos, flags) {
  const billId = requireArg(pos[2], "billId");
  return listCommand(`/documents/bills/${enc(billId)}`, `documents of bill ${billId}`, flags);
}

async function cmdDocumentsUpload(pos, flags) {
  const billId = requireArg(pos[2], "billId");
  const file = requireArg(pos[3], "file");
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (e) {
    throw new UsageError(`cannot read ${file}: ${e.message}`);
  }
  if (!bytes.length) throw new UsageError("documents upload: the file is empty");
  if (bytes.length > MAX_UPLOAD_BYTES) throw new UsageError(`documents upload: ${bytes.length} bytes — BILL accepts at most 6 MB`);
  const name = str(flags.name) || path.basename(file);
  if (!/\.[A-Za-z0-9]{2,5}$/.test(name)) throw new UsageError("documents upload: the file name needs an extension (e.g. invoice.pdf); pass --name");
  requireWrite(flags, "documents upload");
  const apiPath = `/documents/bills/${enc(billId)}`;
  if (flags["dry-run"]) return dryRun("POST", apiPath, undefined, flags, { query: { name }, rawBytes: bytes.length });
  print(await call("POST", apiPath, { query: { name }, rawBody: bytes, contentType: "application/octet-stream" }), flags);
}

const COMMANDS = {
  health: { "": cmdHealth },
  whoami: { "": cmdWhoami },
  org: { "": cmdOrg },
  vendors: {
    list: listFor("/vendors", "vendors"),
    get: getFor("/vendors", "vendorId"),
    create: createFor("/vendors", "vendors create", ["name", "address"]),
    update: updateFor("/vendors", "vendors update", "vendorId"),
    archive: archiveFor("/vendors", "vendors archive", "vendorId"),
  },
  bills: {
    list: listFor("/bills", "bills"),
    get: getFor("/bills", "billId"),
    create: createFor("/bills", "bills create", ["vendorId", "dueDate", "invoice", "billLineItems"]),
    update: updateFor("/bills", "bills update", "billId"),
    archive: archiveFor("/bills", "bills archive", "billId"),
    "pending-approvals": cmdBillsPendingApprovals,
    approve: cmdBillsApprove,
  },
  invoices: {
    list: listFor("/invoices", "invoices"),
    get: getFor("/invoices", "invoiceId"),
    create: createFor("/invoices", "invoices create", ["customer", "invoiceLineItems"]),
    update: updateFor("/invoices", "invoices update", "invoiceId"),
  },
  customers: { list: listFor("/customers", "customers"), get: getFor("/customers", "customerId") },
  payments: { list: listFor("/payments", "payments"), get: getFor("/payments", "paymentId"), create: cmdPaymentsCreate },
  "received-payments": { list: listFor("/receivable-payments", "received-payments"), get: getFor("/receivable-payments", "receivedPaymentId") },
  "vendor-credits": { list: listFor("/vendor-credits", "vendor-credits"), get: getFor("/vendor-credits", "vendorCreditId") },
  "credit-memos": { list: listFor("/credit-memos", "credit-memos"), get: getFor("/credit-memos", "creditMemoId") },
  accounts: { list: listFor("/classifications/chart-of-accounts", "chart-of-accounts") },
  classifications: { "*": cmdClassifications },
  documents: { list: cmdDocumentsList, get: getFor("/documents", "documentId"), upload: cmdDocumentsUpload },
  "funding-accounts": { list: listFor("/funding-accounts/banks", "funding-accounts/banks") },
  users: { list: listFor("/users", "users") },
  "recurring-bills": { list: listFor("/recurringbills", "recurring-bills") },
};

async function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const resource = positional[0];
  if (!resource || flags.help || flags.h || resource === "help") {
    process.stdout.write(HELP);
    return;
  }
  const group = COMMANDS[resource];
  if (!group) fail(`unknown command "${resource}" (see --help)`);
  try {
    activeBaseUrl = resolveBaseUrl(flags["base-url"] !== undefined ? str(flags["base-url"]) : process.env.BILLCOM_BASE_URL);
    if (activeBaseUrl !== PRODUCTION_API) note(`using ${activeBaseUrl} (sandbox)`);
    const action = group[""] ? "" : group["*"] ? "*" : positional[1];
    const fn = group[action];
    if (!fn) fail(`unknown action "${action || ""}" for ${resource} — expected one of ${Object.keys(group).join(", ")} (see --help)`);
    await fn(positional, flags);
  } catch (e) {
    if (e instanceof UsageError) fail(e.message, 2);
    throw e;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    fail(e && e.stack ? e.stack : String(e), 1);
  });
}

module.exports = {
  PRODUCTION_API,
  SANDBOX_API,
  SENTINEL,
  RETRY,
  MAX_PAGE_SIZE,
  DEFAULT_PAGE_SIZE,
  DEFAULT_MAX_PAGES,
  CLASSIFICATION_KINDS,
  UsageError,
  parseArgs,
  resolveBaseUrl,
  parseJsonObject,
  listQuery,
  requireKeys,
  buildApprovalBody,
  errorCode,
  retryDelayMs,
  isRetryable,
  classifyFailure,
  baseHeaders,
  withQuery,
  request,
  paginate,
};
