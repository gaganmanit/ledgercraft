# Changelog

All notable changes to Ledgercraft are recorded here. Dates are dd-mm-yyyy.

## 1.9.0 — 01-01-2027

### Books, audit and integrity
- Added explicit state machines for GST ITC flows and outward return amendment lifecycles (`lib/state-machine.js`, `lib/gst-itc-flows.js`, `lib/gst-amendment-lifecycle.js`, `lib/edit-log-view.js`).
- Tightened voucher guardrails: wash-entry and cash-only Payment/Receipt/Note checks, Fixed Asset purchases, case-insensitive duplicate numbering, bounded `nextNumberFor` rollover at `Number.MAX_SAFE_INTEGER` and the 24-character limit, strict money/date parsing, `-0` normalization, and `partyStatement` contra filtering.
- Hardened durability and audit controls: `prepareAudit` preflight before disk writes, 0-byte/blank-line and user-entity backup checks in `auditBackup`/`checkedAuditBackup`, mid-month GST and `stock.masters` period locks, MSME and credit-term optimistic concurrency checks on ledger edits/deletes, recursive forbidden-key and allowlist checks in `validateTransfer` (retaining Tally `ledger.tally` metadata), and CSV tab/formula neutralization across statement, worksheet, and table exports.

### GST, returns, RCM, ITC and IMS
- Expanded Section 34 credit review for SEWP/WPAY supplies, pre-`01-10-2025` post-supply discount ITC reversal confirmation, and cross-register GSTR-9 cutoffs.
- Hardened outward amendments with native service `uqc: "NA"` normalization, prior-filed tax-head validation ordered after the supply-type lock, duplicate-number composite keys (`cdnra`/`cdnura`), and holding of unlinked unregistered domestic notes out of returns and Table 3.2.
- Updated GSTR-3B for quarterly QRMP and ₹5 crore checks, negative `itc_avl` exemption, single-step BigInt Section 170 interest rounding, quarterly Rule 86B 1% cash floor limited to `> ₹50 lakh` months' positive forward output tax, and preserved domain validation errors on array payloads to `POST .../3b/settings`.
- Completed the RCM `itc-reclaim` workflow (backend and UI), chronology guards on writes (keeping credit notes awaiting reversal replayable), PoS restrictions, credit-note reversal cap, unclassified reversal lockout, `liabilityDate` allocation, and dated document filtering.
- Fixed Rule 36(4) cumulative/tolerance enforcement, `isNetPositiveGrossClaim`, duplicate/ambiguous GSTR-2B detection, RCM credit-note `-1` sign, `b2ba`/portal IMS inheritance blocking, downward-tax `pending` ban, `rule37Watch` RCM/CN splits, and exchange checks (88-prefix TRANSIN, vehicle plate regex, Rule 138(14) exempt goods, Part-A/non-Road stripping, JWS parsing, and PascalCase acknowledgement status).

### Ageing, stock, banking and Tally
- Added Section 43B(h) MSME audit (15-day/45-day limits, micro/small/medium categories, unpaid opening and late-booked bills), cross-FY bill-wise date guards, Tally split-bill GST references, and atomic carried `audit.jsonl` on Tally import.
- Fixed FIFO godown transfer shortage cost preservation, moving-average positive-lot costing and rebalance, and multi-batch same-day shortage checks.
- Hardened bank-rule ReDoS regex validation (covering bounded repeats on risky groups while allowing disjoint character classes like `/^NEFT\s+[A-Z0-9]+$/`) and two-column bank CSV `Dr`/`Cr` checks.

### Security and interface
- Persisted revoked sessions across restarts, queued hash-chained `workstation-audit.jsonl` logging for user changes, hardened sign-in throttling and NFC username normalization, added Fetch Metadata and encoded `index.html` blocking, and moved the locked start-link screen to CSP-clean CSS (`body[data-locked-screen]`).
- Added cross-tab draft clearing, company-scoped backup warning banners, `still(token)` / session-expiry guards, role-based input disabling on read-only forms, and removed 25 unused CSS classes (retaining the `gst-preview-total` UI test hook).

