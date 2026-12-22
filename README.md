# Bill.com App for MarvinOS

[BILL](https://www.bill.com) (Bill.com, `gateway.prod.bill.com`) — the AP/AR
platform an organization pays vendors and bills customers with — in
MarvinOS. Bundles the `billcom` skill (a dependency-free Node CLI,
`skills/billcom/billcom.js`, over the AP/AR surface of the
[BILL v3 API](https://developer.bill.com/reference/login); reads fully
documented, writes confirm-first) and the `billcom` **read-only data source**
declaration (`sources/billcom/marvinos-source.json`: vendors, bills,
invoices, customers, payments, received payments, vendor credits, credit
memos, chart of accounts, bill documents → `t_<org>_billcom`) — the latter
**pending a core change** (see [Data sync — core change required](#data-sync--core-change-required)).

## What it covers

- **Session:** `health` (unauthenticated), `whoami` (`/login/session`:
  organizationId, userId, mfaStatus), `org` (the organization profile).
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
  `payments create` needs an **MFA-trusted session** that an API login
  cannot establish — BILL answers `BDC_1361`; it is routed so the agent can
  explain why, not to move money unattended.

Not covered: Spend & Expense (different token / API family), Accountant
Console and partner operations, webhooks (no receiver), bank-account /
auto-pay changes (MFA), `PUT` replace of bill / invoice line items, bulk
endpoints, network invitations, exports.

## Credential (entered once on the Bill.com App page)

- **Bill.com API user login + developer key** — four values, all from the
  BILL web app: the sign-in **email** and **password** of a dedicated API
  user (Settings → Users), the **organization ID** (begins with `008`;
  Settings → Integrations → Manage Developer Keys, bottom of the page) and
  the organization's **AP & AR developer key** (`devKey`, same page).
  Vaulted as the `billcom` Connection (`label`, `username`, `password`,
  `organizationId`, `devKey`, optional `baseUrl`), shared org-wide by
  default or per user. `mbx-proxy` performs the login exchange on the wire
  (`POST /connect/v3/login` → `sessionId`, cached 30 minutes, re-login 5
  minutes before that and once on a 401; BILL idles sessions out after 35
  minutes and returns no expiry) and injects `sessionId: <session>` plus
  `devKey: <key>`; the CLI sends the `sessionId: proxy-internal` and
  `devKey: proxy-internal` sentinels and never handles a credential.
- **Environment:** production is `https://gateway.prod.bill.com`; a BILL
  sandbox organization lives at `https://gateway.stage.bill.com` with its
  own user, organization ID and key (no shared data). The optional
  `baseUrl` field records which one; the skill routes both hosts
  (RetailReady pattern) and the CLI picks the sandbox with `--base-url` /
  `BILLCOM_BASE_URL`.
- **OAuth note:** BILL now recommends **OAuth client credentials**
  (`POST https://auth.bill.com/authx/token`, sandbox
  `https://auth.stage.bill.com/authx/token`, 1-hour `access_token`, created
  under Profile → Connected apps) and calls developer-key logins "legacy —
  continue to work, deprecation will be announced". This bundle implements
  the login as requested; migrating is a manifest change to
  `loginExchange.grant: "client_credentials"` + `tokenUrl` (the Xero shape)
  with `clientId` / `clientSecret` connection fields and `Authorization:
  Bearer {{secret}}` — the `devKey` header then goes away.

Errors are a **JSON array** of `{timestamp, code BDC_xxxx, severity,
category, message}`. Rate limits are per developer key: 20,000 calls / hour
(`BDC_1144`), 200 logins / hour, 3 concurrent requests per organization
(`BDC_1322`). The CLI retries 429 / 5xx / `BDC_1322` with bounded backoff
honouring `Retry-After` (exit 6 when it gives up; `BDC_1144` is not retried).
401 / 407 / `BDC_1109` (session invalid) / `BDC_1101` / `BDC_1102` → reconnect
(exit 4); `BDC_1361` → MFA-trusted session required (exit 1 with guidance).

## Skill

`skills/billcom/` — two route groups, one per host (`https://gateway.prod.bill.com`,
`https://gateway.stage.bill.com`; host-only `baseUrl`, every path carries
`/connect/v3`), both with `auth.type: "loginExchange"` injecting the
exchanged session into header `sessionId` (template `{{secret}}`, not
Bearer) and `auth.additionalHeaders` injecting the vaulted `devKey`. 44
endpoints are routed per host:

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

CLI: `health` · `whoami` · `org` · `vendors list|get|create|update|archive` ·
`bills list|get|create|update|archive|pending-approvals|approve` ·
`invoices list|get|create|update` · `customers list|get` ·
`payments list|get|create` · `received-payments list|get` ·
`vendor-credits list|get` · `credit-memos list|get` · `accounts list` ·
`classifications <kind> list` · `documents list|get|upload` ·
`funding-accounts list` · `users list` · `recurring-bills list`
(`node skills/billcom/billcom.js --help`).

### Manifest shape: login exchange + extra static header

The route `auth` block is what `skill-route-sync.js` → `loginExchangeRule`
and `connection-route-sync.js` compile to proxy rules
(`[login_exchange, header]`):

```json
"auth": {
  "type": "loginExchange",
  "headerName": "sessionId",
  "template": "{{secret}}",
  "resolveOrder": ["organization", "user", "global"],
  "loginExchange": {
    "loginPath": "/connect/v3/login",
    "method": "POST",
    "bodyTemplate": { "username": "{{username}}", "password": "{{password}}", "organizationId": "{{organizationId}}", "devKey": "{{devKey}}" },
    "fields": { "username": "billcom-username", "password": "billcom-password", "organizationId": "billcom-organization-id", "devKey": "billcom-dev-key" },
    "successStatus": [200],
    "tokenPath": "sessionId",
    "defaultTtlSeconds": 1800,
    "refreshSkewSeconds": 300,
    "badCredentials": { "codePath": "0.code", "codes": ["BDC_1101", "BDC_1102"] }
  },
  "additionalHeaders": [
    { "headerName": "devKey", "secretName": "billcom-dev-key", "connectionField": "devKey", "template": "{{secret}}" }
  ]
}
```

- `loginExchange.fields` keys **must equal the connection field names**
  (`connection-route-sync.js`: "every `loginExchange.fields` placeholder is
  named like the connection field it reads"); `loginPath` is resolved
  against the route host (`login-exchange.ts`), hence `/connect/v3/login`.
- `badCredentials.codePath: "0.code"` works because BILL's error body is an
  array and the proxy's `getPath` walks dot segments (`"0"` indexes it).
- `additionalHeaders[]` ride beside the login-exchange rule exactly as on an
  apiKey route (`deriveAuthRules`: `[rule, ...apiKeyHeaderRules(auth).slice(1)]`);
  per connection they are resolved by `connectionField`
  (`apiKeyHeaderRules(route.auth, (header, i) => (i === 0 ? null :
  secretNames[header.connectionField] || null)).slice(1)`) and the route is
  skipped when it is missing. `injectedHeaderNames` lists both `sessionId`
  and `devKey` as strip headers, so the CLI's `proxy-internal` placeholders
  are replaced (`placeholderValues` default).

## Data source

`app-manifest.json` declares
`dataSources: [{ source: "billcom", connectionProviderKey: "billcom", engine: "declared" }]`
and `sources/billcom/marvinos-source.json` is the whole sync definition for
the platform's generic declared-source engine. One run per connection,
dataset `t_<org>_billcom`, one scheduled snapshot per run, production
gateway (the declaration's `baseUrl` is static; a sandbox connection would
need the engine to honour the recipe's `baseUrl` field, which the declared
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
per developer key).

### Data sync — core change required

**The declared-source engine cannot authenticate to BILL today.**
`services/apollo-graphql/prisma/seeds/system-data/source-declaration-schema.js`
accepts `auth.scheme` ∈ {`basic`, `bearer`, `header`, `query`} only, and
`services/data-ingestion/src/data_ingestion/native/declared.py`
`_authenticate` implements exactly those. BILL has no static credential —
the four vaulted fields must be exchanged for a `sessionId`. The
declaration therefore ships with

```json
"auth": {
  "scheme": "loginExchange",
  "loginPath": "/login",
  "method": "POST",
  "bodyTemplate": { "username": "fields.username", "password": "fields.password", "organizationId": "fields.organizationId", "devKey": "fields.devKey" },
  "successStatus": [200],
  "tokenPath": "sessionId",
  "header": "sessionId",
  "template": "{{secret}}",
  "defaultTtlSeconds": 1800,
  "refreshSkewSeconds": 300,
  "badCredentials": { "codePath": "0.code", "codes": ["BDC_1101", "BDC_1102"] },
  "additionalHeaders": [ { "name": "devKey", "value": "fields.devKey" } ]
}
```

plus a top-level `"_note"` saying so. Core currently **rejects** this file
(`$.auth.scheme: must be one of basic, bearer, header, query`), so bundle
ingestion will refuse the data source until the scheme exists; the skill
and connection are unaffected. `scripts/validate.js` here accepts the
scheme as a clearly labelled extension. The proposed core change, modelled
on `mbx-proxy/src/transparent-proxy/login-exchange.ts`:

1. `source-declaration-schema.js` — add `AUTH_SHAPES.loginExchange` with
   required `loginPath` (string starting with `/`, resolved against
   `baseUrl`), `bodyTemplate` (object; string leaves are `fields.<name>` /
   `config.<name>` references, validated with `checkReference`),
   `tokenPath` (dot-path), `header` (header name); optional `method`
   (`POST`), `successStatus` (2xx array, default 200/201/202), `template`
   (must contain `{{secret}}`, default `{{secret}}`), `defaultTtlSeconds`
   (default 3600), `refreshSkewSeconds` (default 300), `badCredentials`
   `{status?, codePath?, codes?}`, `additionalHeaders[{name, value}]`
   (value a `fields.*` / `config.*` reference). Also whitelist the `_note`
   key (or drop it from the declaration when the scheme lands).
2. `declared.py` — in `_authenticate`, for `scheme == "loginExchange"`:
   render `bodyTemplate` from the credential (`self._value(ref)` per leaf),
   `POST {base}{loginPath}` with `Content-Type: application/json` through
   the same host-checked `_send`, accept `successStatus`, read `tokenPath`
   from the JSON (dot-walk, array indices allowed), set
   `self._headers[header] = template.replace("{{secret}}", token)` and each
   `additionalHeaders[].name` from its reference; cache the token for
   `defaultTtlSeconds - refreshSkewSeconds` and re-login once on an
   upstream 401 (or when `badCredentials` does not match, raise
   `SourceUnavailable("declared_invalid_credential")`). Never log the body
   or the token (same discipline as login-exchange.ts).
3. Validator parity: this repo's `scripts/validate.js`
   `LOGIN_EXCHANGE_EXTENSION` block is the field list above — keep it in
   step with whatever core adopts, then delete the extension branch.

Alternatively, once the connection migrates to BILL OAuth client
credentials, the engine still needs a token grant (`client_credentials`),
i.e. the same scheme with `grant`; there is no static-credential path for
BILL either way.

`node scripts/validate.js` checks the declaration against the core rules
plus the extension; `node --test` pins the read contract above.

## Unverified / verified API facts

Verified against the published OpenAPI document
(`https://developer.bill.com/openapi/bill-v3-api.json`, "BILL v3 API",
openapi 3.0.1) and the developer guides on 2026-12-22:

- Hosts: sandbox `https://gateway.stage.bill.com/connect`, production
  `https://gateway.prod.bill.com/connect` (Sandbox vs Production guide).
- `POST /v3/login` body `{username, password, organizationId, devKey}`
  (`devKey`, `organizationId`, `username` required in the schema; `password`
  optional only because Accountant Console users send `consoleApiToken`
  instead) → 200 `{sessionId, organizationId, userId, trusted}`. No
  expiry in the response; sessions expire after 35 minutes of inactivity;
  `POST /v3/logout` exists. Login rate limit 200 / developer key / hour.
- Every other call takes `sessionId` and `devKey` as **headers**.
- Errors: 4XX / 5XX bodies are a JSON **array** of `BdcError`
  `{timestamp, code, severity, category, message, params?, detail?, help?}`.
  Bad credentials: `BDC_1101` ("User name and/or password do not match"),
  `BDC_1102` ("Developer key is invalid"); `BDC_1109` session invalid;
  `BDC_1361` untrusted session; `BDC_1144` hourly cap; `BDC_1322`
  concurrency cap. **The HTTP status of `BDC_1101` / `BDC_1102` is not
  documented** — `badCredentials` therefore matches on code only.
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
- Whether a 401 (vs 400) accompanies `BDC_1109`, so the proxy's
  "re-login once on 401" path fires; if BILL answers 400, the cached
  session simply expires at the 25-minute refresh.
- The `organizationId` format regex (`^008…`) in the recipe follows the
  "begins with 008" guide text; loosen it if BILL issues other shapes.
- Whether `GET /v3/login/session` is allowed for an untrusted session in
  every org configuration (used by `whoami` / `org`).

## Hosts

`gateway.prod.bill.com` and `gateway.stage.bill.com`
(`requires.apis: ["gateway.prod.bill.com", "gateway.stage.bill.com"]`).
The OAuth token hosts `auth.bill.com` / `auth.stage.bill.com` are not
routed (login method not used).

## Layout

The root of this repository is laid out exactly like an in-tree
`apps/<slug>/` directory in [`marvin-os/marvin`](https://github.com/marvin-os/marvin)
(see `apps/README.md` there for the contract):

```
app-manifest.json                          # app metadata + API_KEY (login pair) authentication method + dataSources
skills/billcom/
├── SKILL.md                               # agent instructions (YAML frontmatter)
├── marvinos-manifest.json                 # setup.secrets + routes[] (2 hosts × 44 endpoints) + requiredConnections
└── billcom.js                             # the CLI
connections/billcom/
└── marvinos-connection.json               # connection recipe (basic method: login + devKey, guidance)
sources/billcom/
└── marvinos-source.json                   # declared data source (loginExchange auth — core change pending)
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
npm run validate     # node scripts/validate.js — manifest + cross-file consistency (+ loginExchange extension)
npm test             # node --test — arg parsing, pagination walk (stubbed), retry policy, failure classification, write gating, CLI dry runs
node skills/billcom/billcom.js --help
```

## License

MIT — see [LICENSE](LICENSE).
