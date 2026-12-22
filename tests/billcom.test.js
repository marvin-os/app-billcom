"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { spawnSync } = require("child_process");

const CLI = path.join(__dirname, "..", "skills", "billcom", "billcom.js");
const bc = require(CLI);

function run(args, opts = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1", HTTPS_PROXY: "", HTTP_PROXY: "", BILLCOM_BASE_URL: "" }, ...opts });
}

function fakeResponse(status, body, headers = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => h.get(String(k).toLowerCase()) ?? null },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

const BDC = (code, message = "x") => [{ timestamp: "2026-01-01T00:00:00.000+00:00", code, severity: "ERROR", category: "REQUEST", message }];

// ---------------------------------------------------------------------------
// arg parsing
// ---------------------------------------------------------------------------

test("parseArgs: positional, --flag value, --flag=value, boolean flags, trailing --", () => {
  const { positional, flags } = bc.parseArgs(["bills", "list", "--page", "abc", "--max=50", "--all", "--json", "--filter", "archived:eq:false", "--", "--not-a-flag"]);
  assert.deepEqual(positional, ["bills", "list", "--not-a-flag"]);
  assert.equal(flags.page, "abc");
  assert.equal(flags.max, "50");
  assert.equal(flags.all, true);
  assert.equal(flags.json, true);
  assert.equal(flags.filter, "archived:eq:false");
});

test("parseArgs: --deny is boolean; a value flag given last without a value becomes true", () => {
  const { flags } = bc.parseArgs(["bills", "approve", "00n1", "--deny", "--comment"]);
  assert.equal(flags.deny, true);
  assert.equal(flags.comment, true);
});

test("resolveBaseUrl: production default, sandbox forms normalised, anything else refused", () => {
  assert.equal(bc.resolveBaseUrl(undefined), bc.PRODUCTION_API);
  assert.equal(bc.resolveBaseUrl(""), bc.PRODUCTION_API);
  assert.equal(bc.resolveBaseUrl("https://gateway.stage.bill.com"), bc.SANDBOX_API);
  assert.equal(bc.resolveBaseUrl("https://gateway.stage.bill.com/connect/"), bc.SANDBOX_API);
  assert.equal(bc.resolveBaseUrl("https://gateway.stage.bill.com/connect/v3"), bc.SANDBOX_API);
  assert.equal(bc.resolveBaseUrl("https://gateway.prod.bill.com/connect/v3/"), bc.PRODUCTION_API);
  assert.throws(() => bc.resolveBaseUrl("https://api.bill.com"), /not a BILL gateway/);
  assert.throws(() => bc.resolveBaseUrl("http://gateway.prod.bill.com"), /not a BILL gateway/);
});

// ---------------------------------------------------------------------------
// headers / url — the sentinels are the only credentials ever sent
// ---------------------------------------------------------------------------

test("baseHeaders: Authorization: Bearer proxy-internal sentinel only (no devKey / sessionId), JSON accept, descriptive User-Agent", () => {
  const h = bc.baseHeaders();
  assert.equal(h.Authorization, "Bearer proxy-internal");
  assert.equal(h.sessionId, undefined);
  assert.equal(h.devKey, undefined);
  assert.deepEqual(Object.keys(h).sort(), ["Accept", "Authorization", "User-Agent"]);
  assert.equal(h.Accept, "application/json");
  assert.match(h["User-Agent"], /MarvinOS-BillCom/);
  assert.equal(bc.PRODUCTION_API, "https://gateway.prod.bill.com/connect/v3");
  assert.equal(bc.SANDBOX_API, "https://gateway.stage.bill.com/connect/v3");
});

test("withQuery: drops empty / undefined / false params and keeps BILL's filter syntax intact", () => {
  const url = bc.withQuery("https://gateway.prod.bill.com/connect/v3/bills", { page: undefined, max: 100, x: "", y: false, filters: 'updatedTime:gte:"2026-01-01T00:00:00.000Z"' });
  const u = new URL(url);
  assert.equal(u.searchParams.get("max"), "100");
  assert.equal(u.searchParams.get("filters"), 'updatedTime:gte:"2026-01-01T00:00:00.000Z"');
  assert.equal(u.searchParams.has("page"), false);
  assert.equal(u.searchParams.has("x"), false);
});

// ---------------------------------------------------------------------------
// input builders
// ---------------------------------------------------------------------------

