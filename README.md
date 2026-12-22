# Bill.com App for MarvinOS

[BILL](https://www.bill.com) (Bill.com, `gateway.prod.bill.com`) — the AP/AR
platform an organization pays vendors and bills customers with — in
MarvinOS. Bundles the `billcom` skill (a dependency-free Node CLI,
`skills/billcom/billcom.js`, over the AP/AR surface of the
[BILL v3 API](https://developer.bill.com/docs/oauth-client-credentials); reads
fully documented, writes confirm-first; auth = BILL's recommended **OAuth
client credentials**, exchanged by the platform) and the `billcom`
**read-only data source** declaration (`sources/billcom/marvinos-source.json`:
vendors, bills, invoices, customers, payments, received payments, vendor
credits, credit memos, chart of accounts, bill documents → `t_<org>_billcom`)
— the latter **pending one core rule relaxation** (see
[Data sync — one core rule to relax](#data-sync--one-core-rule-to-relax)).

## What it covers

- **Session:** `health` (unauthenticated), `whoami` (`/login/session`:
  organizationId, userId, mfaStatus — documented for the legacy login,
  unverified with a Bearer token), `org [organizationId]` (the organization
  profile).
- **AP:** vendors (list / get / create / update / archive); bills (list / get
  / create / update / archive, embedded line items, `pending-approvals`,
  approve / deny); AP payments (list / get / create); vendor credits;
  recurring bills.
- **AR:** customers (list / get); invoices (list / get / create / update,
  embedded line items); received payments; credit memos.
- **Reference data:** chart of accounts and the other classifications
  (items, departments, locations, jobs, accounting classes, employees),
  funding bank accounts, users.
- **Documents:** list a bill's documents (with `downloadLink`), get one,
  upload a file (≤ 6 MB) to a bill.
- **Lists** take BILL's own `filters=<field>:<op>:<value>` and
  `sort=<field>:asc|desc` (`--filter` / `--sort` passthrough), page with
  `max` (1–100) + the opaque `page` token (`--all` walks `nextPage`).
- **Writes (gated behind `--allow-write`, `--dry-run` to preview):**
  `vendors create|update|archive`, `bills create|update|archive|approve`,
  `invoices create|update`, `payments create`, `documents upload`.
  `payments create` needs a **"Full access" app** (an "Accounting data
  access" app gets 403 / a BDC error) **and an MFA-trusted session** that a
  client-credentials token does not carry — BILL answers `BDC_1361`; it is
  routed so the agent can explain why, not to move money unattended.

Not covered: Spend & Expense (different token / API family), Accountant
Console and partner operations, webhooks (no receiver), bank-account /
auto-pay changes (MFA), `PUT` replace of bill / invoice line items, bulk
endpoints, network invitations, exports.

## Credential (entered once on the Bill.com App page)

- **Bill.com OAuth client credentials** — BILL's recommended auth for AP/AR
  (the developer-key / `sessionId` login is legacy with a deprecation
  planned; OAuth client credentials are *not* available to BILL partners /
  app-partner integrations / webhooks). An org admin creates a developer
  app in the BILL web app: **Profile icon → Connected apps → Create app**,
  choosing the scope **"Full access to my BILL org(s)"** (includes payment
  creation and funding accounts; requires MFA) or **"Accounting data
  access"** (no payment creation / funding-account updates). The **Client
  ID** and **Client Secret** are shown once. Up to 5 apps per org; secrets
  expire after **2 years**; deactivating an app is **permanent** and revokes
  its tokens; "OAuth client credentials must be enabled for your
  organization" and the creator needs the admin role in at least one BILL
  product. The token inherits the exact permissions of the user who created
  the app.
- Vaulted as the `billcom` Connection (`label`, `clientId`, `clientSecret`,
  optional `environment`), shared org-wide by default or per user.
  `mbx-proxy` performs the exchange on the wire — `POST
  https://auth.bill.com/authx/token` (sandbox
  `https://auth.stage.bill.com/authx/token`), body
  `application/x-www-form-urlencoded`
  `grant_type=client_credentials&client_id=…&client_secret=…` → 200
  `{access_token, expires_in: 3600, token_type: "Bearer"}` — caches the
  token per credential, refreshes 5 minutes before `expires_in` and once on
  a 401, and injects `Authorization: Bearer <token>`. The CLI sends
  `Authorization: Bearer proxy-internal` and never handles a credential.
  There are **no** `devKey` / `sessionId` headers.
- **Environment:** production is `https://gateway.prod.bill.com` (token
  from `auth.bill.com`); a BILL sandbox organization lives at
  `https://gateway.stage.bill.com` (token from `auth.stage.bill.com`) with
  its own app — credentials do not work across environments and share no
  data. The optional non-secret `environment` field (`production` default /
  `sandbox`, the Paylocity pattern from PR #6538) picks which route group
  `connection-route-sync.js` provisions, so the token host follows the API
  host automatically; the CLI picks the sandbox with `--base-url` /
  `BILLCOM_BASE_URL`.

Errors are a **JSON array** of `{timestamp, code BDC_xxxx, severity,
category, message}`. Rate limits: 20,000 calls / hour per app
(`BDC_1144`), 3 concurrent requests per organization (`BDC_1322`). The CLI
retries 429 / 5xx / `BDC_1322` with bounded backoff honouring `Retry-After`
(exit 6 when it gives up; `BDC_1144` is not retried). 401 / 407 (token
rejected: expired secret, deactivated app, wrong environment) → reconnect
(exit 4); 403 → scope / permission guidance; `BDC_1361` → MFA-trusted
session required (exit 1 with guidance).

## Skill

`skills/billcom/` — two route groups, one per environment
(`environment: "production"` → `https://gateway.prod.bill.com` + token
`https://auth.bill.com/authx/token`; `environment: "sandbox"` →
`https://gateway.stage.bill.com` + `https://auth.stage.bill.com/authx/token`;
host-only `baseUrl`, every path carries `/connect/v3`), both with
`auth.type: "loginExchange"`, `grant: "client_credentials"`, injecting the
minted token as `Authorization: Bearer {{secret}}`. 44 endpoints are routed
per group:

| Read | Write (confirm with the user first) |
|---|---|
| `GET /connect/v3/health`, `GET /connect/v3/login/session`, `GET /connect/v3/organizations/{organizationId}` | |
| `GET /connect/v3/vendors`, `GET /connect/v3/vendors/{vendorId}` | `POST /connect/v3/vendors`, `PATCH /connect/v3/vendors/{vendorId}`, `POST /connect/v3/vendors/{vendorId}/archive` |
| `GET /connect/v3/bills`, `GET /connect/v3/bills/{billId}`, `GET /connect/v3/bill-approvals/pending-user-approvals` | `POST /connect/v3/bills`, `PATCH /connect/v3/bills/{billId}`, `POST /connect/v3/bills/{billId}/archive`, `POST /connect/v3/bill-approvals/actions` |
| `GET /connect/v3/invoices`, `GET /connect/v3/invoices/{invoiceId}` | `POST /connect/v3/invoices`, `PATCH /connect/v3/invoices/{invoiceId}` |
| `GET /connect/v3/customers`, `GET /connect/v3/customers/{customerId}` | |
| `GET /connect/v3/payments`, `GET /connect/v3/payments/{paymentId}` | `POST /connect/v3/payments` (MFA-trusted session) |
| `GET /connect/v3/receivable-payments`, `…/{receivedPaymentId}` | |
| `GET /connect/v3/vendor-credits`, `…/{vendorCreditId}`; `GET /connect/v3/credit-memos`, `…/{creditMemoId}` | |
| `GET /connect/v3/classifications/{chart-of-accounts\|items\|departments\|locations\|jobs\|accounting-classes\|employees}` | |
| `GET /connect/v3/documents/bills/{billId}`, `GET /connect/v3/documents/{documentId}`, `GET /connect/v3/documents/upload-status` | `POST /connect/v3/documents/bills/{billId}` (octet-stream, `?name=`) |
| `GET /connect/v3/funding-accounts/banks`, `GET /connect/v3/users`, `GET /connect/v3/recurringbills` | |

CLI: `health` · `whoami` · `org [organizationId]` · `vendors list|get|create|update|archive` ·
`bills list|get|create|update|archive|pending-approvals|approve` ·
`invoices list|get|create|update` · `customers list|get` ·
`payments list|get|create` · `received-payments list|get` ·
`vendor-credits list|get` · `credit-memos list|get` · `accounts list` ·
`classifications <kind> list` · `documents list|get|upload` ·
`funding-accounts list` · `users list` · `recurring-bills list`
(`node skills/billcom/billcom.js --help`).

### Manifest shape: OAuth client credentials via the proxy

The route `auth` block is what `skill-route-sync.js` → `loginExchangeRule`
compiles to a `login_exchange` proxy rule (the Extensiv shape):

```json
"environment": "production",
"auth": {
  "type": "loginExchange",
  "headerName": "Authorization",
  "template": "Bearer {{secret}}",
  "resolveOrder": ["organization", "user", "global"],
  "loginExchange": {
    "grant": "client_credentials",
    "tokenUrl": "https://auth.bill.com/authx/token",
    "fields": { "clientId": "billcom-client-id", "clientSecret": "billcom-client-secret" },
    "refreshSkewSeconds": 300
  }
}
```

- For an OAuth grant `login-exchange.ts` builds the RFC 6749 form body itself
  (`grant_type=client_credentials`, `client_id` / `client_secret` from the
  `clientId` / `clientSecret` fields) — the defaults `bodyFormat: "form"` and
  `clientAuth: "body"` are exactly what BILL wants, so neither is set;
  likewise `tokenPath` defaults to `access_token` and `expiresInPath` to
  `expires_in` (`effectiveTokenPath` / `effectiveExpiresInPath`), so the
  3600 s lifetime is honoured without a `defaultTtlSeconds`.
- `loginExchange.fields` keys **must equal the connection field names**
  (`connection-route-sync.js` resolves `{{clientId}}` from the connection
  field `clientId`); `tokenUrl` is absolute, so `requires.apis` lists the
  auth hosts as well as the gateways.
- `environment` on the route group + the recipe's non-secret `environment`
  field: `connection-route-sync.js` (`ROUTE_ENVIRONMENTS`,
  `routeMatchesEnvironment`) provisions the sandbox group only for a
  connection whose field says `sandbox`; blank / unknown = production.
- `injectedHeaderNames` lists `Authorization`, so the CLI's
  `Bearer proxy-internal` placeholder is replaced.

## Data source

`app-manifest.json` declares
`dataSources: [{ source: "billcom", connectionProviderKey: "billcom", engine: "declared" }]`
and `sources/billcom/marvinos-source.json` is the whole sync definition for
the platform's generic declared-source engine. One run per connection,
dataset `t_<org>_billcom`, one scheduled snapshot per run, production
gateway (the declaration's `baseUrl` is static; a sandbox connection would
need the engine to honour the recipe's `environment` field, which the declared
schema cannot express for an optional field):

| Table | Endpoint | Publication |
|---|---|---|
| `vendors` | `GET /vendors?max=100` walked by `page` / `nextPage` | snapshot by `id` |
| `bills` | `GET /bills?max=100` (line items embedded in each row) | snapshot by `id` |
| `invoices` | `GET /invoices?max=100` (line items embedded) | snapshot by `id` |
| `customers` | `GET /customers?max=100` | snapshot by `id` |
| `payments` | `GET /payments?max=100` (AP, `billPayments[]` embedded) | snapshot by `id` |
| `received_payments` | `GET /receivable-payments?max=100` (AR, `invoicePayments[]` embedded) | snapshot by `id` |
| `vendor_credits` | `GET /vendor-credits?max=100` | snapshot by `id` |
| `credit_memos` | `GET /credit-memos?max=100` | snapshot by `id` |
| `accounts` | `GET /classifications/chart-of-accounts?max=100` | snapshot by `id` |
| `bill_documents` | `GET /documents/bills/{billId}` per bill → `results[]` | snapshot by `id` (one call per bill — a large organization spends thousands of calls here; drop it if the hourly cap bites) |

Not synced: the other classifications, users, funding accounts, recurring
bills, pending approvals, detail reads, and every write. **No incremental
reads:** the schema's `incremental` block sends `?<param>=<timestamp>`, but
BILL's form is `filters=updatedTime:gte:"<iso>"` (a composite value), so
every table is a full snapshot each run. Limits: `maxInFlight 2`,
`requestsPerSecond 4` (BILL: 3 concurrent per organization, 20,000 / hour
per app).

### Data sync — one core rule to relax

Core now has the scheme this declaration needs — `auth.scheme:
"oauth2_client_credentials"` (PR #6888:
`services/apollo-graphql/prisma/seeds/system-data/source-declaration-schema.js`
`AUTH_SHAPES.oauth2_client_credentials` = `tokenUrl` + `clientId` +
`clientSecret` (+ optional `scope`), and
`services/data-ingestion/src/data_ingestion/native/declared.py`
`_authenticate` → `_exchange` posting the form body and sending the
`access_token` as a bearer). The declaration uses it verbatim:

```json
"baseUrl": "https://gateway.prod.bill.com/connect/v3",
"auth": {
  "scheme": "oauth2_client_credentials",
  "tokenUrl": "https://auth.bill.com/authx/token",
  "clientId": "fields.clientId",
  "clientSecret": "fields.clientSecret"
}
```

**One rule still rejects it.** `validateTokenUrl` in
`source-declaration-schema.js` and `_token_endpoint` in `declared.py` require
the `tokenUrl` host to **equal the `baseUrl` host** ("a credential is only
ever sent to the host its connection names"). BILL mints tokens on
`auth.bill.com` / `auth.stage.bill.com` while the API is
`gateway.prod.bill.com` / `gateway.stage.bill.com`, so a strictly valid
declaration is impossible today. Running core's validator against the file
(`require("…/source-declaration-schema.js").validateSourceDeclaration(decl,
{ appSlug: "billcom", recipe, builtinSources: [] })`, development version
of 2026-12-22) returns exactly one error:

```
$.auth.tokenUrl: host "auth.bill.com" must be the $.baseUrl host; a credential is only ever sent to the host its connection names
```

Until it is relaxed, bundle ingestion refuses the data source and sync
stays off; the skill and the connection are unaffected. `scripts/validate.js`
here applies every other core rule and prints ONE labelled warning
(`⚠ WARNING: CORE SAME-HOST RULE …`) for this gap instead of failing. The
closed top-level vocabulary means no `_note` can be carried in the file —
this section is the note.

**Proposed relaxation** (keeps the anti-goal intact): allow a *literal*
(placeholder-free) https `tokenUrl` host that differs from the `baseUrl`
host **when both hosts are literal hostnames** in the reviewed bundle. A
literal host in a reviewed declaration is exactly as trusted as the literal
`baseUrl` — the secret is still only ever posted to a host the bundle names
in plain text. Placeholder hosts (`{config.<field>}` / `{fields.<field>}`)
keep the same-host rule, so a connection field can never redirect the secret
elsewhere.

1. `source-declaration-schema.js` `validateTokenUrl`: compute `literal` for
   the token host *and* the base host; replace `base.host !== host` with
   `!(literalToken && literalBase) && base.host !== host` (placeholder on
   either side → must match exactly as today). Update the doc comment.
2. `declared.py` `_token_endpoint`: after `_expand_url`, accept
   `host != self._host` only when the template host contains no `{` (and
   `self._base_template` host is likewise literal); the exchange still goes
   through the same egress guard (`_send` / `_Traced`) as every resource
   request, so the allow-list sees the token host too.
3. Tests: `services/apollo-graphql/tests/source-declaration-schema.test.js`
   (the `tokenUrl` cases next to "accepts a fixed host" — add "accepts a
   literal token host that differs from a literal baseUrl host" and keep
   "rejects a placeholder token host that differs"), and
   `services/data-ingestion/tests/test_native_declared.py` (an
   `oauth2_client_credentials` fixture whose token host ≠ base host must
   exchange, and a placeholder-host mismatch must still raise
   `declared_invalid_declaration`).

The sandbox note still applies: the declaration's `baseUrl` and `tokenUrl`
are production literals; a sandbox connection would need the engine to
honour the recipe's `environment` field, which the declared schema cannot
express today — that is a second, smaller gap, not required for production
sync.

## Unverified / verified API facts

Verified against the published OpenAPI document
(`https://developer.bill.com/openapi/bill-v3-api.json`, "BILL v3 API",
openapi 3.0.1) and the developer guides (including "OAuth client
credentials") on 2026-12-22:

- Hosts: sandbox `https://gateway.stage.bill.com/connect`, production
  `https://gateway.prod.bill.com/connect` (Sandbox vs Production guide).
- **OAuth client credentials** (BILL's recommended auth for AP/AR; devKey /
  sessionId is legacy, deprecation planned; not supported for BILL partners
  / app-partner integrations / webhooks): developer app from Profile icon →
  Connected apps → Create app, scope "Full access to my BILL org(s)"
  (payments + funding accounts; requires MFA) or "Accounting data access";
  client ID + secret shown once; ≤ 5 apps per org; secrets expire after 2
  years; deactivation permanent and revokes tokens; requires the admin role
  in a BILL product and "OAuth client credentials must be enabled for your
  organization"; the token inherits the creator's exact permissions.
- Token endpoint: production `https://auth.bill.com/authx/token`, sandbox
  `https://auth.stage.bill.com/authx/token`; `POST`
  `application/x-www-form-urlencoded`
  `grant_type=client_credentials&client_id=…&client_secret=…` → 200
  `{access_token, expires_in: 3600, token_type: "Bearer"}`. Credentials do
  not work across environments. Optional query `x_acting_on_ent_org`
  (Accountant Console only — not used).
- API calls: `Authorization: Bearer <access_token>` on
  `https://gateway.prod.bill.com/connect/v3/...` (sandbox
  `gateway.stage.bill.com`); no `devKey` / `sessionId` headers.
- Errors: 4XX / 5XX bodies are a JSON **array** of `BdcError`
  `{timestamp, code, severity, category, message, params?, detail?, help?}`.
  `BDC_1361` untrusted session; `BDC_1144` hourly cap; `BDC_1322`
  concurrency cap. (`BDC_1101` / `BDC_1102` / `BDC_1109` are legacy-login
  codes; the CLI still maps them to "reconnect" in case BILL emits them.)
- Lists: `max`, `page`, `filters`, `sort` query; `{results[], nextPage,
  prevPage}` (bills and received payments also return `count` / totals).
  Operators: `eq ne gt gte lt lte in nin sw fz` (the originally assumed
  `ct` / `ew` do **not** exist).
- Paths that differ from the brief: received payments are
  `/v3/receivable-payments` (not `received-payments`); chart of accounts is
  `/v3/classifications/chart-of-accounts`; there is no org-wide
  `/v3/documents` list — documents are per bill
  (`/v3/documents/bills/{billId}`) and uploads go to the same path with an
  octet-stream body; approvals are `POST /v3/bill-approvals/actions` (array
  body) + `GET /v3/bill-approvals/pending-user-approvals`, not
  `/bills/{id}/approve`; recurring bills are `/v3/recurringbills`; funding
  accounts split into `/v3/funding-accounts/banks|cards|ap-cards`;
  classifications are `accounting-classes`, `chart-of-accounts`,
  `departments`, `employees`, `items`, `jobs`, `locations` (no customers
  classification); `POST /v3/payments` exists and requires an MFA-trusted
  session.

Still unverified (not reachable without a BILL account):

- Exact field names inside list rows beyond the schema (the endpoint
  descriptions quote the OpenAPI property names; filterable / sortable
  field sets per resource are on developer.bill.com → "Filterable fields").
- Whether `GET /v3/login/session` accepts an OAuth **Bearer** token (it is
  documented for `sessionId` logins). `whoami` keeps calling it; `org`
  takes an explicit `organizationId` as the fallback. If it does not, switch
  `whoami` to `org` and drop the endpoint from the manifest.
- Whether `POST /v3/payments` succeeds under a "Full access" OAuth app
  (BILL says that scope "requires MFA" to create; whether the resulting
  token counts as MFA-trusted or still answers `BDC_1361` is unknown).
- The exact HTTP status and body of a token-endpoint failure (expired
  secret, deactivated app, wrong environment) — assumed 400/401 with an
  OAuth `error` body; the proxy treats any non-2xx as a failed exchange.
- The `clientId` / `clientSecret` `format` regexes in the recipe are
  permissive guesses (≥ 8 URL-safe characters); loosen if BILL issues other
  shapes.
- Whether the token request counts against the 20,000 calls / hour cap.

## Hosts

`gateway.prod.bill.com`, `gateway.stage.bill.com` (API) and
`auth.bill.com`, `auth.stage.bill.com` (token endpoints reached by the
proxy's exchange) — `requires.apis` lists all four.

## Layout

The root of this repository is laid out exactly like an in-tree
`apps/<slug>/` directory in [`marvin-os/marvin`](https://github.com/marvin-os/marvin)
(see `apps/README.md` there for the contract):

```
app-manifest.json                          # app metadata + API_KEY (client secret) authentication method + dataSources
skills/billcom/
├── SKILL.md                               # agent instructions (YAML frontmatter)
├── marvinos-manifest.json                 # setup.secrets + routes[] (2 hosts × 44 endpoints) + requiredConnections
└── billcom.js                             # the CLI
connections/billcom/
└── marvinos-connection.json               # connection recipe (api_key method: clientId + clientSecret + environment, guidance)
sources/billcom/
└── marvinos-source.json                   # declared data source (oauth2_client_credentials — same-host rule pending)
```

Everything else (`scripts/`, `tests/`, `.github/`, `package.json`, this
README, `LICENSE`) is repo tooling and is not part of the app bundle.

## GitHub-registered app

Like [`app-manyco`](https://github.com/marvin-os/app-manyco) and
[`app-tempstick`](https://github.com/marvin-os/app-tempstick), this
repository lives **outside** the core monorepo and is registered with
MarvinOS from GitHub: Admin → `/apps` → **Register from repository…** →
paste `https://github.com/marvin-os/app-billcom` and pick the branch for
the environment. It contains no registry envelope — just the normal in-tree
layout.

### Branches

| Branch        | MarvinOS environment |
|---------------|----------------------|
| `development` | development          |
| `staging`     | staging              |
| `production`  | production           |

The three branches are kept **identical** (same commit) until the registry
supports per-environment refs. Promote by fast-forwarding:
`git checkout staging && git merge --ff-only development`.

## Local development loop

Symlink this checkout into a core `marvin` checkout so the existing linters,
aggregate builders and seeders see it as a normal app:

```bash
cd /path/to/marvin
ln -s ../../app-billcom apps/billcom       # adjust the relative path to where this repo lives
node scripts/connections/check-recipes.js   # recipe coverage
node scripts/build-apps-aggregate.js        # or whatever the current aggregate step is
```

Standalone checks (no core checkout needed):

```bash
npm run validate     # node scripts/validate.js — manifest + cross-file consistency (1 labelled warning: core same-host rule)
npm test             # node --test — arg parsing, pagination walk (stubbed), retry policy, failure classification, write gating, CLI dry runs
node skills/billcom/billcom.js --help
```

## License

MIT — see [LICENSE](LICENSE).
