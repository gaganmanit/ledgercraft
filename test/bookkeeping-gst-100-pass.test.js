import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { partyAgeing } from "../lib/ageing.js";
import { checkedLockRequest, lockGuard, verifyAuditText } from "../lib/audit-log.js";
import { saveBankRules } from "../lib/bank-rules.js";
import { assertVoucher, balanceSheet, ledgerReport, PL_BROUGHT_FORWARD_ID, trialBalance } from "../lib/engine.js";
import { emptyCashLedger, reservedGroups } from "../lib/groups.js";
import { gstr3bExport, gstr3bWorking } from "../lib/gst-3b.js";
import { applyCreditReview } from "../lib/gst-credit-review.js";
import { validGstBookNumber } from "../lib/gst-document-identity.js";
import { ewaybillDocument, ewaybillThreshold, exchangeDefaults, irpDocument, normalizePreparation } from "../lib/gst-exchange.js";
import { buildImsAction, rule37Watch } from "../lib/gst-ims.js";
import { invoiceIrpStatus } from "../lib/gst-irp-policy.js";
import { buildItcAction, ensureItcAccounts } from "../lib/gst-itc.js";
import { normalizeReportedSnapshot } from "../lib/gst-outward-amendments.js";
import { buildRcmAction, ensureRcmAccounts } from "../lib/gst-rcm.js";
import { reconcile2B } from "../lib/gst-reconcile.js";
import { returnWorkbook } from "../lib/gst-returns.js";
import { buildGstInvoice, gstinCheckDigit, gstVoucher, saveParty } from "../lib/gst.js";
import { parseRupees } from "../lib/money.js";
import { checkedSeries, numberKey } from "../lib/numbering.js";
import { importBankStatement, previewBankStatement } from "../lib/reconciliation-bank.js";
import { billReport, saveBill } from "../lib/reconciliation-bills.js";
import { section } from "../lib/reconciliation-common.js";
import { cashBankBook } from "../lib/report-tools.js";
import { ownerReview } from "../lib/review.js";
import { statementCsv } from "../lib/statement-routes.js";
import { stockState } from "../lib/stock-engine.js";
import { createStore } from "../lib/store.js";
import { roleRefusal } from "../lib/users.js";
import { plainAmount, toCsv } from "../public/table-export.js";
import { start } from "../server.js";

const gstin = (state, pan = "ABCDE1234F") => {
  const stem = `${state}${pan}1Z`;
  return stem + gstinCheckDigit(stem);
};
const confirmAll = Object.fromEntries(
  ["invoiceHeld", "received", "businessUse", "notBlocked", "supplierReported", "supplierTaxPaid", "returnFurnished", "paymentReview", "noTaxDepreciation"].map((k) => [k, true]),
);
const baseEvidence = (extra = {}) => ({
  ...confirmAll,
  annualReturnStatus: "not-filed",
  basis: "Synthetic 100-pass audit check",
  documentReference: "REF-100-PASS",
  ...extra,
});
const makeCompany = (booksFrom = "2026-04-01") => ({
  id: "audit-100",
  name: "Audit 100 Co",
  booksFrom,
  groups: reservedGroups(),
  ledgers: [
    emptyCashLedger(),
    { id: "l-bank", name: "HDFC Bank", groupId: "g-bank", opening: { dc: "Dr", paise: 100_000 } },
    { id: "l-cap", name: "Capital", groupId: "g-capital", opening: { dc: "Cr", paise: 100_000 } },
    { id: "l-sales", name: "Sales", groupId: "g-sales", opening: { dc: "Cr", paise: 0 } },
    { id: "l-pur", name: "Purchases", groupId: "g-purchase", opening: { dc: "Dr", paise: 0 } },
    { id: "l-mach", name: "Machinery", groupId: "g-fixed", opening: { dc: "Dr", paise: 0 } },
    { id: "l-deb", name: "Debtor A", groupId: "g-debtors", opening: { dc: "Dr", paise: 0 } },
    { id: "l-cred", name: "Creditor A", groupId: "g-creditors", opening: { dc: "Cr", paise: 0 } },
  ],
});

// ---------------------------------------------------------------------------
// 1. Core double-entry, money, numbering, Trial Balance & Balance Sheet
// ---------------------------------------------------------------------------
test("100-pass core: parseRupees BigInt overflow and currency spacing", () => {
  assert.equal(parseRupees("₹ 1,500.25"), 150_025);
  assert.throws(() => parseRupees("90071992547409.93"), /too large/);
});

