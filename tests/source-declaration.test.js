"use strict";

// The declared data source (sources/billcom/marvinos-source.json) is meant
// for the platform's generic DeclaredAdapter; these tests pin the read
// contract it encodes (endpoints, envelopes, keys, paging) against the BILL
// v3 OpenAPI document (https://developer.bill.com/openapi/bill-v3-api.json)
// so an edit cannot silently change what lands in the warehouse — and pin
// the auth contract: core's oauth2_client_credentials scheme (PR #6888) with
// BILL's real token endpoint, which core's same-host rule still rejects
// (README → "Data sync — one core rule to relax").

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const app = require(path.join(ROOT, "app-manifest.json"));
const recipe = require(path.join(ROOT, "connections", "billcom", "marvinos-connection.json"));
const skill = require(path.join(ROOT, "skills", "billcom", "marvinos-manifest.json"));
const decl = require(path.join(ROOT, "sources", "billcom", "marvinos-source.json"));

const byName = Object.fromEntries(decl.resources.map((r) => [r.name, r]));
const recipeField = (name) => recipe.methods[0].fields.find((f) => f.name === name);

test("app-manifest dataSources entry uses the declared engine", () => {
  assert.deepEqual(app.dataSources, [{ source: "billcom", connectionProviderKey: "billcom", engine: "declared" }]);
});

test("declaration identity matches the app slug and the connection recipe; production gateway with the /connect/v3 prefix", () => {
  assert.equal(decl.version, 1);
  assert.equal(decl.source, app.slug);
  assert.equal(decl.connectionProviderKey, recipe.providerKey);
  assert.equal(decl.baseUrl, "https://gateway.prod.bill.com/connect/v3");
});

test("auth: core oauth2_client_credentials scheme with BILL's real production token endpoint; no _note or other extension key", () => {
  assert.deepEqual(Object.keys(decl).sort(), ["auth", "baseUrl", "connectionProviderKey", "defaults", "limits", "resources", "source", "version"], "closed top-level vocabulary (core rejects _note)");
  assert.deepEqual(decl.auth, {
    scheme: "oauth2_client_credentials",
    tokenUrl: "https://auth.bill.com/authx/token",
    clientId: "fields.clientId",
    clientSecret: "fields.clientSecret",
  });
  // every referenced field exists on the recipe with the right sensitivity
  for (const [name, sensitive] of [["clientId", false], ["clientSecret", true]]) {
    const f = recipeField(name);
    assert.ok(f && f.required === true, `${name} is a required recipe field`);
    assert.equal(f.sensitive, sensitive, `${name} sensitivity`);
  }
  assert.equal(recipeField("devKey"), undefined, "no legacy devKey field");
  assert.equal(recipeField("password"), undefined, "no legacy password field");
});