## 1.8.0 — 09-11-2026

### GST
- GSTR-3B is a complete working, not a grid of supply buckets. Tables 3.1, 3.2 (by place of supply for unregistered persons, composition dealers and UIN holders), 4 (A1 to D2 with the 2022 labels), 5 and 6.1 are built from the same workbook as GSTR-1. Credit is set off in the Rule 88A order (IGST first, then CGST and SGST in the order that leaves the least cash, never CGST against SGST), reverse charge is payable in cash only, and the screen ends in the cash to deposit per head.
- Interest under Section 50(1) at 18 percent on the cash part from the day after the due date to the payment date, with the Rule 88B relief for a cash-ledger balance credited before the due date; Section 50(3) at 18 percent on credit wrongly availed and utilised. Late fee under Section 47 as reduced by Notification 19/2021 with the nil, 1.5 crore, 5 crore and above caps. Due dates follow monthly filing or QRMP by state group.
- Download GSTR-3B JSON in the GSTN format (sup_details, inter_sup, itc_elg, inward_sup, intr_ltfee) beside the GSTR-1 download. Filing frequency and preceding-year turnover are saved per registration.
- Parties can be marked as composition dealers (Section 10); the flag flows into Tables 3.2 and 5.
- GSTR-2B matching tolerates small differences: 100 paise per head and on taxable value by default, and a supplier date within 3 days, both adjustable and saved. Such rows are "Matched within tolerance" and show every difference; exact matches stay "Matched".
- IMS (Invoice Management System) actions can be recorded on every 2B row: accept, reject, pending or no action, with reason and date and a full history. Rejected and pending documents leave the ITC available total, and the ITC desk refuses a claim whose evidence is rejected or pending on IMS.
- Rule 37 watch: purchase documents with ITC claimed whose supplier is unpaid beyond 180 days, with the proportional credit to reverse, the reversal period and the indicative interest; documents approaching the limit are listed too.
- The GSTR-1 upload JSON is checked against the published GSTN schema in the test suite. HSN quantities are reported with two decimals and the rounding is disclosed; shipping bill numbers are 3 to 7 digits.

### Bank reconciliation
- Every unmatched statement row suggests book entries with the same amount within three days, ranked by a shared UTR, cheque or reference number and then by date.
- Create a voucher from a statement row: choose the other ledger, the type (Receipt or Payment by default), date and narration; the voucher goes through the normal numbering, locks and edit log, and the row is matched in the same step.
- Rules learned from narrations suggest the ledger for the next similar row; rules can be edited and reordered. Statements can be imported from .xlsx as well as CSV. One statement row can be matched to several book entries and several rows to one entry.

### Stock and Tally
- Tally items valued at Avg. Cost import as moving average with a disclosed difference against Tally's periodic average, instead of being refused. Named batches import as lots with manufacturing and expiry dates, and a movement naming a batch consumes that batch only. Alternate units (1 Box = 12 Nos) convert exactly. LIFO, standard cost, last purchase cost and zero cost remain review exceptions with their reasons.
- The item view shows batches with quantity, value and expiry; stock journal lines take a batch, dates and a unit.

### Shared Mac
- Two Ledgercraft servers on different ports of this Mac no longer sign each other out: the start-link cookie and the user cookie are named after the port (`ledgercraft_session_<port>`, `ledgercraft_user_<port>`), and a browser still holding the old names is accepted once and moved over.
- Users and roles: owner, accountant and viewer with a passphrase each (scrypt), a 12-hour sliding session, and a Users page for the owner. Until a user is created the start link works exactly as before. Every edit-log entry names the signed-in user.
- Day book, ledger report and invoice register load 200 rows at a time from the server; totals cover every row. Saves return only the changed record.

### Mac
- The disk image opens as a drag-to-install window with an Applications shortcut and a backdrop arrow. The packaging tool lays the window out with Finder, carries the layout into the mastered image and verifies it, and strips the per-machine attributes macOS adds so the strict signature check passes.
- The nine native WebKit harnesses pass against the redesigned interface; the PowerShell bridge tests pass with pwsh installed.

