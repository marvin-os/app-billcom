---
name: billcom
description: "BILL (Bill.com) v3 API — an organization's accounts payable and receivable: vendors, bills (with approvals), AP payments, vendor credits, recurring bills; customers, invoices, received payments, credit memos; chart of accounts and classifications, bill documents, funding bank accounts, users. Use when the user asks what we owe, what is due / unpaid / awaiting approval, what a vendor or customer was paid, wants a vendor / bill / invoice created or updated, a bill approved, or a document attached to a bill. Writes are confirm-first; creating payments needs an MFA-trusted session a person must provide. Auth is injected by the proxy (OAuth2 client credentials) — no credential handling needed."
user-invocable: true
homepage: https://developer.bill.com/docs/oauth-client-credentials
metadata:
  {
    "openclaw":
      {
        "emoji": "🧾",
        "requires": { "bins": ["node"] },
        "install": [],
      },
  }
---

> **MarvinOS:** This skill runs inside the MarvinOS sandbox. Auth is injected
> on the wire by the `mbx-proxy` sidecar from the org's (or the user's own)
> Bill.com connection: the vaulted BILL developer-app credentials
> (`billcom-client-id`, `billcom-client-secret`). `billcom.js` sends
> `Authorization: Bearer proxy-internal` — a non-secret sentinel — and the
> proxy mints the access token itself (OAuth2 client credentials:
> `POST https://auth.bill.com/authx/token`, sandbox `auth.stage.bill.com`,
> 1-hour token, refreshed before expiry), swaps in the real Bearer token on
> outbound HTTPS to `gateway.prod.bill.com` / `gateway.stage.bill.com`, and
> re-mints once when BILL answers 401. There are **no** `devKey` /
> `sessionId` headers (that is BILL's deprecated legacy login). The client
> secret and the token never reach the sandbox, by design.
>
> Consequences you MUST internalise:
>
> - NEVER ask the user to paste a client ID, client secret or token into chat,
>   and never put one in a header, env var or file yourself — just run the
>   commands below. **Do NOT call `/authx/token`, `/v3/login` or
>   `/v3/logout` yourself** and do not try to read, decode or cache a token.
> - If there is no connection the proxy fails the request with HTTP **407**
>   whose JSON body has `errorCode: "missing_secret"` and a `remedy` carrying
>   the Connect link — that is the only real evidence of a missing connection.
>   The values come from a BILL developer app (BILL web app → Profile icon →
>   Connected apps → Create app; admin role required; scope "Full access to
>   my BILL org(s)" or "Accounting data access"; the secret is shown once);
>   an **org admin** enters them on the **Bill.com App page** in MarvinOS
>   (Connect). `billcom.js` prints the `X-MarvinOS-Proxy-Hint` header as
>   `proxyHint`.
> - Production (`gateway.prod.bill.com`, real money) and sandbox
>   (`gateway.stage.bill.com`, simulated) are separate organizations with
>   separate apps; credentials do not work across environments. The
>   connection's label / Environment field says which one was connected; the
>   CLI defaults to production — pass
>   `--base-url https://gateway.stage.bill.com` (or `BILLCOM_BASE_URL`) for a
>   sandbox connection. If results look empty or unexpected, ask which one.
> - BILL errors are a **JSON array** of `{timestamp, code BDC_xxxx, severity,
>   category, message}` with a real HTTP status. **401 / 407** → exit 4 →
>   reconnect / update on the App page (the proxy already re-minted the token
>   once; a persistent 401 means the client secret expired — BILL secrets
>   last 2 years — the app was deactivated in BILL, which is permanent, or the
>   credentials belong to the other environment). **403** on payments or
>   funding accounts = the app was created with the "Accounting data access"
>   scope — a new "Full access" app is needed, not a retry. **BDC_1361** =
>   untrusted session: the operation (creating payments, enabling auto-pay,
>   adding bank accounts) needs MFA, which a client-credentials token does not
>   carry — a person finishes it in BILL. **BDC_1144** = 20,000 calls / hour
>   cap (wait for the next hour, exit 6); **BDC_1322** = 3 concurrent requests
>   per organization — the CLI retries with backoff; never run several
>   `billcom.js` calls in parallel. **429 / 5xx** are retried automatically
>   (bounded, honouring `Retry-After`); exit 6 means it gave up — wait, don't
>   loop.
> - To find out whether it works: **run `whoami`** (`GET /login/session`).
>   It is documented for the legacy login and **unverified with a Bearer
>   token** — if it fails while `vendors list --max 1` works, use
>   `org <organizationId>` (id begins with 008) and treat the connection as
>   healthy.

# billcom

Read and manage an organization's BILL (Bill.com) AP and AR from the sandbox.
The CLI is dependency-free and runs with `node` from this skill's directory
(the `dir:` that `marvin-caps skills` prints for `billcom`):

```bash
node billcom.js <resource> <action> [args] [--flags]
node billcom.js --help
```

## When to use

✅ "What do we owe and when?", "which bills are unpaid / overdue / waiting for
approval?", "what did we pay Acme last quarter?", "which invoices are still
open and who owes us?", "what came in this week?", "create a bill for this
vendor invoice", "add this vendor", "approve bill X", "attach this PDF to
bill X", "what is the chart of accounts / department list?", "which bank
account funds our payments?".

❌ Spend & Expense (cards, budgets, reimbursements — a different BILL token
and API family, not routed), BILL Accountant Console / partner operations,
webhooks (this app hosts no receiver), **sending money** (`payments create`
is routed but needs an MFA-trusted session — expect `BDC_1361`; a person pays
in the BILL web app), bank-account or vendor-auto-pay changes (same MFA rule).

## Workflow

1. **Orient.** `whoami` (organizationId, userId, mfaStatus) proves the
   connection and `org` names the organization. `accounts list`,
   `classifications departments list`, `funding-accounts list` are small
   reference lists everything else refers to by id.
2. **AP.** `bills list` is the payable ledger: filter with BILL's own syntax —
   `--filter 'paymentStatus:eq:UNPAID'`, `--filter 'dueDate:lte:"2026-02-28"'`,
   `--filter 'vendorId:eq:009…'`, `--filter 'updatedTime:gte:"2026-01-01T00:00:00.000Z"'`
   (compound: comma-separate) — and sort with `--sort dueDate:asc`. Line
   items are embedded in each bill. `bills pending-approvals` is what the API
   user can approve. `payments list` is money sent (each payment lists its
   `billPayments[]`); `vendor-credits list` the credits that offset bills.
3. **AR.** `invoices list` (line items embedded), `customers list`,
   `received-payments list` (each with `invoicePayments[]`), `credit-memos list`.
4. **Paging.** Every list returns `{results[], nextPage, prevPage}`; the CLI
   asks for `--max 100` per page and `--all` follows `nextPage` (bounded by
   `--max-pages`, default 20 × 100). Prefer one filtered `--all` over many
   `get` calls — the concurrency limit is 3 per organization.
5. **Writes** (see Safety): `vendors create|update|archive`,
   `bills create|update|archive|approve`, `invoices create|update`,
   `documents upload`, `payments create`. Preview with `--dry-run`, confirm
   with the user, then run with `--allow-write`.

## Commands

```bash
# Session
node billcom.js health
node billcom.js whoami
node billcom.js org

# AP
node billcom.js vendors list [--filter 'name:sw:"Acme"'] [--sort name:asc] [--all]
node billcom.js vendors get <vendorId>
node billcom.js vendors create --file vendor.json --dry-run        # {name, address{line1,city,stateOrProvince,zipOrPostalCode,country}, email?, …}
node billcom.js vendors create --file vendor.json --allow-write
node billcom.js vendors update <vendorId> --body '{"email":"ap@acme.com"}' --allow-write
node billcom.js vendors archive <vendorId> --allow-write
node billcom.js bills list [--filter 'paymentStatus:eq:UNPAID'] [--sort dueDate:asc] [--all]
node billcom.js bills get <billId>
node billcom.js bills create --file bill.json --dry-run            # {vendorId, dueDate, invoice{invoiceNumber,invoiceDate}, billLineItems[{amount,…}]}
node billcom.js bills create --file bill.json --allow-write
node billcom.js bills update <billId> --body '{"description":"…"}' --allow-write
node billcom.js bills archive <billId> --allow-write
node billcom.js bills pending-approvals
node billcom.js bills approve <billId>... [--deny] [--comment "…"] --allow-write
node billcom.js payments list [--filter 'vendorId:eq:<vendorId>'] [--all]
node billcom.js payments get <paymentId>
node billcom.js payments create --file payment.json --dry-run      # MFA-trusted session required — usually BDC_1361
node billcom.js vendor-credits list|get <id>
node billcom.js recurring-bills list

# AR
node billcom.js customers list|get <customerId>
node billcom.js invoices list [--filter 'paymentStatus:eq:OPEN'] [--all]
node billcom.js invoices get <invoiceId>
node billcom.js invoices create --file invoice.json --allow-write   # {customer{id}, invoiceLineItems[{price,quantity,…}], dueDate?, …}
node billcom.js invoices update <invoiceId> --body '{"dueDate":"2026-03-31"}' --allow-write
node billcom.js received-payments list|get <id>
node billcom.js credit-memos list|get <id>

# Reference data + documents
node billcom.js accounts list
node billcom.js classifications <chart-of-accounts|items|departments|locations|jobs|accounting-classes|employees> list
node billcom.js funding-accounts list
node billcom.js users list
node billcom.js documents list <billId>
node billcom.js documents get <documentId>
node billcom.js documents upload <billId> ./invoice.pdf [--name invoice.pdf] --allow-write
```

Flags: `--max 1-100`, `--page <token>`, `--all`, `--max-pages N`,
`--filter 'field:op:value[,…]'` (ops `eq ne gt gte lt lte in nin sw fz`;
quote date-times), `--sort 'field:asc|desc'`; `--json` prints the raw API
page where the CLI otherwise adds a summary; `--compact` single-line JSON;
`--dry-run` prints the exact request (method, url, headers with the
sentinels, body) without sending; `--body '<json>'` / `--file <path>` give
the raw body for create / update; `--base-url` / `BILLCOM_BASE_URL` select
the sandbox gateway.

Exit codes: `0` ok · `1` API error (400 validation, 403 permission, 404,
BDC_1361) · `2` usage · `3` network · `4` auth (401/407/BDC_1109/1101/1102 →
Connect on the App page) · `5` refused write · `6` rate limited / BILL
unavailable after retries.

## Safety — writes are confirm-first

1. **Never run a create / update / archive / approve / upload / payment
   command without the user's explicit ask.** The CLI refuses them (exit 5)
   unless `--allow-write` is given; only add it when the user asked for
   exactly that change. Use `--dry-run` first and echo the payload (or a
   summary — "bill for Acme, invoice 1042, $1,250.00 due 2026-03-01, 2 lines")
   so there is a record.
2. **Bills and invoices are financial records.** `bills create` needs
   `vendorId`, `dueDate`, `invoice{invoiceNumber, invoiceDate}` and
   `billLineItems[]`; BILL rejects duplicate invoice numbers per vendor unless
   `allowDuplicateInvoiceNumber` is set — do not set it to force a duplicate
   through. `update` is a PATCH: send only the fields to change; changing the
   number of line items needs `PUT` (not routed — tell the user).
3. **`bills approve`** acts as the connected API user and makes the bill
   payable. Confirm the ids (and `--deny` + `--comment` when denying).
4. **`payments create` moves money** and needs a "Full access" app AND an
   MFA-trusted session; a client-credentials token is not MFA-trusted, so
   BILL normally answers 403 or `BDC_1361`. Never work around it; report
   that a person must pay in BILL.
5. **Archive is reversible** (restore is in BILL) but hides the record from
   lists — confirm, and never archive to "clean up" on your own initiative.
6. **Production is live money.** When a sandbox connection exists too,
   rehearse writes there first (`--base-url https://gateway.stage.bill.com`).
7. **Rate limits:** 20,000 calls / hour per app, 3 concurrent
   requests per organization. The CLI retries 429 / 5xx / BDC_1322 with
   bounded backoff; on exit 6, wait rather than loop. Never parallelise.

## Data source

The Bill.com app is also declared as a **read-only data source**
(`sources/billcom/marvinos-source.json`): vendors, bills, invoices,
customers, payments, received payments, vendor credits, credit memos, chart
of accounts and bill documents → `t_<org>_billcom`, one snapshot per run.
**It needs one core rule relaxed first** — the declared-source engine has
`oauth2_client_credentials`, but requires the token URL to be on the API
host, and BILL mints tokens at `auth.bill.com` while the API is
`gateway.prod.bill.com` (README → "Data sync — one core rule to relax"); until
that lands the Data page cannot turn sync on for Bill.com; use this CLI
(and `--all` walks) instead. Once
sync is on, prefer the warehouse tables for history, joins and "last 90
days" questions and this CLI for *now* and for writes.

## Notes

- Ids are prefixed by type: vendors `009…`, bills `00n…`, invoices `00e…`,
  customers `0cu…`, payments `stp…`, organizations `008…`, completed
  documents `00h…` (`0du…` while uploading).
- Money is a decimal number in the organization's base currency (not cents);
  dates are `YYYY-MM-DD`; `createdTime` / `updatedTime` are ISO-8601 UTC.
- `documents list` returns a `downloadLink` per document; fetch it with the
  same `Authorization: Bearer proxy-internal` header (through the proxy) to
  get bytes.
- This skill uses BILL's recommended OAuth client credentials; the legacy
  developer-key / sessionId login is deprecated by BILL and not routed.
- Output is JSON by default so it can be piped into further processing.