test("listQuery: defaults, bounds, filter / sort passthrough validation", () => {
  assert.deepEqual(bc.listQuery({}), { max: 100, page: undefined, filters: undefined, sort: undefined });
  assert.deepEqual(bc.listQuery({ max: "20", page: "tok", filter: "archived:eq:false,name:sw:\"A\"", sort: "dueDate:desc,name" }), { max: 20, page: "tok", filters: 'archived:eq:false,name:sw:"A"', sort: "dueDate:desc,name" });
  assert.throws(() => bc.listQuery({ max: "0" }), /--max must be 1-100/);
  assert.throws(() => bc.listQuery({ max: "101" }), /--max must be 1-100/);
  assert.throws(() => bc.listQuery({ filter: "archived" }), /field:op:value/);
  assert.throws(() => bc.listQuery({ sort: "dueDate:down" }), /--sort/);
});

test("buildApprovalBody: array of {billId, action, comment?}, de-duplicated, APPROVE by default", () => {
  assert.deepEqual(bc.buildApprovalBody(["00n1", "00n2", "00n1"]), [{ billId: "00n1", action: "APPROVE" }, { billId: "00n2", action: "APPROVE" }]);
  assert.deepEqual(bc.buildApprovalBody(["00n1"], { deny: true, comment: "wrong amount" }), [{ billId: "00n1", action: "DENY", comment: "wrong amount" }]);
  assert.throws(() => bc.buildApprovalBody([]), /at least one/);
  assert.throws(() => bc.buildApprovalBody(["x"], { comment: "a".repeat(501) }), /500/);
});

test("requireKeys / parseJsonObject: client-side sanity checks before any call", () => {
  assert.deepEqual(bc.requireKeys({ name: "Acme", address: {} }, ["name", "address"], "vendors create"), { name: "Acme", address: {} });
  assert.throws(() => bc.requireKeys({ name: "Acme" }, ["name", "address"], "vendors create"), /missing address/);
  assert.throws(() => bc.parseJsonObject("[1]", "x"), /expected a JSON object/);
  assert.throws(() => bc.parseJsonObject("{nope", "x"), /invalid JSON/);
});

test("errorCode: BILL's error array, defensive {errors:[]} and flat shapes", () => {
  assert.equal(bc.errorCode(BDC("BDC_1109")), "BDC_1109");
  assert.equal(bc.errorCode({ errors: [{ code: "BDC_1101" }] }), "BDC_1101");
  assert.equal(bc.errorCode({ code: "BDC_1" }), "BDC_1");
  assert.equal(bc.errorCode({ raw: "html" }), undefined);
  assert.equal(bc.errorCode(undefined), undefined);
});

// ---------------------------------------------------------------------------
// retry policy
// ---------------------------------------------------------------------------

test("retryDelayMs: Retry-After seconds / HTTP-date honoured, bounded; exponential fallback", () => {
  const policy = { maxAttempts: 4, baseDelayMs: 1000, maxDelayMs: 20000 };
  assert.equal(bc.retryDelayMs(1, "3", policy), 3000);
  assert.equal(bc.retryDelayMs(1, "120", policy), 20000);
  const now = Date.parse("2026-01-01T00:00:00Z");
  assert.equal(bc.retryDelayMs(1, "Thu, 01 Jan 2026 00:00:05 GMT", policy, now), 5000);
  assert.equal(bc.retryDelayMs(1, undefined, policy), 1000);
  assert.equal(bc.retryDelayMs(2, null, policy), 2000);
  assert.equal(bc.retryDelayMs(3, "", policy), 4000);
  assert.equal(bc.retryDelayMs(1, "garbage", policy), 1000);
});

test("isRetryable: 429 / 5xx / BDC_1322 (concurrency) yes; 4xx, BDC_1144 (hourly cap) no", () => {
  assert.equal(bc.isRetryable(429, {}), true);
  assert.equal(bc.isRetryable(503, {}), true);
  assert.equal(bc.isRetryable(400, BDC("BDC_1322")), true);
  assert.equal(bc.isRetryable(400, BDC("BDC_1144")), false);
  assert.equal(bc.isRetryable(404, {}), false);
  assert.equal(bc.isRetryable(401, BDC("BDC_1109")), false);
});