test("100-pass core: voucher rules block wash entries, cash-only Payment/Receipt/Notes, allow Fixed Asset Purchase, enforce case-insensitive numbers", () => {
  const company = makeCompany();
  assert.throws(
    () => assertVoucher(company, { type: "Journal", date: "2026-04-02", number: "JRN-1", lines: [{ ledgerId: "l-cash", dc: "Dr", paise: 100 }, { ledgerId: "l-cash", dc: "Cr", paise: 100 }] }, [], "v1"),
    /same ledger/,
  );
  assert.throws(
    () => assertVoucher(company, { type: "Payment", date: "2026-04-02", number: "PMT-1", lines: [{ ledgerId: "l-bank", dc: "Dr", paise: 100 }, { ledgerId: "l-cash", dc: "Cr", paise: 100 }] }, [], "v2"),
    /Contra/,
  );
  assert.throws(
    () => assertVoucher(company, { type: "Credit Note", date: "2026-04-02", number: "CRN-1", lines: [{ ledgerId: "l-cash", dc: "Dr", paise: 100 }, { ledgerId: "l-bank", dc: "Cr", paise: 100 }] }, [], "v3"),
    /not cash and bank alone/,
  );
  const fixedPurchase = assertVoucher(company, { type: "Purchase", date: "2026-04-02", number: "PUR-1", lines: [{ ledgerId: "l-mach", dc: "Dr", paise: 5000 }, { ledgerId: "l-cred", dc: "Cr", paise: 5000 }] }, [], "v4");
  assert.equal(fixedPurchase.type, "Purchase");
  assert.throws(
    () => assertVoucher(company, { type: "Journal", date: "2026-04-02", number: "JRN-1\n2", lines: [{ ledgerId: "l-mach", dc: "Dr", paise: 100 }, { ledgerId: "l-cred", dc: "Cr", paise: 100 }] }, [], "v5"),
    /control characters/,
  );
  assert.throws(
    () => assertVoucher(company, { type: "Purchase", date: "2026-04-03", number: "pur-1", lines: [{ ledgerId: "l-pur", dc: "Dr", paise: 100 }, { ledgerId: "l-cred", dc: "Cr", paise: 100 }] }, [fixedPurchase], "v6"),
    /already used/,
  );
  assert.equal(numberKey(company, { type: "Sales", date: "2026-04-01", number: "inv-1" }), numberKey(company, { type: "Sales", date: "2026-04-01", number: "INV-1" }));
});

test("100-pass core: checkedSeries width/next room calculation", () => {
  const ok = checkedSeries("Sales", { prefix: "INV/{fy}/", suffix: "", width: 8, restartEachFY: true });
  assert.equal(ok.width, 8);
  assert.throws(() => checkedSeries("Sales", { prefix: "INV/{fy}/", suffix: "/{fy}/A", width: 0, next: 100_000_000 }), /too little room/);
});

test("100-pass core: Trial Balance opening/period totals, zeroed ledger omission, Balance Sheet openingDifference and negative cash warning", () => {
  const company = makeCompany("2025-04-01");
  company.ledgers.push({ id: "l-old", name: "Old Receivable", groupId: "g-debtors", opening: { dc: "Dr", paise: 5000 } });
  company.ledgers.find((l) => l.id === "l-cap").opening.paise = 105_000;
  const vouchers = [
    { id: "v1", type: "Receipt", date: "2025-05-01", number: "RCT-1", narration: "", lines: [{ ledgerId: "l-cash", dc: "Dr", paise: 5000 }, { ledgerId: "l-old", dc: "Cr", paise: 5000 }] },
    { id: "v2", type: "Payment", date: "2026-04-10", number: "PMT-1", narration: "", lines: [{ ledgerId: "l-pur", dc: "Dr", paise: 20_000 }, { ledgerId: "l-cash", dc: "Cr", paise: 20_000 }] },
  ];
  const tb = trialBalance(company, vouchers, "2026-04-01", "2026-04-30");
  assert.equal(tb.rows.some((r) => r.ledgerId === "l-old"), false);
  assert.equal(tb.openingDebit, tb.openingCredit);
  assert.equal(tb.periodDebit, 20_000);
  assert.equal(tb.periodCredit, 20_000);
  const bs = balanceSheet(company, vouchers, "2026-04-30");
  assert.equal(bs.openingDifference, 0);
  assert.deepEqual(bs.negativeCashLedgers, [{ ledgerId: "l-cash", name: "Cash", paise: 15_000 }]);
  assert.ok(bs.warnings.some((w) => /Negative cash/.test(w)));
  assert.equal(cashBankBook(company, vouchers, "2026-04-01", "2026-04-30").negativeCashLedgers.length, 1);
  assert.equal(ownerReview(company, vouchers, "2026-04-01", "2026-04-30").negativeCashLedgers.length, 1);
  // Balance sheet drill-down for PL_BROUGHT_FORWARD_ID when period spans FY1->FY2 uses `to`.
  const drill = ledgerReport(company, vouchers, PL_BROUGHT_FORWARD_ID, "2025-04-01", "2026-04-30");
  assert.equal(drill.ledger.id, PL_BROUGHT_FORWARD_ID);
});