test("auth: THE ONE KNOWN GAP — token host (auth.bill.com) ≠ API host (gateway.prod.bill.com); core's same-host rule rejects it until relaxed", () => {
  const tokenHost = new URL(decl.auth.tokenUrl).host;
  const apiHost = new URL(decl.baseUrl).host;
  assert.equal(tokenHost, "auth.bill.com");
  assert.equal(apiHost, "gateway.prod.bill.com");
  assert.notEqual(tokenHost, apiHost, "BILL mints tokens on a separate host — this is what source-declaration-schema.js validateTokenUrl refuses today");
  // Both hosts are literal (no placeholder) — the shape the proposed relaxation admits.
  assert.doesNotMatch(decl.auth.tokenUrl, /[{}?#\s]/);
  assert.doesNotMatch(decl.baseUrl, /[{}]/);
  // README documents the gap and the proposed relaxation.
  const readme = require("fs").readFileSync(path.join(ROOT, "README.md"), "utf8");
  assert.match(readme, /Data sync — one core rule to relax/);
  assert.match(readme, /validateTokenUrl/);
  assert.match(readme, /_token_endpoint/);
});

test("auth: the declaration mirrors the skill's proxy client_credentials exchange (production group) and the recipe's tokenExchange", () => {
  const prod = skill.routes.find((r) => r.environment === "production");
  const sandbox = skill.routes.find((r) => r.environment === "sandbox");
  assert.ok(prod && sandbox, "one route group per environment");
  for (const r of [prod, sandbox]) {
    assert.equal(r.auth.type, "loginExchange");
    assert.equal(r.auth.headerName, "Authorization");
    assert.equal(r.auth.template, "Bearer {{secret}}");
    assert.equal(r.auth.additionalHeaders, undefined, "no devKey side header");
    assert.equal(r.auth.loginExchange.grant, "client_credentials");
    assert.deepEqual(r.auth.loginExchange.fields, { clientId: "billcom-client-id", clientSecret: "billcom-client-secret" });
    assert.equal(r.auth.loginExchange.bodyTemplate, undefined, "the proxy builds the RFC 6749 form body itself");
    assert.equal(r.auth.loginExchange.tokenPath, undefined, "access_token is the OAuth-grant default");
    assert.equal(r.auth.loginExchange.expiresInPath, undefined, "expires_in is the OAuth-grant default");
    assert.equal(r.auth.loginExchange.bodyFormat, undefined, "form is the OAuth-grant default");
    assert.equal(r.auth.loginExchange.clientAuth, undefined, "body (client_id/client_secret in the form) is the default");
    assert.equal(r.auth.loginExchange.refreshSkewSeconds, 300);
    assert.equal(r.endpoints.length, 44);
  }
  assert.equal(prod.baseUrl, "https://gateway.prod.bill.com");
  assert.equal(prod.auth.loginExchange.tokenUrl, decl.auth.tokenUrl);
  assert.equal(sandbox.baseUrl, "https://gateway.stage.bill.com");
  assert.equal(sandbox.auth.loginExchange.tokenUrl, "https://auth.stage.bill.com/authx/token");
  const { description: _p, ...prodAuth } = prod.auth;
  const { description: _s, ...sandboxAuth } = sandbox.auth;
  assert.deepEqual({ ...sandboxAuth, loginExchange: { ...sandboxAuth.loginExchange, tokenUrl: null } }, { ...prodAuth, loginExchange: { ...prodAuth.loginExchange, tokenUrl: null } }, "auth blocks differ only in tokenUrl");
  assert.deepEqual(skill.requires.apis.slice().sort(), ["auth.bill.com", "auth.stage.bill.com", "gateway.prod.bill.com", "gateway.stage.bill.com"]);
  assert.deepEqual(skill.setup.secrets.map((s) => s.name), ["billcom-client-id", "billcom-client-secret"]);
  const method = recipe.methods[0];
  assert.equal(method.authType, "api_key");
  assert.deepEqual(method.tokenExchange.grant, "client_credentials");
  assert.equal(method.tokenExchange.tokenUrl, decl.auth.tokenUrl);
  assert.equal(recipeField("environment").sensitive, false);
  assert.equal(recipeField("environment").required, false);
  assert.equal(app.authenticationMethods[0].secretName, "billcom-client-secret");
});

test("defaults: BILL list paging — page token from nextPage, max 100 (the documented maximum)", () => {
  assert.deepEqual(decl.defaults.pagination, { style: "cursor", cursorParam: "page", cursorAt: "/nextPage", sizeParam: "max", size: 100 });
});

test("top-level lists: one snapshot table per BILL list endpoint, keyed by id, records at /results", () => {
  const expected = {
    vendors: "/vendors",
    bills: "/bills",
    invoices: "/invoices",
    customers: "/customers",
    payments: "/payments",
    received_payments: "/receivable-payments",
    vendor_credits: "/vendor-credits",
    credit_memos: "/credit-memos",
    accounts: "/classifications/chart-of-accounts",
  };
  for (const [name, p] of Object.entries(expected)) {
    const r = byName[name];
    assert.ok(r, `${name} declared`);
    assert.equal(r.path, p);
    assert.equal(r.primaryKey, "id");
    assert.equal(r.recordsAt, "/results");
    assert.equal(r.pagination, undefined, `${name} inherits the cursor default`);
    assert.equal(r.query, undefined);
    assert.equal(r.parent, undefined);
  }
});

test("bill_documents: fans out GET /documents/bills/{billId} per bill (BILL has no org-wide documents list)", () => {
  assert.deepEqual(byName.bill_documents, {
    name: "bill_documents",
    path: "/documents/bills/{parent.id}",
    primaryKey: "id",
    recordsAt: "/results",
    parent: { resource: "bills", field: "id" },
  });
});

test("nothing else is declared: no writes, no detail reads, no incremental filters (BILL's filters=updatedTime:gte:… form is not expressible)", () => {
  assert.deepEqual(Object.keys(byName).sort(), ["accounts", "bill_documents", "bills", "credit_memos", "customers", "invoices", "payments", "received_payments", "vendor_credits", "vendors"]);
  for (const r of decl.resources) {
    assert.equal(r.incremental, undefined, `${r.name}: incremental.param would send ?param=<stamp>, BILL needs filters=updatedTime:gte:<stamp>`);
    assert.ok(!/archive|approve|record-payment|\{[a-z]+Id\}/.test(r.path), `${r.name}: read-only list paths only`);
  }
  assert.ok(decl.limits.maxInFlight <= 3, "BILL allows 3 concurrent requests per organization");
  assert.ok(decl.limits.requestsPerSecond * 3600 <= 20000, "stays under 20,000 calls per developer key per hour");
});
