"use strict";

// The declared data source (sources/billcom/marvinos-source.json) is meant
// for the platform's generic DeclaredAdapter; these tests pin the read
// contract it encodes (endpoints, envelopes, keys, paging) against the BILL
// v3 OpenAPI document (https://developer.bill.com/openapi/bill-v3-api.json)
// so an edit cannot silently change what lands in the warehouse — and pin
// the fact that its auth scheme is a PROPOSED extension core does not accept
// yet (README → "Data sync — core change required").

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

test("auth: PROPOSED loginExchange scheme — the proxy rule transcribed, flagged as not-in-core by _note", () => {
  assert.equal(decl.auth.scheme, "loginExchange");
  assert.match(decl._note, /NOT yet in core/);
  assert.match(decl._note, /source-declaration-schema\.js/);
  assert.equal(decl.auth.loginPath, "/login");
  assert.equal(decl.auth.method, "POST");
  assert.deepEqual(decl.auth.bodyTemplate, { username: "fields.username", password: "fields.password", organizationId: "fields.organizationId", devKey: "fields.devKey" });
  assert.deepEqual(decl.auth.successStatus, [200]);
  assert.equal(decl.auth.tokenPath, "sessionId");
  assert.equal(decl.auth.header, "sessionId");
  assert.equal(decl.auth.template, "{{secret}}");
  assert.equal(decl.auth.defaultTtlSeconds, 1800);
  assert.equal(decl.auth.refreshSkewSeconds, 300);
  assert.deepEqual(decl.auth.badCredentials, { codePath: "0.code", codes: ["BDC_1101", "BDC_1102"] });
  assert.deepEqual(decl.auth.additionalHeaders, [{ name: "devKey", value: "fields.devKey" }]);
  // every referenced field exists on the recipe with the right sensitivity
  for (const [name, sensitive] of [["username", false], ["password", true], ["organizationId", false], ["devKey", true]]) {
    const f = recipeField(name);
    assert.ok(f && f.required === true, `${name} is a required recipe field`);
    assert.equal(f.sensitive, sensitive, `${name} sensitivity`);
  }
});

test("auth: the declaration mirrors the skill's proxy loginExchange rule field-for-field", () => {
  const lx = skill.routes[0].auth.loginExchange;
  assert.equal(skill.routes[0].auth.type, "loginExchange");
  assert.equal(skill.routes[0].auth.headerName, decl.auth.header);
  assert.equal(skill.routes[0].auth.template, decl.auth.template);
  assert.equal(lx.loginPath, "/connect/v3" + decl.auth.loginPath);
  assert.deepEqual(Object.keys(lx.bodyTemplate), Object.keys(decl.auth.bodyTemplate));
  assert.deepEqual(Object.keys(lx.fields), Object.keys(decl.auth.bodyTemplate));
  assert.equal(lx.tokenPath, decl.auth.tokenPath);
  assert.equal(lx.expiresInPath, undefined, "BILL's login response carries no expiry");
  assert.equal(lx.defaultTtlSeconds, decl.auth.defaultTtlSeconds);
  assert.equal(lx.refreshSkewSeconds, decl.auth.refreshSkewSeconds);
  assert.deepEqual(lx.badCredentials, decl.auth.badCredentials);
  assert.deepEqual(skill.routes[0].auth.additionalHeaders, [{ headerName: "devKey", secretName: "billcom-dev-key", connectionField: "devKey", template: "{{secret}}" }]);
  const { description: _p, ...prodAuth } = skill.routes[0].auth;
  const { description: _s, ...sandboxAuth } = skill.routes[1].auth;
  assert.deepEqual(sandboxAuth, prodAuth, "sandbox group uses the identical auth block (prose aside)");
  assert.equal(skill.routes[1].baseUrl, "https://gateway.stage.bill.com");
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