## 1.7.0 — 09-11-2026

### Mac
- The disk image opens as a drag-to-install window with an Applications shortcut and a backdrop arrow.

### Interface
- New design system (`public/ledgercraft.css`, `docs/DESIGN.md`): a dark cloth cover for navigation with a red spine, white ruled pages, a red hairline on every money column and a double rule under totals. IBM Plex Sans and Plex Mono replace the previous serif and sans faces; bundled fonts shrink from 1.7 MB of TTF to about 360 KB of WOFF2.
- Light and dark pages. The choice follows the system until you pick one with the button at the foot of the cover.
- One reporting period for the whole book, set in the top bar; every statement follows it.
- Voucher entry: Return moves to the next field, ⌘ Return passes the voucher, ⌥ Return adds or fills a line; a half-entered voucher is kept as a draft and restored when you come back.
- Errors appear next to the form they belong to and are read out to assistive technology; a failed page offers "Try again" instead of a dead end.
- The finder is a proper combobox with listbox results.
- Companies page without numbering; the ledger report and day book show dd-mm-yyyy dates everywhere.
- Ledger picker in voucher entry: type any part of a ledger name or its group path and pick from a list that shows each ledger's group and current closing balance with Dr or Cr. Arrow keys move, Return chooses and moves to the amount, Escape closes. When nothing matches, "Create a ledger named …" opens a small form in the line, saves the ledger and selects it without leaving the voucher.
- Download CSV beside Print on every statement with a period (day book, ledger, trial balance, profit & loss, balance sheet, cash & bank, outstanding, invoice register) and on the Ledgers page. Amounts come out as plain numbers with a separate Dr/Cr column, totals included, in UTF-8 with a byte-order mark so that Excel shows ₹ correctly.
- Keyboard shortcuts list on ? and from the cover. Option (Alt) with C, P, R, J, S, U, D or N opens a new Contra, Payment, Receipt, Journal, Sales, Purchase, Debit note or Credit note when you are not typing in a field; the New voucher menu shows each key.
- Day book, ledger report and trial balance show 200 rows at a time with "Show 200 more rows". Search, counts and totals still cover every matching row, printing shows them all, and the CSV holds them all.
- Owner review lists what needs attention: GSTR-1 and GSTR-3B due dates for the latest completed month with GST documents, receivables more than 30 days overdue, bank statement rows without a match, purchase credit awaiting claim or review, and stock items needing review. Each line links to the screen that settles it; the review itself appears first and this block fills in when its checks finish.
- Bank reconciliation opens the most recent imported statement when none is chosen.

- A book that opened from its backup copy shows the server's warning on every page until the next clean save. Deleting a voucher, ledger or group sends the copy you were looking at, so a stale delete is refused.
- The profit and loss and balance sheet pages explain the financial-year rule in their introductions.
- Books settings under Books: numbering series for each voucher type (prefix, suffix with the {fy} token, width, restart each financial year and an optional next number) with the next number shown as the server will issue it, and books and GST period locks that each need a reason to set or lift. Every change is written to the edit log.
- Edit log under Books: every change to the books, newest first, filtered by dates, entry type and words, with a verified or broken chain shown at the top, action pills, links to the vouchers, GST documents and ledgers involved, and 100 entries at a time.
- Party statements under Books: sundry debtors and creditors with closing balance, amount overdue more than 30 days, ageing in six buckets, MSME marks and footer totals, plus a printable statement of account per party with running balance, due dates, overdue days, open items and a CSV download. The ledger report links to it for party ledgers.
- The ledger form takes credit days for sundry debtors and creditors and an MSME mark for creditors (45-day payment rule), and the ledgers table shows them.
- On a new voucher the suggested number follows the voucher date, so yearly series give the right number for a date in another financial year.