test("request: retries 429 then succeeds, honouring Retry-After via injected sleep; sends the sentinels", async () => {
  const calls = [];
  const sleeps = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (calls.length === 1) return fakeResponse(429, BDC("BDC_1322", "Max number of concurrent requests"), { "Retry-After": "2" });
    return fakeResponse(200, { results: [], nextPage: null });
  };
  const res = await bc.request("GET", "/vendors", { query: { max: 100 }, fetchImpl, sleep: async (ms) => sleeps.push(ms) });
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 2);
  assert.deepEqual(res.body, { results: [], nextPage: null });
  assert.deepEqual(sleeps, [2000]);
  assert.equal(calls[0].url, "https://gateway.prod.bill.com/connect/v3/vendors?max=100");
  assert.equal(calls[0].init.headers.Authorization, "Bearer proxy-internal");
  assert.equal(calls[0].init.headers.sessionId, undefined);
  assert.equal(calls[0].init.headers.devKey, undefined);
});

test("request: baseUrl is injectable (sandbox); gives up after maxAttempts on 5xx", async () => {
  let n = 0;
  const urls = [];
  const fetchImpl = async (url) => (n++, urls.push(url), fakeResponse(503, "<html>"));
  const res = await bc.request("GET", "/bills", { fetchImpl, sleep: async () => {}, policy: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 }, baseUrl: bc.SANDBOX_API });
  assert.equal(res.ok, false);
  assert.equal(res.status, 503);
  assert.equal(res.attempts, 3);
  assert.equal(n, 3);
  assert.equal(urls[0], "https://gateway.stage.bill.com/connect/v3/bills");
  assert.deepEqual(res.body, { raw: "<html>" });
});

test("request: 4xx is not retried; JSON body with Content-Type; raw bytes body; proxy hint surfaces; network errors throw code 3", async () => {
  let n = 0;
  const fetchImpl = async (url, init) => {
    n++;
    assert.equal(init.method, "POST");
    assert.equal(init.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(init.body), [{ billId: "00n1", action: "APPROVE" }]);
    return fakeResponse(407, "not json", { "X-MarvinOS-Proxy-Hint": "missing_secret" });
  };
  const res = await bc.request("POST", "/bill-approvals/actions", { body: [{ billId: "00n1", action: "APPROVE" }], fetchImpl, sleep: async () => {} });
  assert.equal(n, 1);
  assert.equal(res.status, 407);
  assert.equal(res.proxyHint, "missing_secret");
  assert.deepEqual(res.body, { raw: "not json" });

  const bytes = Buffer.from("%PDF-1.4");
  const up = await bc.request("POST", "/documents/bills/00n1", {
    query: { name: "a.pdf" },
    rawBody: bytes,
    fetchImpl: async (url, init) => {
      assert.equal(init.headers["Content-Type"], "application/octet-stream");
      assert.equal(init.body, bytes);
      assert.match(url, /\/documents\/bills\/00n1\?name=a\.pdf$/);
      return fakeResponse(200, { id: "0du1" });
    },
  });
  assert.equal(up.body.id, "0du1");

  await assert.rejects(
    bc.request("GET", "/health", {
      fetchImpl: async () => {
        throw new Error("ECONNRESET");
      },
    }),
    (e) => e.code === 3 && /ECONNRESET/.test(e.message)
  );
});

// ---------------------------------------------------------------------------
// pagination walk against a stubbed request
// ---------------------------------------------------------------------------

function stubPages(pages) {
  // pages: { [pageToken or "first"]: responseBody }
  const seen = [];
  const requestImpl = async (method, apiPath, { query }) => {
    seen.push({ method, apiPath, query });
    const key = query.page === undefined ? "first" : query.page;
    if (!(key in pages)) throw new Error(`unexpected page ${key}`);
    return pages[key];
  };
  return { seen, requestImpl };
}

test("paginate: single page by default, nextPage reported but not followed", async () => {
  const { seen, requestImpl } = stubPages({ first: { results: [{ id: "1" }, { id: "2" }], nextPage: "p2" }, p2: { results: [{ id: "3" }] } });
  const r = await bc.paginate("/bills", { query: { max: 2 }, requestImpl });
  assert.equal(r.pages, 1);
  assert.deepEqual(r.results.map((x) => x.id), ["1", "2"]);
  assert.equal(r.nextPage, "p2");
  assert.equal(r.truncated, false);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], { method: "GET", apiPath: "/bills", query: { max: 2, page: undefined } });
});