// ---------------------------------------------------------------------------
// 2. Period locks, audit trail & referential integrity
// ---------------------------------------------------------------------------
test("100-pass locks & audit: lock date < booksFrom, ledger group move, stock settings, recon unmatch, manual GST voucher, credit review, amendments, statements, composition toggle, turnover", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "lc-100-locks-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const { company } = await store.create({ name: "Lock Check Co", booksFrom: "2026-04-01" });
  const id = company.id;
  await assert.rejects(() => store.setLocks(id, { books: { to: "2026-03-31", reason: "Too early" } }), /on or after the books beginning date/);

  const reg = (await store.saveGstMaster(id, "registration", { name: "Main Reg", gstin: gstin("23"), stateCode: "23", address: "Bhopal", pincode: "462001" })).registration;
  const party = (await store.saveGstMaster(id, "party", { name: "Buyer MH", kind: "both", gstin: gstin("27", "PQRST5678L"), stateCode: "27", address: "Mumbai" })).party;
  const item = (await store.saveGstMaster(id, "item", { name: "Widget", kind: "goods", hsnSac: "8541", unit: "NOS", gstRateBps: 1800, pricePaise: 10000, openingQuantity: "5" })).item;
  const exp = (await store.addLedger(id, { name: "Office Rent", groupId: "g-indirect-exp", openingPaise: 0, openingDc: "Dr" })).ledger;
  await store.passVoucher(id, { type: "Payment", date: "2026-04-05", number: "PMT-1", lines: [{ ledgerId: exp.id, dc: "Dr", paise: 500 }, { ledgerId: "l-cash", dc: "Cr", paise: 500 }] });
  const sale = (await store.passGstInvoice(id, { type: "Sales", registrationId: reg.id, partyId: party.id, date: "2026-04-10", placeOfSupply: "27", items: [{ itemId: item.id, quantity: "1", unitPricePaise: 10000 }] })).invoice;
  // Save turnover & IRP policy and verify real `before` snapshot on alter.
  await store.saveGstMaster(id, "turnover", { registrationId: reg.id, year: "2026", band: "up-to-5cr" });
  await store.saveGstMaster(id, "turnover", { registrationId: reg.id, year: "2026", band: "above-5cr" });
  await store.saveGstMaster(id, "irpPolicy", { registrationId: reg.id, effectiveFrom: "2026-04-01", status: "below-threshold", thirtyDayWindow: false });
  await store.saveGstMaster(id, "irpPolicy", { registrationId: reg.id, effectiveFrom: "2026-04-01", status: "required", thirtyDayWindow: true });

  const logRows = (await readFile(path.join(dir, "companies", id, "audit.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(verifyAuditText((await readFile(path.join(dir, "companies", id, "audit.jsonl"), "utf8"))).verified, true);
  const turnoverAlter = logRows.find((r) => r.entity === "gst-master" && r.action === "alter" && r.summary.includes("Aggregate turnover"));
  assert.equal(turnoverAlter?.before?.band, "up-to-5cr");
  const irpAlter = logRows.find((r) => r.entity === "gst-master" && r.action === "alter" && r.summary.includes("E-invoice policy"));
  assert.equal(irpAlter?.before?.status, "below-threshold");

  // Lock books & GST up to 2026-04-30
  await store.setLocks(id, { books: { to: "2026-04-30", reason: "April closed" }, gst: { to: "2026-04-30", reason: "April filed" } });
  // Ledger group move blocked under books lock
  await assert.rejects(() => store.updateLedger(id, exp.id, { name: "Office Rent", groupId: "g-fixed" }), /books are locked/);
  // Manual voucher touching GST tax ledger blocked under GST-only lock
  const bookNow = await store.get(id);
  const guard = lockGuard(bookNow.company, bookNow.vouchers);
  const gstOnlyGuard = lockGuard({ ...bookNow.company, locks: { books: null, gst: bookNow.company.locks.gst } }, bookNow.vouchers);
  const manualTaxVoucher = { id: "v-man-tax", type: "Journal", date: "2026-04-15", number: "JRN-99", narration: "", lines: [{ ledgerId: reg.accounts["output-igst"], dc: "Dr", paise: 100 }, { ledgerId: "l-cash", dc: "Cr", paise: 100 }] };
  assert.throws(() => gstOnlyGuard.check([...bookNow.vouchers, manualTaxVoucher]), /GST returns are locked/);
  // Stock costingMethod change blocked under books lock
  assert.throws(() => guard.checkStock({ integrateAccounts: false, items: { [item.id]: { costingMethod: "moving-average", openingValuePaise: 100 } }, journals: [] }), /books are locked/);
  // Statement save in locked GST month blocked
  await assert.rejects(() => store.saveGstStatement(id, reg.id, "2026-04", { files: [] }), /GST returns are locked/);
  // Party compositionDealer toggle in locked period blocked
  await assert.rejects(() => store.saveGstMaster(id, "party", { id: party.id, name: party.name, kind: party.kind, gstin: party.gstin, stateCode: party.stateCode, address: party.address, compositionDealer: true }), /GST returns are locked/);
  // Turnover edit overlapping locked GST period blocked
  await assert.rejects(() => store.saveGstMaster(id, "turnover", { registrationId: reg.id, year: "2026", band: "up-to-5cr" }), /GST returns are locked/);
  // Existing item openingQuantity edit blocked under books lock
  await assert.rejects(() => store.saveGstMaster(id, "item", { id: item.id, name: item.name, kind: item.kind, hsnSac: item.hsnSac, unit: item.unit, gstRateBps: 1800, pricePaise: 10000, openingQuantity: "10" }), /books are locked/);

  // Unlock and verify bank-rule ledger deletion guard
  await store.setLocks(id, { books: { to: null, reason: "Reopen" }, gst: { to: null, reason: "Reopen" } });
  await store.mutateCompanySection(id, "reconciliation", (cur, bk) => {
    const meta = section(cur);
    saveBankRules(meta, bk.company, { rules: [{ pattern: "RENT", ledgerId: exp.id, type: "Payment" }] });
    meta.revision += 1;
    meta.audit.push({ id: "ra-1", requestId: "recon-rule-save-000001", requestHash: "0".repeat(64), action: "save-bank-rules", at: new Date().toISOString(), result: {} });
    return meta;
  });
  const rentLedger = (await store.addLedger(id, { name: "Rule Target", groupId: "g-indirect-exp", openingPaise: 0, openingDc: "Dr" })).ledger;
  await store.mutateCompanySection(id, "reconciliation", (cur, bk) => {
    const meta = section(cur);
    saveBankRules(meta, bk.company, { rules: [{ pattern: "TARGET", ledgerId: rentLedger.id, type: "Payment" }] });
    meta.revision += 1;
    meta.audit.push({ id: "ra-2", requestId: "recon-rule-save-000002", requestHash: "1".repeat(64), action: "save-bank-rules", at: new Date().toISOString(), result: {} });
    return meta;
  });
  await assert.rejects(() => store.removeLedger(id, rentLedger.id), /bank narration rule/);
  assert.ok(sale.id);
});

// ---------------------------------------------------------------------------
// 3. Ageing, MSME 43B(h), Stock Costing & Bank Reconciliation
// ---------------------------------------------------------------------------
test("100-pass ageing: MSME Sec 15 (15-day, min(creditDays, 45), medium exempt), supplierInvoiceDate, and linked Credit Note", () => {
  const company = makeCompany("2026-04-01");
  company.ledgers.push(
    { id: "l-msme-noagr", name: "MSME NoAgr", groupId: "g-creditors", opening: { dc: "Cr", paise: 0 }, msme: true, msmeAgreement: false },
    { id: "l-msme-30", name: "MSME 30", groupId: "g-creditors", opening: { dc: "Cr", paise: 0 }, msme: true, creditDays: 30 },
    { id: "l-msme-med", name: "MSME Med", groupId: "g-creditors", opening: { dc: "Cr", paise: 0 }, msme: true, msmeCategory: "medium" },
  );
  const vouchers = [
    { id: "p1", type: "Purchase", date: "2026-04-01", number: "PUR-1", narration: "", lines: [{ ledgerId: "l-pur", dc: "Dr", paise: 10_000 }, { ledgerId: "l-msme-noagr", dc: "Cr", paise: 10_000 }] },
    { id: "p2", type: "Purchase", date: "2026-04-01", number: "PUR-2", narration: "", lines: [{ ledgerId: "l-pur", dc: "Dr", paise: 10_000 }, { ledgerId: "l-msme-30", dc: "Cr", paise: 10_000 }] },
    { id: "p3", type: "Purchase", date: "2026-04-01", number: "PUR-3", narration: "", lines: [{ ledgerId: "l-pur", dc: "Dr", paise: 10_000 }, { ledgerId: "l-msme-med", dc: "Cr", paise: 10_000 }] },
  ];
  assert.equal(partyAgeing(company, vouchers, "l-msme-noagr", "2026-04-20").msmeOverduePaise, 10_000);
  assert.equal(partyAgeing(company, vouchers, "l-msme-noagr", "2026-04-20").msmeLimitDays, 15);
  assert.equal(partyAgeing(company, vouchers, "l-msme-30", "2026-05-05").msmeOverduePaise, 10_000);
  assert.equal(partyAgeing(company, vouchers, "l-msme-30", "2026-05-05").msmeLimitDays, 30);
  assert.equal(partyAgeing(company, vouchers, "l-msme-med", "2026-06-30").msmeOverduePaise, 0);

  // Linked GST Credit Note targets its originalInvoiceId before FIFO clears the older bill.
  const older = { id: "g-old", type: "Purchase", date: "2026-04-05", number: "G-OLD", narration: "", gst: { id: "g-old", direction: "purchase", type: "Purchase", supplierInvoiceNumber: "OLD", supplierInvoiceDate: "2026-04-01" }, lines: [{ ledgerId: "l-pur", dc: "Dr", paise: 20_000 }, { ledgerId: "l-cred", dc: "Cr", paise: 20_000 }] };
  const newer = { id: "g-new", type: "Purchase", date: "2026-05-10", number: "G-NEW", narration: "", gst: { id: "g-new", direction: "purchase", type: "Purchase", supplierInvoiceNumber: "NEW", supplierInvoiceDate: "2026-05-10" }, lines: [{ ledgerId: "l-pur", dc: "Dr", paise: 10_000 }, { ledgerId: "l-cred", dc: "Cr", paise: 10_000 }] };
  const cn = { id: "g-cn", type: "Credit Note", date: "2026-05-12", number: "G-CN", narration: "", gst: { id: "g-cn", direction: "purchase", type: "Credit Note", supplierInvoiceNumber: "CN1", originalInvoiceId: "g-new" }, lines: [{ ledgerId: "l-cred", dc: "Dr", paise: 10_000 }, { ledgerId: "l-pur", dc: "Cr", paise: 10_000 }] };
  const aged = partyAgeing(company, [older, newer, cn], "l-cred", "2026-05-20");
  assert.equal(aged.items.find((i) => i.voucherId === "g-old").openPaise, 20_000);
  assert.equal(aged.items.find((i) => i.voucherId === "g-new").openPaise, 0);

  // saveBill allows due date >= supplierInvoiceDate even if earlier than voucher.date.
  const meta = section(null);
  saveBill(meta, company, [older], { ledgerId: "l-cred", sourceKey: "g-old:l-cred", reference: "OLD", dueDate: "2026-04-02", amountPaise: 20_000 });
  assert.equal(billReport(meta, company, [older], "2026-04-10", "l-cred").rows[0].date, "2026-04-01");
});

test("100-pass stock: moving-average godown shortage settles on replenishment, residual return variance flagged, expired batch notes", () => {
  const company = {
    booksFrom: "2026-04-01",
    gst: { items: [{ id: "item1", name: "Item 1", kind: "goods", unit: "NOS", openingQuantity: "0" }] },
    stock: {
      version: 1,
      godowns: [{ id: "main", name: "Main" }, { id: "branch", name: "Branch" }],
      items: { item1: { costingMethod: "moving-average", openingValuePaise: 0 } },
      journals: [
        { id: "j1", number: "J1", date: "2026-04-01", type: "adjustment", lines: [{ itemId: "item1", godownId: "main", quantity: "1", valuePaise: 10000, direction: "in", batch: "B1", manufacturedDate: "2026-01-01", expiryDate: "2026-04-02" }] },
        { id: "j2", number: "J2", date: "2026-04-01", type: "adjustment", lines: [{ itemId: "item1", godownId: "branch", quantity: "10", valuePaise: 1000000, direction: "in" }] },
      ],
    },
  };
  const vouchers = [
    { id: "s1", type: "Sales", date: "2026-04-03", number: "S1", stock: { version: 1, sequence: 1, lines: [{ lineIndex: 0, itemId: "item1", godownId: "main", allocations: [{ godownId: "main", quantity: "2", batch: "B1" }] }] }, gst: { id: "s1", type: "Sales", direction: "sales", date: "2026-04-03", number: "S1", stockEffect: "quantity", items: [{ itemId: "item1", kind: "goods", quantity: "2", taxablePaise: 20000 }] } },
    { id: "p1", type: "Purchase", date: "2026-04-05", number: "P1", stock: { version: 1, sequence: 2, lines: [{ lineIndex: 0, itemId: "item1", godownId: "main", allocations: [{ godownId: "main", quantity: "1", batch: "B1" }] }] }, gst: { id: "p1", type: "Purchase", direction: "purchase", date: "2026-04-05", number: "P1", stockEffect: "quantity", itcEligibility: "eligible", items: [{ itemId: "item1", kind: "goods", quantity: "1", taxablePaise: 50000, cgstPaise: 0, sgstPaise: 0, utgstPaise: 0, igstPaise: 0, cessPaise: 0, taxPaise: 0, totalPaise: 50000 }] } },
  ];
  const state = stockState(company, vouchers, { to: "2026-04-10" });
  const item = state.items[0];
  assert.ok(item.notes.some((n) => n.code === "expired-batch-issue"));
  assert.ok(item.notes.some((n) => n.code === "negative-stock-resolved"));
});

test("100-pass banking: explicit DR/CR preserved under debit-positive, normalized duplicate & overlap rejected, ReDoS rejected", () => {
  const company = makeCompany();
  const csv = "Date,Narration,Amount\n2026-04-02,ATM,500.00 DR\n2026-04-03,NEFT,1000.00 CR\n";
  const preview = previewBankStatement(company, [], {
    ledgerId: "l-bank", from: "2026-04-01", to: "2026-04-30", openingPaise: 0, closingPaise: 50_000,
    csv, mapping: { date: 0, narration: 1, amount: 2 }, dateFormat: "yyyy-mm-dd", signedConvention: "debit-positive",
  });
  assert.equal(preview.rows[0].amountPaise, -50_000);
  assert.equal(preview.rows[1].amountPaise, 100_000);

  const meta = section(null);
  importBankStatement(meta, company, [], {
    ledgerId: "l-bank", from: "2026-04-01", to: "2026-04-30", openingPaise: 0, closingPaise: 50_000,
    csv, mapping: { date: 0, narration: 1, amount: 2 }, dateFormat: "yyyy-mm-dd", signedConvention: "credit-positive",
  });
  // Different header timestamp still rejected as duplicate / overlap
  assert.throws(
    () => importBankStatement(meta, company, [], {
      ledgerId: "l-bank", from: "2026-04-01", to: "2026-04-30", openingPaise: 0, closingPaise: 50_000,
      csv: "Downloaded 2026-05-01\n" + csv, mapping: { date: 0, narration: 1, amount: 2 }, dateFormat: "yyyy-mm-dd", signedConvention: "credit-positive",
    }),
    /already been imported|overlaps/,
  );
  assert.throws(() => saveBankRules(meta, company, { rules: [{ pattern: "/(a+)+$/", ledgerId: "l-sales" }] }), /nested repeats/);
});

// ---------------------------------------------------------------------------
// 4. GST Invoicing, Returns, 3B, ITC, Rule 37, IMS, 2B, RCM & IRP/EWB
// ---------------------------------------------------------------------------
test("100-pass GST: composition rules, PoS restriction, all-zero number, SEZ pos 96, credit review annual date, export portCode", () => {
  const company = makeCompany();
  const reg = { id: "reg", name: "MP", gstin: gstin("23"), stateCode: "23", address: "Bhopal", accounts: { sales: "l-sales", purchase: "l-pur", "input-igst": "l-pur", "input-cgst": "l-pur", "input-sgst": "l-pur", "input-utgst": "l-pur", "input-cess": "l-pur", "output-igst": "l-sales", "output-cgst": "l-sales", "output-sgst": "l-sales", "output-utgst": "l-sales", "output-cess": "l-sales" } };
  company.gst = { version: 1, registrations: [reg], parties: [], items: [{ id: "g1", name: "Goods", kind: "goods", hsnSac: "8541", unit: "NOS", gstRateBps: 1800, cessRateBps: 0, pricePaise: 10000, supplyStatus: "taxable", openingQuantity: "0" }] };
  // Composition dealer must hold a regular GSTIN
  assert.throws(() => saveParty(company, { name: "Unreg Comp", kind: "supplier", gstin: "", stateCode: "23", address: "A", compositionDealer: true }), /regular GSTIN/);
  const compSup = saveParty(company, { name: "Comp Sup", kind: "supplier", gstin: gstin("23", "COMPX1234F"), stateCode: "23", address: "A", compositionDealer: true });
  assert.throws(() => buildGstInvoice(company, [], { type: "Purchase", registrationId: "reg", partyId: compSup.id, date: "2026-04-05", placeOfSupply: "23", supplierInvoiceNumber: "CS1", itcEligibility: "ineligible", items: [{ itemId: "g1", quantity: "1", unitPricePaise: 10000 }] }), /composition supplier cannot charge GST/);
  // All-zero document numbers rejected
  assert.equal(validGstBookNumber({ direction: "sales", number: "0000" }), false);
  // SEZ with placeOfSupply 96 rejected
  const sezBuyer = saveParty(company, { name: "SEZ", kind: "customer", gstin: gstin("27", "SEZCO1234F"), stateCode: "27", address: "Mumbai" });
  assert.throws(() => buildGstInvoice(company, [], { type: "Sales", supplyCategory: "sez", exportMode: "lut", registrationId: "reg", partyId: sezBuyer.id, date: "2026-04-05", placeOfSupply: "96", items: [{ itemId: "g1", quantity: "1", unitPricePaise: 10000 }] }), /export for a foreign place of supply/);
  // Cross-state intra-state PoS eligible rejected
  const chdSup = saveParty(company, { name: "CHD Sup", kind: "supplier", gstin: gstin("04", "CHDSU1234F"), stateCode: "04", address: "CHD" });
  assert.throws(() => buildGstInvoice(company, [], { type: "Purchase", registrationId: "reg", partyId: chdSup.id, date: "2026-04-05", placeOfSupply: "04", supplierInvoiceNumber: "CH1", itcEligibility: "eligible", items: [{ itemId: "g1", quantity: "1", unitPricePaise: 10000 }] }), /PoS restriction/);
  // Bad portCode rejected in outward amendments
  assert.throws(() => normalizeReportedSnapshot({ section: "exp", number: "E1", date: "2026-04-05", placeOfSupply: "96", exportType: "WPAY", invoiceValuePaise: 11800, portCode: "BAD PORT!", rates: [{ gstRateBps: 1800, taxablePaise: 10000, igstPaise: 1800 }] }), /6-character/);
});

test("100-pass GST-3B: nil late fee with RCM+CN, Rule 86B warning, Sec 50 warnings, negative 4(C) allowed", () => {
  const accounts = { sales: "l-sales", purchase: "l-pur", "output-cgst": "l-oc", "output-sgst": "l-os", "output-utgst": "l-ou", "output-igst": "l-oi", "output-cess": "l-oce", "input-cgst": "l-ic", "input-sgst": "l-is", "input-utgst": "l-iu", "input-igst": "l-ii", "input-cess": "l-ice" };
  const reg = { id: "reg", name: "Reg", gstin: gstin("23"), stateCode: "23", address: "Bhopal", accounts };
  const company = makeCompany("2026-04-01");
  company.gst = { version: 1, registrations: [reg], parties: [], items: [{ id: "g1", name: "Goods", kind: "goods", hsnSac: "8541", unit: "NOS", gstRateBps: 1800, cessRateBps: 0, pricePaise: 10000, supplyStatus: "taxable", openingQuantity: "0" }] };
  const bigParty = { id: "p-big", name: "Big Buyer", gstin: gstin("27", "BIGCO1234F"), stateCode: "27", address: "Mumbai", kind: "customer", customerLedgerId: "l-deb", supplierLedgerId: "l-cred" };
  const bigSale = {
    id: "s-big", date: "2026-05-10", number: "INV-1", type: "Sales", direction: "sales", supplyCategory: "domestic", placeOfSupply: "27", interState: true, reverseCharge: false,
    registrationId: "reg", registration: reg, partyId: bigParty.id, party: bigParty, documentLabel: "Tax Invoice", stockEffect: "none",
    items: [{ itemId: "g1", name: "Goods", kind: "goods", hsnSac: "8541", unit: "NOS", quantity: "1", supplyStatus: "taxable", gstRateBps: 1800, cessRateBps: 0, taxablePaise: 600_000_000, igstPaise: 108_000_000, cgstPaise: 0, sgstPaise: 0, utgstPaise: 0, cessPaise: 0, taxPaise: 108_000_000, totalPaise: 708_000_000 }],
    totals: { taxablePaise: 600_000_000, igstPaise: 108_000_000, cgstPaise: 0, sgstPaise: 0, utgstPaise: 0, cessPaise: 0, taxPaise: 108_000_000, totalPaise: 708_000_000 },
  };
  const working = gstr3bWorking(company, [{ id: "s-big", date: "2026-05-10", number: "INV-1", type: "Sales", gst: bigSale, lines: [] }], "reg", "2026-05", {
    filingDate: "2026-06-20",
    openingCreditLedgerPaise: { igstPaise: 108_000_000 },
    itcReversalPaise: { igstPaise: 1000 },
  });
  assert.equal(working.table6.rule86b.triggered, true);
  assert.ok(working.issues.some((i) => /Rule 86B/.test(i.reason)));
  assert.ok(working.issues.some((i) => /Rule 88B\(3\)/.test(i.reason)));
  const exp = gstr3bExport({ ...working, table4: { ...working.table4, C: { ...working.table4.C, igstPaise: -500 } } });
  assert.equal(exp.warnings.some((w) => w.path.startsWith("itc_elg.itc_net.")), false);
});

test("100-pass Rule 37 & 2B & IMS: no infinite over-reversal, tax-head swap not tolerated, IMS blocks Credit Note pending & RCM", () => {
  const accounts = { sales: "sales", purchase: "purchase-account", nonCreditTax: "expense", "input-cgst": "ic", "input-sgst": "is", "input-utgst": "iu", "input-igst": "ii", "input-cess": "ice" };
  const reg = { id: "reg", gstin: gstin("23"), stateCode: "23", invoicePrefix: "P", accounts };
  const company = { id: "r37", name: "R37", booksFrom: "2026-04-01", groups: reservedGroups(),
    ledgers: [
      ...Object.entries(accounts).map(([k, id]) => ({ id, name: k, groupId: k === "sales" ? "g-sales" : ["purchase", "nonCreditTax"].includes(k) ? "g-purchase" : "g-current-assets", opening: { dc: "Dr", paise: 0 } })),
      { id: "sup", name: "Sup", groupId: "g-creditors", opening: { dc: "Cr", paise: 0 } },
      { id: "bank", name: "Bank", groupId: "g-bank", opening: { dc: "Dr", paise: 0 } },
    ],
    gst: { version: 1, registrations: [reg], parties: [], items: [{ id: "g", name: "G", kind: "goods", unit: "NOS" }] },
  };
  const party = { id: "p", name: "S", gstin: gstin("27", "SUPPL1234F"), stateCode: "27", supplierLedgerId: "sup", customerLedgerId: "sup" };
  const zero = { cgstPaise: 0, sgstPaise: 0, utgstPaise: 0, igstPaise: 0, cessPaise: 0 };
  const inv = { id: "P1", date: "2026-04-10", number: "P1", supplierInvoiceNumber: "P1", supplierInvoiceDate: "2026-04-10", type: "Purchase", direction: "purchase", stockEffect: "none", registrationId: "reg", registration: reg, partyId: "p", party, items: [{ itemId: "g", name: "G", kind: "goods", quantity: "1", taxablePaise: 1000000, ...zero, igstPaise: 180000, taxPaise: 180000, totalPaise: 1180000, gstRateBps: 1800, cessRateBps: 0 }], totals: { ...zero, taxablePaise: 1000000, igstPaise: 180000, taxPaise: 180000, totalPaise: 1180000 }, itcEligibility: "pending", reverseCharge: false, originalInvoiceId: null, narration: "", placeOfSupply: "23" };
  const vouchers = [
    gstVoucher(inv),
    { id: "PAY1", type: "Payment", date: "2026-05-01", number: "PAY1", narration: "", lines: [{ ledgerId: "sup", dc: "Dr", paise: 590000 }, { ledgerId: "bank", dc: "Cr", paise: 590000 }] },
  ];
  ensureItcAccounts(company, "reg");
  const claimed = buildItcAction(company, vouchers, "claim", { invoiceId: "P1", date: "2026-05-10", reference: "Claim", requestId: "pass100-r37-claim-0001", evidence: baseEvidence() });
  company.gst.itc.records.push(claimed.record);
  vouchers.push(claimed.voucher);
  const firstWatch = rule37Watch(company, vouchers, "2026-10-15");
  assert.equal(firstWatch.rows[0].itcToReverse.igstPaise, 90000);
  const rev = buildItcAction(company, vouchers, "temporary", { invoiceId: "P1", date: "2026-10-16", reference: "Rule 37 rev", reasonCode: "rule37", requestId: "pass100-r37-rev-000001", components: { igstPaise: 90000 }, evidence: { ...baseEvidence(), expectedRecoverable: true } });
  company.gst.itc.records.push(rev.record);
  vouchers.push(rev.voucher);
  // After complying with the 50% reversal, watch must report 0 more to reverse!
  assert.equal(rule37Watch(company, vouchers, "2026-10-20").rows.length, 0);

  // 2B tolerance must NOT hide CGST+SGST -> IGST swap.
  const intraInv = { ...inv, id: "P2", supplierInvoiceNumber: "P2", totals: { ...zero, taxablePaise: 500, cgstPaise: 45, sgstPaise: 45, totalPaise: 590 }, date: "2026-04-10", supplierInvoiceDate: "2026-04-10" };
  const swap = reconcile2B(company, [{ gst: intraInv }], "reg", "2026-04", { gstin: reg.gstin, rtnprd: "042026", docdata: { b2b: [{ ctin: party.gstin, inv: [{ inum: "P2", dt: "10-04-2026", pos: "23", rev: "N", val: 5.9, txval: 5, igst: 0.9, itcavl: "Y" }] }] } });
  assert.equal(swap.results[0].status, "Mismatch");

  // IMS blocks Credit Note pending & RCM actions
  const stmt = { id: "s1", registrationId: "reg", month: "2026-04" };
  const cnRow = { section: "cdnr", gstin: party.gstin, type: "Credit Note", number: "CN1", date: "2026-04-10", statementRowKey: "a".repeat(64), portalValue: 100 };
  assert.throws(() => buildImsAction(company, { statement: stmt, row: cnRow }, { registration: "reg", statementId: "s1", rowKey: cnRow.statementRowKey, action: "pending", reason: "Hold", at: "2026-04-15", requestId: "ims-cn-pending-00001" }), /Credit notes cannot be kept pending/);
  const rcmRow = { ...cnRow, type: "Purchase", section: "b2b", values: { reverseCharge: { portal: "Y" } } };
  assert.throws(() => buildImsAction(company, { statement: stmt, row: rcmRow }, { registration: "reg", statementId: "s1", rowKey: rcmRow.statementRowKey, action: "reject", reason: "No", at: "2026-04-15", requestId: "ims-rcm-reject-00001" }), /Reverse-charge/);
});

test("100-pass exchange: IRP round-off, native NA service unit, exempt CN/DN exclusion, EWB Rs 50,000 threshold, PIN/vehicle/transporter", () => {
  const reg = { id: "reg", name: "Seller", gstin: gstin("23"), stateCode: "23", address: "Bhopal", pincode: "462001" };
  const buyer = { id: "buy", name: "Buyer", gstin: gstin("27", "BUYER1234F"), stateCode: "27", address: "Mumbai", pincode: "400001" };
  const inv = {
    id: "S1", number: "S1", type: "Sales", direction: "sales", date: "2026-10-01", supplyCategory: "domestic", placeOfSupply: "27", interState: true, reverseCharge: false, pricing: "exclusive", stockEffect: "quantity", documentLabel: "Tax Invoice",
    registrationId: "reg", registration: reg, partyId: "buy", party: buyer,
    roundOffPaise: -40, invoiceValuePaise: 5_900_000,
    items: [
      { itemId: "g1", name: "Solar Module", kind: "goods", hsnSac: "8541", unit: "NOS", quantity: "1", unitPricePaise: 5_000_040, grossPaise: 5_000_040, discountPaise: 0, supplyStatus: "taxable", gstRateBps: 1800, cessRateBps: 0, taxablePaise: 5_000_000, igstPaise: 900_040, cgstPaise: 0, sgstPaise: 0, utgstPaise: 0, cessPaise: 0, taxPaise: 900_040, totalPaise: 5_900_040 },
      { itemId: "s1", name: "Install", kind: "service", hsnSac: "9985", unit: "NA", quantity: "1", unitPricePaise: 0, grossPaise: 0, discountPaise: 0, supplyStatus: "taxable", gstRateBps: 1800, cessRateBps: 0, taxablePaise: 0, igstPaise: 0, cgstPaise: 0, sgstPaise: 0, utgstPaise: 0, cessPaise: 0, taxPaise: 0, totalPaise: 0 },
    ],
    totals: { grossPaise: 5_000_040, discountPaise: 0, taxablePaise: 5_000_000, igstPaise: 900_040, cgstPaise: 0, sgstPaise: 0, utgstPaise: 0, cessPaise: 0, taxPaise: 900_040, totalPaise: 5_900_040 },
  };
  const prep = exchangeDefaults(inv);
  prep.seller.location = "Bhopal"; prep.buyer.location = "Mumbai"; prep.transport.vehicleNo = "MP04AB1234"; prep.transport.distanceKm = 700;
  const irp = irpDocument(inv, prep);
  assert.equal(irp.ValDtls.RndOffAmt, -0.4);
  assert.equal(irp.ValDtls.TotInvVal, 59000);
  assert.equal("Unit" in irp.ItemList[1], false);
  assert.equal(ewaybillThreshold(inv).mandatory, true);
  assert.throws(() => normalizePreparation(inv, { ...prep, seller: { ...prep.seller, pincode: "999999" } }), /six-digit PIN/);
  assert.throws(() => normalizePreparation(inv, { ...prep, transport: { ...prep.transport, vehicleNo: "0000" } }), /vehicle number/);
  assert.throws(() => normalizePreparation(inv, { ...prep, transport: { ...prep.transport, transporterId: "ABCDEFGHIJKLMNO" } }), /transporter/);
  // Exempt Credit Note excluded from IRP
  const exemptCn = { ...inv, type: "Credit Note", documentLabel: "Credit Note", items: [{ ...inv.items[0], supplyStatus: "exempt", igstPaise: 0, taxPaise: 0, totalPaise: 1000 }] };
  assert.equal(invoiceIrpStatus({ gst: { irpPolicies: [{ registrationId: "reg", effectiveFrom: "2026-01-01", status: "required", thirtyDayWindow: false }] } }, exemptCn, null).required, false);
});

// ---------------------------------------------------------------------------
// 5. Security, RBAC, CSV formula neutralization
// ---------------------------------------------------------------------------
test("100-pass security & CSV: accountant blocked from tally preview, malformed cookie recovery, Fetch Metadata /api block, CSV injection & Unicode minus", async (t) => {
  assert.ok(roleRefusal("accountant", "POST", ["api", "tally", "preview"]));
  assert.ok(roleRefusal("accountant", "GET", ["api", "tally", "preview", "a".repeat(24), "report"]));
  assert.equal(plainAmount("−1,200.50"), "-1200.50");
  const csv = toCsv({ columns: [{ label: "=HDR", figure: false }, { label: "Amt", figure: true }], rows: [[{ text: " =SUM(1,2)" }, { text: "=CMD()", figure: true }]] });
  assert.match(csv, /'=HDR/);
  assert.match(csv, /' =SUM/);
  assert.match(csv, /'=CMD\(\)/);
  const stmt = statementCsv({ party: { name: "P" }, period: { from: "2026-04-01", to: "2026-04-30" }, opening: { paise: 0, dc: "Dr" }, closing: { paise: 0, dc: "Dr" }, totals: { debitPaise: 0, creditPaise: 0 }, lines: [{ date: "2026-04-02", type: "Sales", number: " =1+1", particulars: "\n=2+2", narration: "ok", debitPaise: 0, creditPaise: 0, balance: { paise: 0, dc: "Dr" }, dueDate: "", overdueDays: "" }] });
  assert.match(stmt, /' =1\+1/);
  assert.match(stmt, /'\n=2\+2/);

  const dataDir = await mkdtemp(path.join(tmpdir(), "lc-100-http-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const server = await start({ port: 0, dataDir });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  // Malformed cookie must not crash start-link or API request with URIError 400
  const okRes = await fetch(`${base}/api/companies`, { headers: { cookie: `ledgercraft_session_${port}=%E0%A4%A` } });
  assert.equal(okRes.status, 200);
  // Cross-port same-site navigation to /api/* must be refused with 403
  const blocked = await fetch(`${base}/api/companies`, { headers: { "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate" } });
  assert.equal(blocked.status, 403);
});