### Books
- Income and expense ledgers start every financial year at nil in the trial balance, ledger report and group summary. Earlier years' profit appears as one brought-forward row under Capital, and the balance sheet shows retained profit separately from the current year's profit.
- A profit and loss statement that starts at the books beginning includes the opening balances of income and expense ledgers, so a mid-year migration reconciles with the balance sheet.
- The group summary rolls subgroups into their parents; drilling into a group lists its subgroups with totals above its own ledgers.
- Every save is fsynced and keeps a rolling `.bak` beside `company.json` and `vouchers.json`. A book whose primary file is damaged opens from the backup and reports a warning.
- Same-day vouchers sort naturally (RCT-9 before RCT-10). Deletes honour an out-of-date copy when the request carries one.

### GST
- A sales credit note that reduces tax and is dated after the Section 34(2) cutoff is refused. The message gives the cutoff date and points to a financial credit note without GST.
- Purchases and purchase notes record the supplier's invoice date. The Section 16(4) deadline, GSTR-2B matching and the ITC screen follow it. The same supplier document booked on either side of 1 April is a duplicate.
- SEZ supplies need the recipient's GSTIN and can never fall into B2CS or B2CL.
- TDS, TCS, UIN, non-resident and OIDAR identifiers are accepted on parties with their roles; TDS and UIN holders are B2B customers.
- Reverse-charge reversals marked time-barred stay in the 4(C) working. Rates outside the notified slabs are refused unless an item is marked as a special rate. Services report UQC NA. Invoices may carry a round-off of up to 50 paise to a Round Off ledger.

### Stock, Tally and bank
- Tally service ledgers and mixed goods-and-services invoices import with each service's own amount, SAC and dated rate; a lump-sum service carries no quantity. Purchase ITC review binds each claimed service line to a dated receipt, so a goods-only claim can proceed while a service is pending. The Tally GST review screen gained supplier and service master forms. (Merged from the parallel Codex branch.)
- The Mac app no longer fails when port 4173 is taken by another program: it keeps 4173 when free and otherwise opens on another free loopback port.
- Stock opening values follow Tally's sign convention on import and export, so real TallyPrime exports project into active stock.
- Within a day, receipts are processed before issues. A shortage filled later by a priced receipt no longer blanks the year's closing stock, cost of goods sold and gross profit.
- A godown transfer short of stock becomes an item issue instead of aborting the stock replay.
- Bank statement import understands HDFC, SBI, ICICI and Axis layouts: preamble and footer lines, semicolon or tab separators, two-digit years, named months, timestamps and Rs./INR/₹ prefixes. Validation runs once per ledger and statement, so matching answers in milliseconds on a year of data. The reconciliation section may grow to 32 MiB.
- The Windows bridge refuses a start date after the books beginning and also exports Company.xml; when TrialBalance.xml is supplied the importer reconciles every ledger's closing balance. Payroll and non-accounting voucher types and custom primary groups no longer block an import. Exported masters carry party GSTIN, state, address and PIN.
- `npm run demo` (tools/seed-demo.mjs) builds the Saraswati Traders demonstration company through the public API.

### Server
- A per-workstation session token gates the local API. The server prints a start link once; the Mac app opens it automatically. Other programs on the same computer can no longer read or change the books over loopback without it.
- Static files are served from `public/` with path-traversal protection, correct MIME types, ETags and long-lived caching for fonts.
- Navigations from other pages are allowed again; cross-site fetches are still refused.
- Errors are mapped by kind: a missing company is 404, a missing reference file explains how to install it, internal faults return a reference id and are logged; validation messages stay 400.
- `/api/health` reports the app name, version and whether the GSTN reference resources are installed; the server warns at start when they are missing.
- Stricter response headers: no inline styles in the content security policy, no referrer, same-origin resource and opener policies. Same-site fetches from other local ports are refused like cross-site ones.
- The browser runner picks the next free port when 4173 is busy and prints the one it chose; the Mac app keeps its fixed port. Shutdown no longer waits forever on open connections.
- Tests that need downloaded resources skip with the file name instead of failing; a GitHub Actions workflow runs the suite on macOS and Linux for every push.
- `lib/money.js` gains `numberInWords` and `rupeesInWords` (crore, lakh, thousand) for printed documents.

## 1.4.0 — 08-11-2026
- First public release on GitHub: company books, GST billing and returns, stock, reconciliation, Tally migration and the Mac app.