test("paginate --all: follows nextPage with the page token until it is absent/null/empty, sending max every time", async () => {
  const { seen, requestImpl } = stubPages({
    first: { results: [{ id: "1" }], nextPage: "p2", prevPage: null },
    p2: { results: [{ id: "2" }], nextPage: "p3", prevPage: "p1" },
    p3: { results: [{ id: "3" }], nextPage: null, prevPage: "p2" },
  });
  const r = await bc.paginate("/vendors", { query: { max: 100, filters: "archived:eq:false" }, all: true, requestImpl });
  assert.equal(r.pages, 3);
  assert.deepEqual(r.results.map((x) => x.id), ["1", "2", "3"]);
  assert.equal(r.nextPage, null);
  assert.equal(r.truncated, false);
  assert.deepEqual(seen.map((s) => s.query.page), [undefined, "p2", "p3"]);
  assert.ok(seen.every((s) => s.query.max === 100 && s.query.filters === "archived:eq:false"));

  const absent = stubPages({ first: { results: [{ id: "a" }], nextPage: "x" }, x: { results: [{ id: "b" }] } });
  const r2 = await bc.paginate("/customers", { all: true, requestImpl: absent.requestImpl });
  assert.deepEqual(r2.results.map((x) => x.id), ["a", "b"]);
  assert.equal(r2.pages, 2);

  const empty = stubPages({ first: { results: [{ id: "a" }], nextPage: "" } });
  const r3 = await bc.paginate("/customers", { all: true, requestImpl: empty.requestImpl });
  assert.equal(r3.pages, 1);
});

test("paginate --all: bounded by maxPages (truncated + resume token), starts from --page, and never loops on a repeated token", async () => {
  const { requestImpl } = stubPages({ first: { results: [{ id: "1" }], nextPage: "p2" }, p2: { results: [{ id: "2" }], nextPage: "p3" }, p3: { results: [{ id: "3" }], nextPage: "p4" }, p4: { results: [{ id: "4" }] } });
  const r = await bc.paginate("/bills", { all: true, maxPages: 2, requestImpl });
  assert.equal(r.pages, 2);
  assert.equal(r.truncated, true);
  assert.equal(r.nextPage, "p3");
  assert.deepEqual(r.results.map((x) => x.id), ["1", "2"]);

  const resumed = await bc.paginate("/bills", { query: { page: "p3" }, all: true, requestImpl });
  assert.deepEqual(resumed.results.map((x) => x.id), ["3", "4"]);

  const loop = stubPages({ first: { results: [{ id: "1" }], nextPage: "same" }, same: { results: [{ id: "1" }], nextPage: "same" } });
  const r2 = await bc.paginate("/bills", { all: true, maxPages: 50, requestImpl: loop.requestImpl });
  assert.equal(r2.pages, 2);

  const noResults = stubPages({ first: { count: 0 } });
  const r3 = await bc.paginate("/bills", { all: true, requestImpl: noResults.requestImpl });
  assert.deepEqual(r3.results, []);
  assert.equal(r3.nextPage, null);
});

// ---------------------------------------------------------------------------
// failure classification
// ---------------------------------------------------------------------------

test("classifyFailure: 401/407/BDC_1109/1101/1102 → 4, 429/5xx/BDC_1144 → 6, BDC_1361/403/404/400 → 1 with guidance", () => {
  assert.equal(bc.classifyFailure({ status: 407 }).code, 4);
  const unauth = bc.classifyFailure({ status: 401 });
  assert.equal(unauth.code, 4);
  assert.match(unauth.note, /Client ID \+ Client Secret/);
  assert.match(unauth.note, /2 years/);
  assert.doesNotMatch(unauth.note, /developer key|password/);
  assert.equal(bc.classifyFailure({ status: 400, body: BDC("BDC_1109") }).code, 4);
  assert.match(bc.classifyFailure({ status: 400, body: BDC("BDC_1101") }).note, /legacy login error/);
  assert.equal(bc.classifyFailure({ status: 400, body: BDC("BDC_1102") }).code, 4);
  assert.equal(bc.classifyFailure({ status: 429 }).code, 6);
  assert.equal(bc.classifyFailure({ status: 502 }).code, 6);
  const cap = bc.classifyFailure({ status: 400, body: BDC("BDC_1144") });
  assert.equal(cap.code, 6);
  assert.match(cap.note, /hourly cap/);
  const mfa = bc.classifyFailure({ status: 400, body: BDC("BDC_1361") });
  assert.equal(mfa.code, 1);
  assert.match(mfa.note, /MFA/);
  const forbidden = bc.classifyFailure({ status: 403, body: BDC("BDC_1150") });
  assert.match(forbidden.note, /Accounting data access/);
  assert.match(forbidden.note, /permission/);
  assert.equal(bc.classifyFailure({ status: 404 }).code, 1);
  assert.equal(bc.classifyFailure({ status: 400, body: BDC("BDC_1100") }).code, 1);
  assert.equal(bc.classifyFailure({ status: 422 }).code, 1);
});

