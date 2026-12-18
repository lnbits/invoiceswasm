# Invoices WASM

Create a traditional invoice with line items, quantities, billing details and a currency. Share its public link with a customer to collect one or more Lightning payments. The management page supports draft, open, paid and canceled invoices, editing, deletion and CSV export.

## Installation

Use LNbits 1.8.0-rc1 with the WASM APIs in [dev at 8cb59c1](https://github.com/lnbits/lnbits/commit/8cb59c1d92a57280687e5729b7a15babe443eef2). Use the SHA-256 file to verify `dist/invoiceswasm-0.1.0.zip` and install this runtime ZIP through LNbits' WASM extension management.

Approve these permissions and enable the extension.

- `ext.storage.read` and `ext.storage.write` manage owner-scoped invoices, payment attempts and receipts.
- `wallet.list` selects a Lightning wallet that can receive payments.
- `wallet.create_invoice_public` creates an invoice in the wallet bound to a saved payment attempt.
- `wallet.invoice_status` checks the stored status of incoming invoices bound to this extension, owner, wallet and attempt.
- `utils.basic` supplies currency conversion, BOLT11 amount, hash and expiry checks.

No spending permission or external service is required. Fiat invoices use the configured LNbits exchange rates.

After activation, visit `/ext/invoiceswasm`. The extension uses separate storage and can coexist with the [Python extension](https://github.com/lnbits/invoices). Existing Python records and URLs are not migrated.

## Sharing, printing and paying

Anyone with the public URL `/ext/invoiceswasm/<id>` can view the billing details, items and payment history. Share it only with the intended recipient. The public page omits wallet IDs, wallet credentials and private payment records.

The print button sends an escaped HTML invoice with the payment history and a QR code for the public link through the LNbits print bridge. Confirm printing, then choose a printer or **Save as PDF** in the browser. Printing and CSV exports require parent confirmation. The iframe uses LNbits' bundled Vue and Quasar assets and follows theme changes.

Only open invoices with an available balance accept new payments. A payer can reduce the suggested amount to make a partial payment. The payment dialog polls the server. Closing the dialog leaves the payment request active. Use **Show QR** to reopen the latest request in the same page session or refresh the balance with the refresh button.

## Payment accounting

- The extension tracks fiat amounts in integer minor units with up to two decimal places. Satoshi amounts are whole sats. The current fiat quote determines the Lightning amount for each attempt.
- All settlement, reconciliation, editing, deletion and payment creation exports use LNbits' per-owner `sync` lock. Run a single LNbits process per database.
- Each attempt reserves part of the balance before requesting a BOLT11. Up to 16 live requests can share the balance. A request asks for five minutes and uses the actual expiry in the returned BOLT11. The wallet and currency stay fixed after an attempt. Edits cannot reduce the total below paid and reserved funds.
- The extension checks unresolved attempts on payment status requests, public and management reads, edits and before creating another request. A confirmed settlement must match the expected amount and trusted host binding. Paid events and recovery write the same receipt keyed by payment hash. The receipt date records when the extension observed the settlement.
- An expired BOLT11 stays reserved until core reports the attempt failed. A pending result can indicate an unprocessed settlement. The extension reads stored status, so clearing a reservation may take until the next LNbits pending-payment check. An interrupted creation without a saved hash leaves a provisional reservation for five minutes.
- Previously issued requests can settle after cancellation or deletion. Deletion hides an invoice while retaining accounting records. If a backend reports success after a confirmed failure and replacement, a late settlement can still overpay an invoice. All recorded funds remain visible and refunds are manual.

## API

Routes are registered under `/api/v1/ext/invoiceswasm`. See `config.json` for the authenticated management routes and public owner contexts. Responses use `{"ok":true,"data":...}` or `{"ok":false,"error":"..."}`.

- `GET /invoices?offset=0` lists up to 25 invoices for the authenticated owner. When a page reaches its status lookup budget, the UI refreshes entries marked `incomplete` individually.
- `GET /public/<id>` returns the invoice, settled history, outstanding amount, pending reservations and amount available to pay.
- `POST /public/<id>/payments` accepts `famount` in minor units or whole sats. It returns an attempt ID, payment hash, BOLT11, satoshi amount and expiry.
- `GET /payments/<attempt>` checks the stored attempt and returns settlement status.

Aggregate scans are bounded at 20,000 rows per invoice and subject to LNbits runtime limits. CSV exports are limited to 10,000 rows and 1 MiB.

## Build and checks

Use Node.js, `jco` (tested with 1.37.0) and the target LNbits Python environment. When developing outside the LNbits data directory, set `PYTHONPATH` to the LNbits checkout and `PYTHON` to its virtual environment's Python executable.

```sh
make check
make build JCO=/path/to/jco
make runtime-check
make package
```

`make check` runs domain and print regressions, JavaScript syntax checks and manifest checks. `make build` bundles `dev/src` and compiles the WASM component. The frontend scripts in `static` run directly.

`make runtime-check` registers the component on an isolated LNbits host with temporary SQLite databases, FakeWallet and deterministic exchange rates. It exercises concurrent partial payments, missed settlements, replay, expiry, ownership and permission checks. `make package` builds and validates a runtime ZIP without development scripts or local data.