// ---------------------------------------------------------------------------
// CLI end-to-end (offline: --help, --dry-run, usage errors, refused writes)
// ---------------------------------------------------------------------------

test("cli: --help exits 0 and documents every command", () => {
  const r = run(["--help"]);
  assert.equal(r.status, 0);
  for (const s of ["health", "whoami", "org", "vendors list", "vendors get", "vendors create", "vendors update", "vendors archive", "bills list", "bills get", "bills create", "bills update", "bills archive", "bills pending-approvals", "bills approve", "invoices list", "invoices get", "invoices create", "invoices update", "customers list", "customers get", "payments list", "payments get", "payments create", "received-payments list", "received-payments get", "vendor-credits list", "vendor-credits get", "credit-memos list", "accounts list", "classifications <kind> list", "documents list", "documents get", "documents upload", "funding-accounts list", "users list", "recurring-bills list", "--allow-write", "--dry-run", "--filter", "--sort", "--all", "--base-url"]) {
    assert.ok(r.stdout.includes(s), `help mentions ${s}`);
  }
  assert.equal(run([]).status, 0);
  assert.equal(run(["help"]).status, 0);
});

test("cli: writes are refused without --allow-write (exit 5) — every write command", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "billcom-"));
  const pdf = path.join(dir, "a.pdf");
  fs.writeFileSync(pdf, "%PDF-1.4");
  const writes = [
    ["vendors", "create", "--body", '{"name":"Acme","address":{"line1":"1 Main","city":"X","stateOrProvince":"NJ","zipOrPostalCode":"07101","country":"US"}}'],
    ["vendors", "update", "009x", "--body", '{"email":"a@b.c"}'],
    ["vendors", "archive", "009x"],
    ["bills", "create", "--body", '{"vendorId":"009x","dueDate":"2026-03-01","invoice":{"invoiceNumber":"1","invoiceDate":"2026-02-01"},"billLineItems":[{"amount":1}]}'],
    ["bills", "update", "00n1", "--body", '{"description":"x"}'],
    ["bills", "archive", "00n1"],
    ["bills", "approve", "00n1"],
    ["invoices", "create", "--body", '{"customer":{"id":"0cu1"},"invoiceLineItems":[{"price":1,"quantity":1}]}'],
    ["invoices", "update", "00e1", "--body", '{"dueDate":"2026-03-31"}'],
    ["payments", "create", "--body", '{"amount":1,"fundingAccount":{"type":"BANK_ACCOUNT","id":"bac1"},"processingOptions":{}}'],
    ["documents", "upload", "00n1", pdf],
  ];
  for (const w of writes) {
    const r = run(w);
    assert.equal(r.status, 5, `${w.join(" ")}: ${r.stderr}`);
    assert.match(r.stderr, /--allow-write/);
  }
});

test("cli: --dry-run previews the exact request without sending (and without --allow-write)", () => {
  const dry = run(["bills", "approve", "00n1", "00n2", "--deny", "--comment", "wrong amount", "--dry-run", "--compact"]);
  assert.equal(dry.status, 0, dry.stderr);
  const out = JSON.parse(dry.stdout);
  assert.equal(out.dryRun, true);
  assert.equal(out.method, "POST");
  assert.equal(out.url, "https://gateway.prod.bill.com/connect/v3/bill-approvals/actions");
  assert.equal(out.headers.Authorization, "Bearer proxy-internal");
  assert.equal(out.headers.sessionId, undefined);
  assert.equal(out.headers.devKey, undefined);
  assert.equal(out.headers["Content-Type"], "application/json");
  assert.deepEqual(out.body, [{ billId: "00n1", action: "DENY", comment: "wrong amount" }, { billId: "00n2", action: "DENY", comment: "wrong amount" }]);

  const patch = run(["vendors", "update", "009 x", "--body", '{"email":"ap@acme.com"}', "--dry-run", "--compact"]);
  assert.equal(patch.status, 0, patch.stderr);
  const p = JSON.parse(patch.stdout);
  assert.equal(p.method, "PATCH");
  assert.equal(p.url, "https://gateway.prod.bill.com/connect/v3/vendors/009%20x");
  assert.deepEqual(p.body, { email: "ap@acme.com" });

  const archive = run(["bills", "archive", "00n1", "--dry-run", "--compact"]);
  const a = JSON.parse(archive.stdout);
  assert.equal(a.method, "POST");
  assert.equal(a.url, "https://gateway.prod.bill.com/connect/v3/bills/00n1/archive");
  assert.equal(a.body, undefined);
  assert.equal(a.headers["Content-Type"], undefined);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "billcom-"));
  const pdf = path.join(dir, "invoice.pdf");
  fs.writeFileSync(pdf, "%PDF-1.4 hello");
  const up = run(["documents", "upload", "00n1", pdf, "--dry-run", "--compact"]);
  assert.equal(up.status, 0, up.stderr);
  const u = JSON.parse(up.stdout);
  assert.equal(u.url, "https://gateway.prod.bill.com/connect/v3/documents/bills/00n1?name=invoice.pdf");
  assert.equal(u.headers["Content-Type"], "application/octet-stream");
  assert.equal(u.bodyBytes, 14);
});

test("cli: --file bodies are validated before any call; --base-url / BILLCOM_BASE_URL pick the sandbox", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "billcom-"));
  const good = path.join(dir, "bill.json");
  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(good, JSON.stringify({ vendorId: "009x", dueDate: "2026-03-01", invoice: { invoiceNumber: "1", invoiceDate: "2026-02-01" }, billLineItems: [{ amount: 1 }] }));
  fs.writeFileSync(bad, JSON.stringify({ vendorId: "009x" }));
  const r1 = run(["bills", "create", "--file", good, "--dry-run", "--compact", "--base-url", "https://gateway.stage.bill.com"]);
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(JSON.parse(r1.stdout).url, "https://gateway.stage.bill.com/connect/v3/bills");
  assert.match(r1.stderr, /sandbox/);
  const r2 = run(["bills", "create", "--file", bad, "--allow-write"]);
  assert.equal(r2.status, 2);
  assert.match(r2.stderr, /missing dueDate, invoice, billLineItems/);
  const r3 = run(["vendors", "create", "--allow-write"]);
  assert.equal(r3.status, 2);
  assert.match(r3.stderr, /--body|--file/);
  const r4 = run(["invoices", "create", "--body", "-", "--file", good, "--dry-run"]);
  assert.equal(r4.status, 2);
  assert.match(r4.stderr, /either --body or --file/);
  const r5 = run(["vendors", "archive", "009x", "--dry-run", "--compact"], { env: { ...process.env, NODE_NO_WARNINGS: "1", HTTPS_PROXY: "", HTTP_PROXY: "", BILLCOM_BASE_URL: "https://gateway.stage.bill.com/connect/v3" } });
  assert.equal(r5.status, 0, r5.stderr);
  assert.match(JSON.parse(r5.stdout).url, /^https:\/\/gateway\.stage\.bill\.com\/connect\/v3\/vendors\/009x\/archive$/);
  const r6 = run(["whoami", "--base-url", "https://evil.example.com"]);
  assert.equal(r6.status, 2);
  assert.match(r6.stderr, /not a BILL gateway/);
});

test("cli: usage errors exit 2 with a helpful message", () => {
  assert.equal(run(["nope"]).status, 2);
  assert.equal(run(["bills", "nope"]).status, 2);
  const r = run(["bills", "list", "--max", "9999"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--max must be 1-100/);
  const f = run(["bills", "list", "--filter", "garbage"]);
  assert.equal(f.status, 2);
  assert.match(f.stderr, /field:op:value/);
  const k = run(["classifications", "colours", "list"]);
  assert.equal(k.status, 2);
  assert.match(k.stderr, /chart-of-accounts, items, departments/);
  const g = run(["vendors", "get"]);
  assert.equal(g.status, 2);
  assert.match(g.stderr, /missing <vendorId>/);
  const d = run(["documents", "list"]);
  assert.equal(d.status, 2);
  assert.match(d.stderr, /missing <billId>/);
  const up = run(["documents", "upload", "00n1", "/nonexistent/file.pdf", "--dry-run"]);
  assert.equal(up.status, 2);
  assert.match(up.stderr, /cannot read/);
});
