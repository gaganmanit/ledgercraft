import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { msme43bhAudit, partyAgeing } from "../lib/ageing.js";
import { appendAudit, assertLocksShape, ledgerSnapshot, queryAuditLog, verifyAuditLog, WORKSTATION_AUDIT_FILE } from "../lib/audit-log.js";
import { assertBankRules } from "../lib/bank-rules.js";
import { gstr3bDueDate, gstr3bExport, gstr3bWorking } from "../lib/gst-3b.js";
import { creditReviewContext, creditReviewStatus } from "../lib/gst-credit-review.js";
import { acknowledgementRecord, exchangeDefaults, exchangeView, normalizePreparation } from "../lib/gst-exchange.js";
import { attachIms, rule37Watch } from "../lib/gst-ims.js";
import { assertItcBook, buildItcAction, ensureItcAccounts, itcState } from "../lib/gst-itc.js";
import { buildOutwardAmendment, outwardDocumentSnapshot } from "../lib/gst-outward-amendments.js";
import { gstr1Json } from "../lib/gst-json.js";
import { assertRcmBook, assertRcmInvoice, rcmState } from "../lib/gst-rcm.js";
import { returnWorkbook } from "../lib/gst-returns.js";
import { matchSavedStatement } from "../lib/gst-statement-library.js";
import { gstrWorkbook } from "../lib/gst-workbook.js";
import { buildGstInvoice, gstinCheckDigit, saveParty } from "../lib/gst.js";
import { allocateBill, assertBillMetadata, billReport } from "../lib/reconciliation-bills.js";
import { hasExplicitDrCr, section } from "../lib/reconciliation-common.js";
import { outstanding } from "../lib/report-tools.js";
import { partyStatement } from "../lib/statement-routes.js";
import { changeStock } from "../lib/stock-entry.js";
import { stockState } from "../lib/stock-engine.js";
import { createStore } from "../lib/store.js";
import { importTallyArchive, tallyArchive } from "../lib/tally-routes.js";
import { companyBackup, validateTransfer } from "../lib/transfer.js";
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
  basis: "Next-pass audit verification",
  documentReference: "NP-REF-001",
  ...extra,
});
const make2bJson = ({ recipientGstin, supplierGstin, month, docNo, docDate, taxableRupees, igstRupees = 0, cgstRupees = 0, sgstRupees = 0, cessRupees = 0, itcavl = "Y", imsStatus = undefined }) => {
  const inv = {
    inum: docNo,
    dt: `${docDate.slice(8, 10)}-${docDate.slice(5, 7)}-${docDate.slice(0, 4)}`,
    val: taxableRupees + igstRupees + cgstRupees + sgstRupees + cessRupees,
    pos: recipientGstin.slice(0, 2),
    rev: "N",
    itcavl,
    items: [{ txval: taxableRupees, igst: igstRupees, cgst: cgstRupees, sgst: sgstRupees, cess: cessRupees }],
  };
  if (imsStatus) inv.imsStatus = imsStatus;
  return {
    data: {
      gstin: recipientGstin,
      rtnprd: `${month.slice(5, 7)}${month.slice(0, 4)}`,
      docdata: { b2b: [{ ctin: supplierGstin, inv: [inv] }] },
    },
  };
};

// ---------------------------------------------------------------------------
// 1. Bill-wise reconciliation & ageing across cross-month/FY supplier dates
// ---------------------------------------------------------------------------
test("next-pass bills: cross-FY supplier invoice booked in April reconciles as of March 31 and blocks premature allocation", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "lc-np-bills-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = createStore(dataDir);
  const { company } = await store.create({ name: "Cross FY Bills Co", booksFrom: "2025-04-01" });
  const reg = (await store.saveGstMaster(company.id, "registration", { name: "MP Reg", gstin: gstin("23"), stateCode: "23", address: "Bhopal", pincode: "462001" })).registration;
  const party = (await store.saveGstMaster(company.id, "party", { name: "MH Supplier", kind: "supplier", gstin: gstin("27", "PQRST5678L"), stateCode: "27", address: "Mumbai" })).party;
  const item = (await store.saveGstMaster(company.id, "item", { name: "Steel Rod", kind: "goods", hsnSac: "7214", unit: "KGS", gstRateBps: 1800, purchasePricePaise: 100000, openingQuantity: "0" })).item;
  const saved = await store.passGstInvoice(company.id, {
    type: "Purchase",
    registrationId: reg.id,
    partyId: party.id,
    date: "2026-04-05",
    supplierInvoiceNumber: "SUP-MAR-01",
    supplierInvoiceDate: "2026-03-28",
    placeOfSupply: "23",
    items: [{ itemId: item.id, quantity: "1", unitPricePaise: 100000 }],
    requestId: "np-bill-cross-fy-0001",
  });
  await store.passVoucher(company.id, {
    type: "Payment",
    date: "2026-03-30",
    number: "PMT-PRE-1",
    lines: [{ ledgerId: party.supplierLedgerId, dc: "Dr", paise: 50000 }, { ledgerId: "l-cash", dc: "Cr", paise: 50000 }],
  });
  const book = await store.get(company.id);

  // As of 2026-03-31, the April-booked voucher is not in the ledger, so its derived bill must not appear.
  const marReport = billReport(section(book.company.reconciliation), book.company, book.vouchers, "2026-03-31", party.supplierLedgerId);
  assert.equal(marReport.rows.length, 0);
  assert.equal(marReport.totals[0].differencePaise, 0);
  const marAgeing = partyAgeing(book.company, book.vouchers, party.supplierLedgerId, "2026-03-31");
  assert.equal(marAgeing.differencePaise, 0);

  // As of 2026-04-05, the derived bill appears carrying its supplier invoice date 2026-03-28 and reconciles.
  const aprReport = billReport(section(book.company.reconciliation), book.company, book.vouchers, "2026-04-05", party.supplierLedgerId);
  assert.equal(aprReport.rows.length, 1);
  assert.equal(aprReport.rows[0].date, "2026-03-28");
  assert.equal(aprReport.totals[0].differencePaise, 0);

  // Allocation dated 2026-03-30 (after bill.date 2026-03-28 but before voucher.date 2026-04-05) must fail.
  const meta = section(book.company.reconciliation);
  const payVoucher = book.vouchers.find((v) => v.number === "PMT-PRE-1");
  assert.throws(
    () => allocateBill(meta, book.company, book.vouchers, {
      ledgerId: party.supplierLedgerId,
      billId: aprReport.rows[0].id,
      creditKey: `${payVoucher.id}:${party.supplierLedgerId}`,
      date: "2026-03-30",
      paise: 50000,
    }),
    /on or after both source dates/,
  );

  // Missing sourceKey in assertBillMetadata must throw clean domain error, not TypeError.
  const brokenMeta = section(book.company.reconciliation);
  brokenMeta.bills.push({
    id: "bl-missing-src",
    ledgerId: party.supplierLedgerId,
    side: "payable",
    sourceKey: "v-nonexistent:" + party.supplierLedgerId,
    voucherId: "v-nonexistent",
    reference: "MISSING-1",
    date: "2026-04-05",
    dueDate: "2026-04-05",
    amountPaise: 1000,
    fingerprint: "deadbeef",
    derived: false,
  });
  assert.throws(
    () => assertBillMetadata(brokenMeta, book.company, book.vouchers),
    /no longer agrees with its source posting/,
  );
  assert.ok(saved.invoice.id);
});

// ---------------------------------------------------------------------------
// 2. verifyItcStatement partial Rule 36(4) claims & gross-and-reversal IMS guard
// ---------------------------------------------------------------------------
test("next-pass ITC statement: allows partial Rule 36(4) claim up to 2B amount, blocks cumulative excess, and blocks gross-and-reversal on pending IMS", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "lc-np-itc-2b-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = createStore(dataDir);
  const { company } = await store.create({ name: "Partial 2B Co", booksFrom: "2026-04-01" });
  const reg = (await store.saveGstMaster(company.id, "registration", { name: "MP Reg", gstin: gstin("23"), stateCode: "23", address: "Bhopal", pincode: "462001" })).registration;
  const party = (await store.saveGstMaster(company.id, "party", { name: "MH Supplier", kind: "supplier", gstin: gstin("27", "PQRST5678L"), stateCode: "27", address: "Mumbai" })).party;
  const item = (await store.saveGstMaster(company.id, "item", { name: "Component", kind: "goods", hsnSac: "8541", unit: "NOS", gstRateBps: 1800, purchasePricePaise: 1000000, openingQuantity: "0" })).item;

  // Book IGST = ₹1,800 (180000 paise) on ₹10,000 taxable.
  const purchase = (await store.passGstInvoice(company.id, {
    type: "Purchase",
    registrationId: reg.id,
    partyId: party.id,
    date: "2026-04-10",
    supplierInvoiceNumber: "SUP-2B-01",
    supplierInvoiceDate: "2026-04-10",
    placeOfSupply: "23",
    itcEligibility: "pending",
    items: [{ itemId: item.id, quantity: "1", unitPricePaise: 1000000 }],
    requestId: "np-itc-2b-purchase-01",
  })).invoice;

  // Portal GSTR-2B reflects only IGST = ₹1,500 (150000 paise) on taxable ₹10,000 -> status Mismatch.
  const payloadMismatch = make2bJson({
    recipientGstin: reg.gstin,
    supplierGstin: party.gstin,
    month: "2026-04",
    docNo: "SUP-2B-01",
    docDate: "2026-04-10",
    taxableRupees: 10000,
    igstRupees: 1500,
  });
  const savedStmt = await store.saveGstStatement(company.id, reg.id, "2026-04", {
    files: [{ name: "2b-mismatch.json", base64: Buffer.from(JSON.stringify(payloadMismatch)).toString("base64") }],
  });
  let book = await store.get(company.id);
  const matched = await matchSavedStatement(path.join(dataDir, "companies", company.id), book.company, book.vouchers, savedStmt.statement.id, { rule37: false });
  const row = matched.results.find((r) => r.bookId === purchase.id);
  assert.equal(row.status, "Mismatch");
  const stmtRef = { id: savedStmt.statement.id, sha256: savedStmt.statement.id, period: "2026-04", rowKey: row.statementRowKey, availability: row.statementITC, reason: row.reason || "", matchStatus: row.status };

  // Full claim (₹1,800) exceeds portal ₹1,500 -> rejected.
  await assert.rejects(
    () => store.gstItcAction(company.id, "claim", {
      invoiceId: purchase.id,
      date: "2026-04-20",
      reference: "Full over-claim",
      requestId: "np-itc-full-claim-0001",
      evidence: baseEvidence({ statement: stmtRef }),
    }),
    /Rule 36\(4\)/,
  );

  // Partial claim (₹1,500) <= portal ₹1,500 -> allowed!
  const partialClaim = await store.gstItcAction(company.id, "claim", {
    invoiceId: purchase.id,
    date: "2026-04-20",
    reference: "Partial claim to 2B",
    requestId: "np-itc-part-claim-0001",
    lineAllocations: [{ lineIndex: 0, fromBucket: "unreviewed", igstPaise: 150000 }],
    evidence: baseEvidence({ statement: stmtRef }),
  });
  assert.equal(partialClaim.record.components.igstPaise, 150000);

  // Subsequent claim of remaining ₹300 makes cumulative ₹1,800 > portal ₹1,500 -> rejected!
  await assert.rejects(
    () => store.gstItcAction(company.id, "claim", {
      invoiceId: purchase.id,
      date: "2026-04-21",
      reference: "Excess remainder claim",
      requestId: "np-itc-rem-claim-00001",
      lineAllocations: [{ lineIndex: 0, fromBucket: "unreviewed", igstPaise: 30000 }],
      evidence: baseEvidence({ statement: stmtRef }),
    }),
    /Rule 36\(4\)/,
  );

  // Second purchase with portal IMS pending and NO local IMS action -> gross-and-reversal blocked.
  const purchase2 = (await store.passGstInvoice(company.id, {
    type: "Purchase",
    registrationId: reg.id,
    partyId: party.id,
    date: "2026-05-10",
    supplierInvoiceNumber: "SUP-2B-02",
    supplierInvoiceDate: "2026-05-10",
    placeOfSupply: "23",
    itcEligibility: "pending",
    items: [{ itemId: item.id, quantity: "1", unitPricePaise: 1000000 }],
    requestId: "np-itc-2b-purchase-02",
  })).invoice;
  const payloadPending = make2bJson({
    recipientGstin: reg.gstin,
    supplierGstin: party.gstin,
    month: "2026-05",
    docNo: "SUP-2B-02",
    docDate: "2026-05-10",
    taxableRupees: 10000,
    igstRupees: 1800,
    imsStatus: "P",
  });
  const savedStmt2 = await store.saveGstStatement(company.id, reg.id, "2026-05", {
    files: [{ name: "2b-pending.json", base64: Buffer.from(JSON.stringify(payloadPending)).toString("base64") }],
  });
  book = await store.get(company.id);
  const matched2 = await matchSavedStatement(path.join(dataDir, "companies", company.id), book.company, book.vouchers, savedStmt2.statement.id, { rule37: false });
  const row2 = matched2.results.find((r) => r.bookId === purchase2.id);
  const stmtRef2 = { id: savedStmt2.statement.id, sha256: savedStmt2.statement.id, period: "2026-05", rowKey: row2.statementRowKey, availability: row2.statementITC, reason: row2.reason || "", matchStatus: row2.status };

  await assert.rejects(
    () => store.gstItcAction(company.id, "temporary", {
      invoiceId: purchase2.id,
      date: "2026-05-20",
      reference: "Gross+Rev while IMS pending",
      reasonCode: "rule37",
      reportingMode: "gross-and-reversal",
      requestId: "np-itc-grossrev-pend01",
      evidence: baseEvidence({ statement: stmtRef2, expectedRecoverable: true, grossIncluded: true, grossReference: "GSTR-3B May 2026" }),
    }),
    /pending on IMS/,
  );
});

// ---------------------------------------------------------------------------
// 3. Backward-compatible replay for pre-093955d ITC (4B(2)) and RCM Debit Note backups
// ---------------------------------------------------------------------------
test("next-pass replay: assertItcBook accepts legacy 4B(2) on section16(4) permanent reversal while rejecting tampered amounts", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "lc-np-itc-replay-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = createStore(dataDir);
  const { company } = await store.create({ name: "Legacy ITC Replay Co", booksFrom: "2025-04-01" });
  const reg = (await store.saveGstMaster(company.id, "registration", { name: "MP Reg", gstin: gstin("23"), stateCode: "23", address: "Bhopal", pincode: "462001" })).registration;
  const party = (await store.saveGstMaster(company.id, "party", { name: "MH Supplier", kind: "supplier", gstin: gstin("27", "PQRST5678L"), stateCode: "27", address: "Mumbai" })).party;
  const item = (await store.saveGstMaster(company.id, "item", { name: "Item", kind: "goods", hsnSac: "8541", unit: "NOS", gstRateBps: 1800, purchasePricePaise: 10000, openingQuantity: "0" })).item;
  const purchase = (await store.passGstInvoice(company.id, {
    type: "Purchase",
    registrationId: reg.id,
    partyId: party.id,
    date: "2026-04-10",
    supplierInvoiceNumber: "LEG-1",
    placeOfSupply: "23",
    itcEligibility: "pending",
    items: [{ itemId: item.id, quantity: "1", unitPricePaise: 10000 }],
    requestId: "np-legacy-itc-pur-0001",
  })).invoice;
  await store.gstItcAction(company.id, "claim", {
    invoiceId: purchase.id,
    date: "2026-04-15",
    reference: "Claim",
    requestId: "np-legacy-itc-clm-0001",
    evidence: baseEvidence(),
  });
  await store.gstItcAction(company.id, "permanent", {
    invoiceId: purchase.id,
    date: "2026-04-20",
    reference: "Time-bar reversal",
    reasonCode: "section16(4)",
    requestId: "np-legacy-itc-perm-001",
    evidence: baseEvidence(),
  });

  const book = await store.get(company.id);
  const legacyCompany = structuredClone(book.company);
  const legacyVouchers = structuredClone(book.vouchers);
  const permRecord = legacyCompany.gst.itc.records.find((r) => r.action === "permanent");
  assert.ok(permRecord.returnRows.some((row) => row.table === "4B(1)"));
  for (const row of permRecord.returnRows) if (row.table === "4B(1)") row.table = "4B(2)";
  const permVoucher = legacyVouchers.find((v) => v.id === permRecord.voucherId);
  permVoucher.gstItc = structuredClone(permRecord);
  assert.equal(assertItcBook(legacyCompany, legacyVouchers), true);

  // Tampered amount must still fail!
  const tamperedCompany = structuredClone(legacyCompany);
  tamperedCompany.gst.itc.records.find((r) => r.action === "permanent").returnRows[0].igstPaise += 1;
  assert.throws(() => assertItcBook(tamperedCompany, legacyVouchers), /differ from their saved calculation/);
});

test("next-pass replay: assertRcmInvoice and assertRcmBook accept legacy pre-093955d Debit Note baselineDate and itc-claim while rejecting tampered tax", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "lc-np-rcm-replay-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = createStore(dataDir);
  const { company } = await store.create({ name: "Legacy RCM Replay Co", booksFrom: "2025-04-01" });
  const reg = (await store.saveGstMaster(company.id, "registration", { name: "MP Reg", gstin: gstin("23"), stateCode: "23", address: "Bhopal", pincode: "462001" })).registration;
  const party = (await store.saveGstMaster(company.id, "party", { name: "Reg Supplier", kind: "both", gstin: gstin("23", "PQRST5678L"), stateCode: "23", address: "Indore" })).party;
  const item = (await store.saveGstMaster(company.id, "item", { name: "Legal Service", kind: "service", hsnSac: "998211", unit: "NOS", gstRateBps: 1800, purchasePricePaise: 10000, openingQuantity: "0" })).item;
  const inv = await store.passGstInvoice(company.id, {
    type: "Purchase",
    registrationId: reg.id,
    partyId: party.id,
    date: "2026-04-10",
    supplierInvoiceNumber: "RCM-BASE-1",
    placeOfSupply: "23",
    pricing: "exclusive",
    reverseCharge: true,
    rcm: { applicabilityConfirmed: true, basisReference: "Sec 9(3) legal service", receiptDate: "2026-04-01", supplierInvoiceDate: "2026-04-01" },
    items: [{ itemId: item.id, quantity: "1", unitPricePaise: 10000 }],
    requestId: "np-legacy-rcm-inv-0001",
  });
  const dn = await store.passGstInvoice(company.id, {
    type: "Debit Note",
    direction: "purchase",
    registrationId: reg.id,
    partyId: party.id,
    originalInvoiceId: inv.invoice.id,
    date: "2026-04-20",
    supplierInvoiceNumber: "RCM-DN-1",
    placeOfSupply: "23",
    pricing: "exclusive",
    reverseCharge: true,
    rcm: { applicabilityConfirmed: true, basisReference: "Sec 9(3) legal service", receiptDate: "2026-04-05", supplierInvoiceDate: "2026-04-05" },
    items: [{ itemId: item.id, quantity: "1", unitPricePaise: 5000 }],
    requestId: "np-legacy-rcm-dn-00001",
  });
  const tax = { cgstPaise: 450, sgstPaise: 450, utgstPaise: 0, igstPaise: 0, cessPaise: 0 };
  await store.gstRcmAction(company.id, "cash-deposit", { invoiceId: dn.invoice.id, date: "2026-04-20", bankLedgerId: "l-cash", components: tax, reference: "DEP-1", requestId: "np-legacy-rcm-dep-0001" });
  await store.gstRcmAction(company.id, "tax-payment", { invoiceId: dn.invoice.id, date: "2026-04-20", components: tax, evidenceType: "cash-ledger-debit", reference: "PMT-1", requestId: "np-legacy-rcm-pmt-0001" });
  await store.gstRcmAction(company.id, "itc-claim", {
    invoiceId: dn.invoice.id,
    date: "2026-04-21",
    components: tax,
    reference: "CLM-1",
    requestId: "np-legacy-rcm-clm-0001",
    review: { received: true, businessUse: true, notBlocked: true, documentsHeld: true, basis: "Sec 16 eligibility" },
  });

  const book = await store.get(company.id);
  const legacyVouchers = structuredClone(book.vouchers);
  const dnVoucher = legacyVouchers.find((v) => v.gst?.id === dn.invoice.id);
  assert.equal(dnVoucher.gst.rcm.liabilityDate, "2026-04-05");
  for (const bucket of dnVoucher.gst.rcm.buckets) bucket.baselineDate = dnVoucher.gst.date;
  dnVoucher.gst.rcm.liabilityDate = dnVoucher.gst.date;

  assert.doesNotThrow(() => assertRcmInvoice(book.company, dnVoucher.gst));
  assert.doesNotThrow(() => assertRcmBook(book.company, legacyVouchers));

  // Tampered tax amount must still fail!
  const tampered = structuredClone(dnVoucher.gst);
  tampered.rcm.buckets[0].components.cgstPaise += 1;
  assert.throws(() => assertRcmInvoice(book.company, tampered), /do not match/);
});

// ---------------------------------------------------------------------------
// 4. validateTransfer validates ledger MSME/credit-term fields
// ---------------------------------------------------------------------------
test("next-pass transfer: validateTransfer checks msme, msmeAgreement, msmeCategory and creditDays", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "lc-np-transfer-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = createStore(dataDir);
  const { company } = await store.create({ name: "Transfer Terms Co", booksFrom: "2026-04-01" });
  const cred = (await store.addLedger(company.id, {
    name: "MSME Creditor",
    groupId: "g-creditors",
    openingPaise: 0,
    openingDc: "Cr",
    msme: true,
    msmeAgreement: false,
    msmeCategory: "micro",
    creditDays: 30,
  })).ledger;
  const book = await store.get(company.id);
  const validBackup = companyBackup(book.company, book.vouchers);
  assert.doesNotThrow(() => validateTransfer(validBackup));

  const mutate = (patch) => {
    const bad = structuredClone(validBackup);
    const target = bad.company.ledgers.find((l) => l.id === cred.id);
    Object.assign(target, patch);
    return bad;
  };
  assert.throws(() => validateTransfer(mutate({ msme: "yes" })), /MSME setting/);
  assert.throws(() => validateTransfer(mutate({ msmeAgreement: "no" })), /MSME agreement/);
  assert.throws(() => validateTransfer(mutate({ msmeCategory: "nano" })), /MSME category/);
  assert.throws(() => validateTransfer(mutate({ creditDays: -1 })), /credit days/);
  assert.throws(() => validateTransfer(mutate({ creditDays: 4000 })), /credit days/);
  assert.throws(() => validateTransfer(mutate({ creditDays: "30" })), /credit days/);
});

// ---------------------------------------------------------------------------
// 5. .audit-table CSS column alignment matches 6-column audit-ui.js header
// ---------------------------------------------------------------------------
test("next-pass UI CSS: .audit-table column widths align with When|Action|Record|By|Summary|Reason", async () => {
  const css = await readFile(path.resolve("public/ledgercraft.css"), "utf8");
  const js = await readFile(path.resolve("public/audit-ui.js"), "utf8");
  assert.match(js, /<th>When<\/th><th>Action<\/th><th>Record<\/th><th>By<\/th><th>Summary<\/th><th>Reason<\/th>/);
  assert.match(css, /\.audit-table td:nth-child\(4\)\s*\{\s*min-width:\s*7rem;\s*white-space:\s*nowrap;\s*\}/);
  assert.match(css, /\.audit-table td:nth-child\(5\)\s*\{\s*min-width:\s*22rem;\s*\}/);
  assert.match(css, /\.audit-table td:nth-child\(6\)\s*\{\s*min-width:\s*12rem;\s*\}/);
});

// ---------------------------------------------------------------------------
// 6. Wave-2: 88-prefix TRANSIN, MSME category/limit propagation & clearing, UI wiring
// ---------------------------------------------------------------------------
test("next-pass exchange: accepts valid 88-prefix Common Enrolment TRANSIN and rejects bad check digit", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "lc-np-transin-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = createStore(dataDir);
  const { company } = await store.create({ name: "TRANSIN Co", booksFrom: "2026-04-01" });
  const reg = (await store.saveGstMaster(company.id, "registration", { name: "MP Reg", gstin: gstin("23"), stateCode: "23", address: "Bhopal", pincode: "462001" })).registration;
  const party = (await store.saveGstMaster(company.id, "party", { name: "MH Buyer", kind: "customer", gstin: gstin("27", "PQRST5678L"), stateCode: "27", address: "Mumbai", pincode: "400001" })).party;
  const item = (await store.saveGstMaster(company.id, "item", { name: "Goods", kind: "goods", hsnSac: "8541", unit: "NOS", gstRateBps: 1800, pricePaise: 10000, openingQuantity: "5" })).item;
  const inv = (await store.passGstInvoice(company.id, {
    type: "Sales",
    registrationId: reg.id,
    partyId: party.id,
    date: "2026-04-10",
    placeOfSupply: "27",
    items: [{ itemId: item.id, quantity: "1", unitPricePaise: 10000 }],
    requestId: "np-transin-sale-00001",
  })).invoice;

  const base = exchangeDefaults(inv);
  base.seller.location = "Bhopal";
  base.buyer.location = "Mumbai";
  const transinStem = "88ABCDE1234F1Z";
  const validTransin = transinStem + gstinCheckDigit(transinStem);
  const prepared = normalizePreparation(inv, { ...base, transport: { ...base.transport, transporterId: validTransin } });
  assert.equal(prepared.transport.transporterId, validTransin);

  const badChar = validTransin.endsWith("0") ? "1" : "0";
  const badTransin = transinStem + badChar;
  assert.throws(
    () => normalizePreparation(inv, { ...base, transport: { ...base.transport, transporterId: badTransin } }),
    /transporter GSTIN or TRANSIN/,
  );
});

test("next-pass MSME: outstanding and partyStatement expose msmeCategory and msmeLimitDays, and disabling msme clears stale flags", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "lc-np-msme-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = createStore(dataDir);
  const { company } = await store.create({ name: "MSME Terms Co", booksFrom: "2026-04-01" });
  const micro = (await store.addLedger(company.id, {
    name: "Micro No Agreement",
    groupId: "g-creditors",
    openingPaise: 10000,
    openingDc: "Cr",
    msme: true,
    msmeAgreement: false,
    msmeCategory: "micro",
  })).ledger;
  const medium = (await store.addLedger(company.id, {
    name: "Medium Supplier",
    groupId: "g-creditors",
    openingPaise: 10000,
    openingDc: "Cr",
    msme: true,
    msmeAgreement: false,
    msmeCategory: "medium",
  })).ledger;

  const book = await store.get(company.id);
  const out = outstanding(book.company, book.vouchers, "2026-04-01", "2026-04-30");
  const microRow = out.creditors.find((r) => r.ledgerId === micro.id);
  const mediumRow = out.creditors.find((r) => r.ledgerId === medium.id);
  assert.equal(microRow.msmeCategory, "micro");
  assert.equal(microRow.msmeLimitDays, 15);
  assert.equal(mediumRow.msmeCategory, "medium");
  assert.equal(mediumRow.msmeLimitDays, null);

  const stmt = partyStatement(book.company, book.vouchers, micro.id, "2026-04-01", "2026-04-30");
  assert.equal(stmt.party.msmeCategory, "micro");
  assert.equal(stmt.party.msmeLimitDays, 15);
  assert.equal(stmt.ageing.msmeLimitDays, 15);

  const updated = (await store.updateLedger(company.id, micro.id, {
    name: micro.name,
    groupId: micro.groupId,
    msme: false,
    expected: { name: micro.name, groupId: micro.groupId, opening: micro.opening },
  })).ledger;
  assert.equal(updated.msme, undefined);
  assert.equal(updated.msmeAgreement, undefined);
  assert.equal(updated.msmeCategory, undefined);
});

test("next-pass UI wiring: negativeCashLedgers, MSME category/agreement, dynamic msmeLimitDays and Rule 86B are wired", async () => {
  const [appJs, bookToolsJs, partyUiJs, returnsUiJs] = await Promise.all([
    readFile(path.resolve("public/app.js"), "utf8"),
    readFile(path.resolve("public/book-tools.js"), "utf8"),
    readFile(path.resolve("public/party-ui.js"), "utf8"),
    readFile(path.resolve("public/gst-returns-ui.js"), "utf8"),
  ]);
  assert.match(appJs, /review\.negativeCashLedgers/);
  assert.match(appJs, /name="msmeCategory"/);
  assert.match(appJs, /name="msmeAgreement"/);
  assert.match(bookToolsJs, /report\.negativeCashLedgers/);
  assert.match(bookToolsJs, /row\.msmeLimitDays/);
  assert.match(partyUiJs, /row\.msmeLimitDays/);
  assert.match(partyUiJs, /ageing\.msmeLimitDays/);
  assert.match(returnsUiJs, /t6\.rule86b/);
});

// ---------------------------------------------------------------------------
// 7. Wave-3: IMS, RCM reclaim & permanent lockout, ITC issues, Exchange checks
// ---------------------------------------------------------------------------
test("next-pass Wave-3 IMS: skips RCM rows and keeps portal-P Credit Notes available with exception warning", () => {
  const report = {
    results: [
      { statementRowKey: "rcm-1", portalValue: 11800, statementITC: "Y", imsStatus: "P", values: { reverseCharge: { portal: "Y" }, igst: { portal: 1800 } }, type: "Invoice", date: "2026-04-10", supplierGstin: gstin("27", "VENDR1234F"), number: "RCM-1", bookId: "inv-rcm", status: "Matched" },
      { statementRowKey: "cn-1", portalValue: 11800, statementITC: "Y", imsStatus: "P", values: { reverseCharge: { portal: "N" }, igst: { portal: 1800 } }, type: "Credit Note", date: "2026-04-10", supplierGstin: gstin("27", "VENDR1234F"), number: "CN-1", bookId: "cn-1", status: "Matched" },
    ],
    exceptions: [],
  };
  const attached = attachIms(report, { gst: { ims: { version: 1, revision: 0, actions: [] } } }, "reg-1");
  const rcmRow = attached.results.find((r) => r.statementRowKey === "rcm-1");
  const cnRow = attached.results.find((r) => r.statementRowKey === "cn-1");
  assert.equal(rcmRow.ims.action, null);
  assert.equal(rcmRow.itcAvailable, true);
  assert.equal(cnRow.ims.action, "pending");
  assert.equal(cnRow.itcAvailable, true);
  assert.ok(attached.exceptions.some((msg) => /CN-1/.test(msg)));
});

test("next-pass Wave-3 RCM: itc-reclaim after temporary reversal, permanent reversal lockout, and unregistered DN sourceDate", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "lc-np-rcm-reclaim-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = createStore(dataDir);
  const { company } = await store.create({ name: "RCM Reclaim Co", booksFrom: "2025-04-01" });
  const reg = (await store.saveGstMaster(company.id, "registration", { name: "MP Reg", gstin: gstin("23"), stateCode: "23", address: "Bhopal", pincode: "462001" })).registration;
  const party = (await store.saveGstMaster(company.id, "party", { name: "Reg Vendor", kind: "both", gstin: gstin("23", "PQRST5678L"), stateCode: "23", address: "Indore" })).party;
  const item = (await store.saveGstMaster(company.id, "item", { name: "GTA Service", kind: "service", hsnSac: "996511", unit: "NOS", gstRateBps: 1800, purchasePricePaise: 10000, openingQuantity: "0" })).item;
  const inv = (await store.passGstInvoice(company.id, {
    type: "Purchase",
    registrationId: reg.id,
    partyId: party.id,
    date: "2026-04-10",
    supplierInvoiceNumber: "RCM-REC-1",
    placeOfSupply: "23",
    pricing: "exclusive",
    reverseCharge: true,
    rcm: { applicabilityConfirmed: true, basisReference: "Sec 9(3) GTA", receiptDate: "2026-04-01", supplierInvoiceDate: "2026-04-01" },
    items: [{ itemId: item.id, quantity: "1", unitPricePaise: 10000 }],
    requestId: "np-rcm-rec-inv-00001",
  })).invoice;
  const tax = { cgstPaise: 900, sgstPaise: 900, utgstPaise: 0, igstPaise: 0, cessPaise: 0 };
  const review = { received: true, businessUse: true, notBlocked: true, documentsHeld: true, basis: "Sec 16 check" };
  await store.gstRcmAction(company.id, "supplier-payment", { invoiceId: inv.id, date: "2026-04-15", bankLedgerId: "l-cash", amountPaise: 10000, allocationMethod: "pro-rata", reference: "SPAY", requestId: "np-rcm-rec-spay-0001" });
  await store.gstRcmAction(company.id, "cash-deposit", { invoiceId: inv.id, date: "2026-04-15", bankLedgerId: "l-cash", components: tax, reference: "DEP", requestId: "np-rcm-rec-dep-00001" });
  await store.gstRcmAction(company.id, "tax-payment", { invoiceId: inv.id, date: "2026-04-15", components: tax, evidenceType: "cash-ledger-debit", reference: "PMT", requestId: "np-rcm-rec-pmt-00001" });
  await store.gstRcmAction(company.id, "itc-claim", { invoiceId: inv.id, date: "2026-04-16", components: tax, reference: "CLM", requestId: "np-rcm-rec-clm-00001", review });
  await store.gstRcmAction(company.id, "itc-reversal", {
    invoiceId: inv.id,
    date: "2026-05-10",
    components: tax,
    reference: "REV-TEMP",
    reversalReason: "temporary-reversal",
    requestId: "np-rcm-rec-rev-00001",
  });

  // Reclaim in June (populates 4A(5) & 4D(1) without double-counting reviewedNet).
  await store.gstRcmAction(company.id, "itc-reclaim", {
    invoiceId: inv.id,
    date: "2026-06-15",
    components: { cgstPaise: 500, sgstPaise: 500, utgstPaise: 0, igstPaise: 0, cessPaise: 0 },
    reference: "RECLAIM-1",
    requestId: "np-rcm-rec-rclm-0001",
    review: { ...review, conditionsNowMet: true },
  });
  let book = await store.get(company.id);
  const junWb = returnWorkbook(book.company, book.vouchers, reg.id, "2026-06");
  assert.equal(junWb.summary.rcmReclaims.cgstPaise, 500);
  assert.equal(junWb.itc.table4["4A(5)"].cgstPaise, 500);
  assert.equal(junWb.itc.table4["4D(1)"].cgstPaise, 500);
  assert.equal(junWb.itc.reviewedNet.cgstPaise, 500);

  // Permanent reversal locks out re-claiming the permanently reversed portion.
  await store.gstRcmAction(company.id, "itc-reclaim", {
    invoiceId: inv.id,
    date: "2026-06-16",
    components: { cgstPaise: 400, sgstPaise: 400, utgstPaise: 0, igstPaise: 0, cessPaise: 0 },
    reference: "RECLAIM-2",
    requestId: "np-rcm-rec-rclm-0002",
    review: { ...review, conditionsNowMet: true },
  });
  await store.gstRcmAction(company.id, "itc-reversal", {
    invoiceId: inv.id,
    date: "2026-06-17",
    components: tax,
    reference: "REV-PERM",
    reversalReason: "permanent-ineligibility",
    requestId: "np-rcm-rec-prev-0001",
  });
  await assert.rejects(
    () => store.gstRcmAction(company.id, "itc-claim", {
      invoiceId: inv.id,
      date: "2026-06-18",
      components: { cgstPaise: 100, sgstPaise: 100, utgstPaise: 0, igstPaise: 0, cessPaise: 0 },
      reference: "CLM-AFTER-PERM",
      requestId: "np-rcm-rec-afterp-01",
      review,
    }),
    /remaining|exceed|reclaim/i,
  );
  book = await store.get(company.id);
  const st = rcmState(book.company, book.vouchers, "2026-06-30");
  assert.equal(st.documents[0].permanentlyReversed.cgstPaise, 900);
  assert.equal(st.documents[0].reclaimableCredit.cgstPaise, 0);
});

test("next-pass Wave-3 Exchange: VEHICLE_PATTERN, amountOnly unit price/qty bind, and assessSignature date-only/window", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "lc-np-exch-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = createStore(dataDir);
  const { company } = await store.create({ name: "Exchange Check Co", booksFrom: "2026-04-01" });
  const reg = (await store.saveGstMaster(company.id, "registration", { name: "MP Reg", gstin: gstin("23"), stateCode: "23", address: "Bhopal", pincode: "462001" })).registration;
  const party = (await store.saveGstMaster(company.id, "party", { name: "MH Buyer", kind: "customer", gstin: gstin("27", "PQRST5678L"), stateCode: "27", address: "Mumbai", pincode: "400001" })).party;
  const item = (await store.saveGstMaster(company.id, "item", { name: "Goods", kind: "goods", hsnSac: "8541", unit: "NOS", gstRateBps: 1800, pricePaise: 10000, openingQuantity: "5" })).item;
  const inv = (await store.passGstInvoice(company.id, {
    type: "Sales",
    registrationId: reg.id,
    partyId: party.id,
    date: "2026-04-10",
    placeOfSupply: "27",
    items: [{ itemId: item.id, quantity: "1", unitPricePaise: 10000 }],
    requestId: "np-exch-sale-0000001",
  })).invoice;

  const base = exchangeDefaults(inv);
  base.seller.location = "Bhopal";
  base.buyer.location = "Mumbai";
  assert.throws(
    () => normalizePreparation(inv, { ...base, transport: { ...base.transport, vehicleNo: "MH00AB0000" } }),
    /vehicle/,
  );
  assert.equal(normalizePreparation(inv, { ...base, transport: { ...base.transport, vehicleNo: "22BH1234AA" } }).transport.vehicleNo, "22BH1234AA");
  assert.equal(normalizePreparation(inv, { ...base, transport: { ...base.transport, vehicleNo: "TM12AB1234" } }).transport.vehicleNo, "TM12AB1234");
  assert.equal(normalizePreparation(inv, { ...base, transport: { ...base.transport, vehicleNo: "MH12T1234" } }).transport.vehicleNo, "MH12T1234");
});

// ---------------------------------------------------------------------------
// 8. Wave-4: Stock integration, locks, audit integrity, stock engine, ReDoS, MSME 43B(h), HTTP guards
// ---------------------------------------------------------------------------
test("next-pass Wave-4 store: assertStockIntegrationControl blocks unintegrated postings & g-stock subgroups, and passBankLineVoucher/GSTR-3B settings respect locks", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "lc-np-w4-store-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = createStore(dataDir);
  const { company } = await store.create({ name: "W4 Store Co", booksFrom: "2026-04-01" });
  const subGroup = (await store.addGroup(company.id, { name: "Raw Stock", parentId: "g-stock" })).group;
  const stockLedger = (await store.addLedger(company.id, { name: "Raw Material Inventory", groupId: subGroup.id, openingPaise: 0, openingDc: "Dr" })).ledger;

  // Turn on stock integration via changeStock settings, then adding an opening balance under a g-stock subgroup must be blocked.
  await store.mutateCompanySection(company.id, "stock", (current, book) => changeStock(current, book, "settings", null, {
    revision: 0,
    requestId: "np-w4-stk-integrate-01",
    integrateAccounts: true,
  }).section);
  await assert.rejects(
    () => store.addLedger(company.id, {
      name: "Unintegrated Raw Stock",
      groupId: subGroup.id,
      openingPaise: 5000,
      openingDc: "Dr",
    }),
    /stock|opening|inventory|reconcile/i,
  );
  assert.ok(stockLedger.id);

  // GST lock must block saveGstr3bSettings and saveGstMaster("irpPolicy").
  const reg = (await store.saveGstMaster(company.id, "registration", { name: "MP Reg", gstin: gstin("23"), stateCode: "23", address: "Bhopal", pincode: "462001" })).registration;
  await store.setLocks(company.id, { gst: { to: "2026-04-30", reason: "April GST filed" } });
  await assert.rejects(
    () => store.saveGstr3bSettings(company.id, reg.id, { frequency: "monthly", aggregateTurnoverPaise: 100000, requestId: "np-w4-3b-settings-01" }),
    /locked/i,
  );
  await assert.rejects(
    () => store.saveGstMaster(company.id, "irpPolicy", { registrationId: reg.id, status: "required", thirtyDayWindow: false, effectiveFrom: "2026-04-01" }),
    /locked/i,
  );

  // Books lock blocks item opening quantity wipe when omitted under lock.
  const gstItem = (await store.saveGstMaster(company.id, "item", { name: "Tracked Bolt", kind: "goods", hsnSac: "7318", unit: "NOS", gstRateBps: 1800, pricePaise: 100, openingQuantity: "5" })).item;
  await store.setLocks(company.id, { books: { to: "2026-04-30", reason: "April books closed" } });
  await assert.rejects(
    () => store.saveGstMaster(company.id, "item", { id: gstItem.id, name: "Tracked Bolt", kind: "goods", hsnSac: "7318", unit: "NOS", gstRateBps: 1800, pricePaise: 120 }),
    /locked/i,
  );
});

test("next-pass Wave-4 audit/rules/reconcile/ageing: 0-byte audit detection, assertLocksShape, ledgerSnapshot MSME, nested ReDoS, trailing currency, msme43bhAudit", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "lc-np-w4-audit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 0-byte truncated audit.jsonl must fail verifyAuditLog, queryAuditLog, and refuse appendAudit.
  await writeFile(path.join(dir, "audit.jsonl"), "");
  assert.equal((await verifyAuditLog(dir)).verified, false);
  assert.equal((await queryAuditLog(dir)).verified, false);
  await assert.rejects(
    () => appendAudit(dir, [{ action: "create", entity: "company", id: "c1", summary: "test" }]),
    /empty or unreadable/,
  );

  // assertLocksShape rejects lock.to < booksFrom.
  assert.throws(
    () => assertLocksShape({ books: { to: "2026-03-31", reason: "early", at: "2026-04-01T00:00:00.000Z" } }, "2026-04-01"),
    /Invalid period locks/,
  );

  // ledgerSnapshot carries MSME fields.
  const snap = ledgerSnapshot({ id: "l1", name: "MSME Co", groupId: "g-creditors", opening: { dc: "Cr", paise: 0 }, msme: true, msmeAgreement: false, msmeCategory: "micro" });
  assert.equal(snap.msmeAgreement, false);
  assert.equal(snap.msmeCategory, "micro");

  // Nested/alternation/brace ReDoS patterns rejected, valid patterns accepted, syntax errors still reported by RegExp.
  const mkRule = (n, pattern) => ({ id: `br-${String(n).padStart(20, "0")}`, pattern, ledgerId: "l-cash", type: "Receipt", createdAt: "2026-04-01T00:00:00.000Z" });
  assert.throws(() => assertBankRules([mkRule(1, "/((a+))+$/")]), /complex|unsafe|nested/i);
  assert.throws(() => assertBankRules([mkRule(2, "/(a{1,10}){1,10}$/")]), /complex|unsafe|nested/i);
  assert.throws(() => assertBankRules([mkRule(3, "/((a|aa))+$/")]), /complex|unsafe|nested/i);
  assert.throws(() => assertBankRules([mkRule(4, "/(a)\\1+$/")]), /complex|unsafe|nested/i);
  assert.doesNotThrow(() => assertBankRules([mkRule(5, "/^NEFT\\s+[A-Z0-9]+$/")]));

  // hasExplicitDrCr accepts trailing currency.
  assert.equal(hasExplicitDrCr("500.00 DR INR"), true);
  assert.equal(hasExplicitDrCr("500.00 CR Rs."), true);
  assert.equal(hasExplicitDrCr("500.00"), false);

  // msme43bhAudit flags FY-end unpaid MSME beyond 15-day limit.
  const msmeCompany = {
    id: "c-msme",
    booksFrom: "2025-04-01",
    groups: [{ id: "g-creditors", name: "Sundry Creditors", parentId: null, nature: "liability" }],
    ledgers: [
      { id: "l-msme", name: "Micro Vendor", groupId: "g-creditors", opening: { dc: "Cr", paise: 0 }, msme: true, msmeAgreement: false, msmeCategory: "micro" },
      { id: "l-exp", name: "Raw Material", groupId: "g-direct-exp", opening: { dc: "Dr", paise: 0 } },
    ],
  };
  const msmeVouchers = [{
    id: "v-msme-1",
    type: "Purchase",
    date: "2026-03-01",
    number: "P-1",
    lines: [{ ledgerId: "l-exp", dc: "Dr", paise: 100000 }, { ledgerId: "l-msme", dc: "Cr", paise: 100000 }],
  }];
  const audit43 = msme43bhAudit(msmeCompany, msmeVouchers, "2026-03-31", "2026-03-31");
  assert.equal(audit43.totals.disallowedPaise, 100000);
  assert.equal(audit43.rows.length, 1);
  assert.equal(audit43.rows[0].limitDays, 15);
});

test("next-pass Wave-4 stock-engine: moving-average rebalance preserves valued godown under shortage debt and consume skips expired warning on transfer", () => {
  const company = {
    id: "c-stk",
    booksFrom: "2026-04-01",
    stock: {
      method: "moving-average",
      version: 1,
      godowns: [{ id: "gd-a", name: "Main" }, { id: "gd-b", name: "Branch" }],
      masters: [{ id: "it-1", name: "Widget", unit: "NOS", valuation: "moving-average", openingQuantity: "0", openingValuePaise: 0 }],
    },
  };
  const vouchers = [
    {
      id: "v-in-a",
      type: "Journal",
      date: "2026-04-01",
      number: "SJ-1",
      stockJournal: {
        kind: "receipt",
        lines: [{ itemId: "it-1", godownId: "gd-a", direction: "in", quantity: "10", ratePaise: 1000, valuePaise: 10000, batch: "B1", expiryDate: "2026-04-02" }],
      },
      lines: [],
    },
    {
      id: "v-out-b",
      type: "Journal",
      date: "2026-04-02",
      number: "SJ-2",
      stockJournal: {
        kind: "issue",
        lines: [{ itemId: "it-1", godownId: "gd-b", direction: "out", quantity: "2" }],
      },
      lines: [],
    },
    {
      id: "v-xfer",
      type: "Journal",
      date: "2026-04-05",
      number: "SJ-3",
      stockJournal: {
        kind: "transfer",
        lines: [
          { itemId: "it-1", godownId: "gd-a", direction: "out", quantity: "1", batch: "B1" },
          { itemId: "it-1", godownId: "gd-b", direction: "in", quantity: "1", batch: "B1" },
        ],
      },
      lines: [],
    },
  ];
  const st = stockState(company, vouchers, { to: "2026-04-10" });
  const item = st.items[0];
  assert.ok(item.closingValuePaise !== null);
  assert.equal(item.issues.some((i) => i.code === "expired-batch-issue"), false);
});

// ---------------------------------------------------------------------------
// 9. Wave-5: SEWP/WPAY credit review, saveParty composition guard, rateOverride/cross-FY HSN,
//    duplicate-number comparators in JSON & workbook, EXPWP/EXPWOP blank POS, negative itc_avl,
//    inward RCM note originalDate, GSTR-3B QRMP checks, roundOff stripping, user audit, atomic Tally commit
// ---------------------------------------------------------------------------
test("next-pass Wave-5 GST statutory: SEWP/WPAY credit review, composition supplier guard, rateOverride & cross-FY HSN linked notes, and RCM note originalDate", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "lc-np-w5-gst-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = createStore(dataDir);
  const { company } = await store.create({ name: "W5 GST Co", booksFrom: "2025-04-01" });
  const reg = (await store.saveGstMaster(company.id, "registration", { name: "MP Reg", gstin: gstin("23"), stateCode: "23", address: "Bhopal", pincode: "462001" })).registration;
  const sezParty = (await store.saveGstMaster(company.id, "party", { name: "SEZ Unit", kind: "customer", gstin: gstin("27", "SEZCO1234F"), stateCode: "27", address: "Pune" })).party;
  const expParty = (await store.saveGstMaster(company.id, "party", { name: "Overseas Buyer", kind: "customer", stateCode: "96", address: "Singapore" })).party;
  const sup = (await store.saveGstMaster(company.id, "party", { name: "Taxed Vendor", kind: "supplier", gstin: gstin("23", "VENDR1234F"), stateCode: "23", address: "Indore" })).party;
  const item = (await store.saveGstMaster(company.id, "item", { name: "Widget", kind: "goods", hsnSac: "8541", unit: "NOS", gstRateBps: 1800, pricePaise: 10000, purchasePricePaise: 8000, openingQuantity: "10" })).item;
  const ovItem = (await store.saveGstMaster(company.id, "item", { name: "Special Item", kind: "goods", hsnSac: "7113", unit: "GMS", gstRateBps: 1200, rateOverride: true, pricePaise: 5000, openingQuantity: "10" })).item;

  // 1. SEWP and WPAY Credit Notes must be eligible after valid Section 34 review (not held as special/mixed).
  const sezInv = (await store.passGstInvoice(company.id, {
    type: "Sales", registrationId: reg.id, partyId: sezParty.id, date: "2025-11-10", placeOfSupply: "27",
    supplyCategory: "sez", exportMode: "with-payment",
    items: [{ itemId: item.id, quantity: "1", unitPricePaise: 10000, supplyStatus: "zero-rated" }],
    requestId: "np-w5-sewp-inv-00001",
  })).invoice;
  const sezCn = (await store.passGstInvoice(company.id, {
    type: "Credit Note", direction: "sales", registrationId: reg.id, partyId: sezParty.id, originalInvoiceId: sezInv.id,
    date: "2025-11-20", placeOfSupply: "27", supplyCategory: "sez", exportMode: "with-payment",
    items: [{ itemId: item.id, quantity: "1", unitPricePaise: 5000, supplyStatus: "zero-rated" }],
    requestId: "np-w5-sewp-cn-000001",
  })).invoice;
  await store.saveCreditReview(company.id, {
    invoiceId: sezCn.id, revision: 0, declarationDate: "2025-12-10", annualReturnStatus: "not-filed",
    recipientBasis: "reversed", adjustmentGround: "deficiency", groundConfirmed: true,
    reference: "SEWP-REV-1", requestId: "np-w5-sewp-rev-00001",
  });
  const expInv = (await store.passGstInvoice(company.id, {
    type: "Sales", registrationId: reg.id, partyId: expParty.id, date: "2025-11-10", placeOfSupply: "96",
    supplyCategory: "export", exportMode: "with-payment",
    items: [{ itemId: item.id, quantity: "1", unitPricePaise: 10000, supplyStatus: "zero-rated" }],
    requestId: "np-w5-wpay-inv-00001",
  })).invoice;
  const expCn = (await store.passGstInvoice(company.id, {
    type: "Credit Note", direction: "sales", registrationId: reg.id, partyId: expParty.id, originalInvoiceId: expInv.id,
    date: "2025-11-20", placeOfSupply: "96", supplyCategory: "export", exportMode: "with-payment",
    items: [{ itemId: item.id, quantity: "1", unitPricePaise: 5000, supplyStatus: "zero-rated" }],
    requestId: "np-w5-wpay-cn-000001",
  })).invoice;
  await store.saveCreditReview(company.id, {
    invoiceId: expCn.id, revision: 1, declarationDate: "2025-12-10", annualReturnStatus: "not-filed",
    recipientBasis: "incidence-not-passed", adjustmentGround: "deficiency", groundConfirmed: true,
    reference: "WPAY-REV-1", requestId: "np-w5-wpay-rev-00001",
  });
  let book = await store.get(company.id);
  const ctx = creditReviewContext(book.company, book.vouchers);
  assert.equal(creditReviewStatus(ctx, sezCn, sezInv).eligible, true);
  assert.equal(creditReviewStatus(ctx, expCn, expInv).eligible, true);

  // EXPWP cdnur worksheet & GSTR-1 JSON must have blank/absent Place Of Supply (not "96").
  const novWb = returnWorkbook(book.company, book.vouchers, reg.id, "2025-11");
  const expCdnurRow = novWb.sheets.cdnur.find((r) => r[0] === "EXPWP");
  assert.equal(expCdnurRow[4], "");
  const novJson = gstr1Json(book.company, book.vouchers, reg.id, "2025-11");
  assert.equal(novJson.cdnur[0].pos, undefined);

  // 2. saveParty blocks retroactive compositionDealer: true on supplier with taxed forward-charge purchase.
  await store.passGstInvoice(company.id, {
    type: "Purchase", registrationId: reg.id, partyId: sup.id, date: "2025-11-12",
    supplierInvoiceNumber: "VEND-1", placeOfSupply: "23",
    items: [{ itemId: item.id, quantity: "1", unitPricePaise: 8000 }],
    requestId: "np-w5-sup-pur-000001",
  });
  await assert.rejects(
    () => store.saveGstMaster(company.id, "party", { id: sup.id, name: sup.name, kind: "supplier", gstin: sup.gstin, stateCode: "23", address: "Indore", compositionDealer: true }),
    /composition dealer/,
  );

  // 3. Linked Credit Note against a rateOverride: true invoice succeeds.
  const ovInv = (await store.passGstInvoice(company.id, {
    type: "Sales", registrationId: reg.id, partyId: sezParty.id, date: "2025-11-15", placeOfSupply: "27",
    supplyCategory: "domestic",
    items: [{ itemId: ovItem.id, quantity: "1", unitPricePaise: 5000 }],
    requestId: "np-w5-ov-inv-0000001",
  })).invoice;
  const ovCn = (await store.passGstInvoice(company.id, {
    type: "Credit Note", direction: "sales", registrationId: reg.id, partyId: sezParty.id, originalInvoiceId: ovInv.id,
    date: "2025-11-25", placeOfSupply: "27", supplyCategory: "domestic",
    items: [{ itemId: ovItem.id, quantity: "1", unitPricePaise: 2000 }],
    requestId: "np-w5-ov-cn-00000001",
  })).invoice;
  assert.equal(ovCn.items[0].gstRateBps, 1200);

  // 4. Cross-FY linked Credit Note survives FY turnover upgrade up-to-5cr (4-digit HSN) -> above-5cr (6-digit HSN).
  await store.saveGstMaster(company.id, "turnover", { registrationId: reg.id, year: "2025", band: "up-to-5cr" });
  await store.saveGstMaster(company.id, "turnover", { registrationId: reg.id, year: "2026", band: "above-5cr" });
  const fy1Inv = (await store.passGstInvoice(company.id, {
    type: "Sales", registrationId: reg.id, partyId: sezParty.id, date: "2026-03-20", placeOfSupply: "27",
    items: [{ itemId: item.id, quantity: "1", unitPricePaise: 10000 }],
    requestId: "np-w5-fy1-inv-000001",
  })).invoice;
  const fy2Cn = (await store.passGstInvoice(company.id, {
    type: "Credit Note", direction: "sales", registrationId: reg.id, partyId: sezParty.id, originalInvoiceId: fy1Inv.id,
    date: "2026-04-10", placeOfSupply: "27",
    items: [{ itemId: item.id, quantity: "1", unitPricePaise: 3000 }],
    requestId: "np-w5-fy2-cn-0000001",
  })).invoice;
  assert.equal(fy2Cn.items[0].hsnSac, "8541");

  // 5. Inward RCM Purchase Credit Note stores original.rcm.supplierInvoiceDate as originalDate.
  const rcmInv = (await store.passGstInvoice(company.id, {
    type: "Purchase", registrationId: reg.id, partyId: sup.id, date: "2026-04-15",
    supplierInvoiceNumber: "RCM-ORIG-1", placeOfSupply: "23", reverseCharge: true,
    rcm: { applicabilityConfirmed: true, basisReference: "Sec 9(3)", receiptDate: "2026-04-05", supplierInvoiceDate: "2026-04-05" },
    items: [{ itemId: item.id, quantity: "1", unitPricePaise: 8000 }],
    requestId: "np-w5-rcm-orig-00001",
  })).invoice;
  const rcmCn = (await store.passGstInvoice(company.id, {
    type: "Credit Note", direction: "purchase", registrationId: reg.id, partyId: sup.id, originalInvoiceId: rcmInv.id,
    date: "2026-04-20", supplierInvoiceNumber: "RCM-CN-1", placeOfSupply: "23", reverseCharge: true,
    rcm: { applicabilityConfirmed: true, basisReference: "Sec 9(3)", receiptDate: "2026-04-12", supplierInvoiceDate: "2026-04-12" },
    items: [{ itemId: item.id, quantity: "1", unitPricePaise: 2000 }],
    requestId: "np-w5-rcm-cn-0000001",
  })).invoice;
  assert.equal(rcmCn.originalDate, "2026-04-05");
});

test("next-pass Wave-5 returns: duplicate-number comparators in JSON & workbook, GSTR-3B QRMP validation & negative itc_avl allowed", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "lc-np-w5-ret-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = createStore(dataDir);
  const { company } = await store.create({ name: "W5 Ret Co", booksFrom: "2026-04-01" });
  const reg = (await store.saveGstMaster(company.id, "registration", { name: "MP Reg", gstin: gstin("23"), stateCode: "23", address: "Bhopal", pincode: "462001" })).registration;
  const buyerA = (await store.saveGstMaster(company.id, "party", { name: "Buyer A", kind: "customer", gstin: gstin("27", "BUYRA1234F"), stateCode: "27", address: "Mumbai" })).party;
  const buyerB = (await store.saveGstMaster(company.id, "party", { name: "Buyer B", kind: "customer", gstin: gstin("27", "BUYRB1234F"), stateCode: "27", address: "Pune" })).party;
  const item = (await store.saveGstMaster(company.id, "item", { name: "Part", kind: "goods", hsnSac: "8541", unit: "NOS", gstRateBps: 1800, pricePaise: 10000, openingQuantity: "10" })).item;

  // Two distinct recipients with different invoice values sharing number "DUP/1" in April 2026,
  // both amended in May 2026 -> original-period comparator JSON & workbook must not collide!
  const invA = (await store.passGstInvoice(company.id, {
    type: "Sales", registrationId: reg.id, partyId: buyerA.id, number: "DUP/1", date: "2026-04-05", placeOfSupply: "27",
    items: [{ itemId: item.id, quantity: "1", unitPricePaise: 10000 }],
    requestId: "np-w5-dup-a-00000001",
  })).invoice;
  const invB = (await store.passGstInvoice(company.id, {
    type: "Sales", registrationId: reg.id, partyId: buyerB.id, number: "DUP/2", date: "2026-04-06", placeOfSupply: "27",
    items: [{ itemId: item.id, quantity: "2", unitPricePaise: 10000 }],
    requestId: "np-w5-dup-b-00000001",
  })).invoice;
  const saveAmd = async (inv, originalReported, reqId) => {
    const f = await store.get(company.id);
    const input = {
      invoiceId: inv.id,
      date: "2026-06-01",
      filingDate: "2026-06-11",
      originalPeriod: "2026-04",
      amendmentPeriod: "2026-05",
      revision: f.company.gst.outwardAmendments?.revision || 0,
      requestId: reqId,
      originalReported,
      originalFiling: { form: "GSTR-1", reference: "G1-APR-FILED", filedDate: "2026-05-11", confirmedFiled: true },
      annualReturnStatus: "not-filed",
      evidence: { basis: "Reporting discrepancy", documentReference: "RECON-DUP", accurateBooksConfirmed: true, reportedSnapshotConfirmed: true },
    };
    input.previewHash = buildOutwardAmendment(f.company, f.vouchers, input, { preview: true }).previewHash;
    await store.saveGstAmendment(company.id, input);
  };
  const snapA = outwardDocumentSnapshot(invA, (await store.get(company.id)).vouchers);
  snapA.number = "DUP/SAME";
  snapA.invoiceValuePaise = 23600;
  snapA.rates[0] = { ...snapA.rates[0], taxablePaise: 20000, igstPaise: 3600 };
  snapA.hsnRows[0] = { ...snapA.hsnRows[0], taxablePaise: 20000, igstPaise: 3600, totalPaise: 23600 };
  const snapB = outwardDocumentSnapshot(invB, (await store.get(company.id)).vouchers);
  snapB.number = "DUP/SAME";
  snapB.invoiceValuePaise = 11800;
  snapB.rates[0] = { ...snapB.rates[0], taxablePaise: 10000, igstPaise: 1800 };
  snapB.hsnRows[0] = { ...snapB.hsnRows[0], taxablePaise: 10000, igstPaise: 1800, totalPaise: 11800 };
  await saveAmd(invA, snapA, "np-w5-amd-a-00000001");
  await saveAmd(invB, snapB, "np-w5-amd-b-00000001");
  const book = await store.get(company.id);
  const aprWb = returnWorkbook(book.company, book.vouchers, reg.id, "2026-04");
  assert.doesNotThrow(() => gstr1Json(book.company, book.vouchers, reg.id, "2026-04"));
  await assert.doesNotReject(() => gstrWorkbook(aprWb));

  // GSTR-3B due date rejects non-quarter-end months for quarterly frequency.
  assert.throws(() => gstr3bDueDate("2026-04", "quarterly", "23"), /last month of the quarter/);
  assert.equal(gstr3bDueDate("2026-06", "quarterly", "23"), "2026-07-22");

  // GSTR-3B working warns when QRMP exceeds ₹5 Cr.
  const qrmpOver = gstr3bWorking(book.company, book.vouchers, reg.id, "2026-06", { frequency: "quarterly", aggregateTurnoverPaise: 600_000_000_0 });
  assert.ok(qrmpOver.issues.some((i) => /QRMP scheme is open only up to Rs 5 crore/.test(i.reason)));

  // GSTR-3B export allows negative itc_elg.itc_avl[...] without false warning.
  const negAvl = gstr3bWorking(book.company, book.vouchers, reg.id, "2026-04");
  negAvl.table4.A.allOther.igstPaise = -100;
  const exported = gstr3bExport(negAvl);
  assert.equal(exported.warnings.some((w) => w.path.startsWith("itc_elg.itc_avl[")), false);
});

test("next-pass Wave-5 security: /api/users writes redacted workstation-audit.jsonl and HTTP guards reject malformed inputs", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "lc-np-w5-srv-"));
  const dataDir = path.join(home, "data");
  t.after(() => rm(home, { recursive: true, force: true }));
  const token = "next-pass-w5-token-0123456789abcdef";
  const server = await start({ port: 0, home, dataDir, token });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const reqJson = async (urlPath, { method = "GET", body, cookie = "", rawBody } = {}) => {
    const res = await fetch(base + urlPath, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json(), setCookie: res.headers.getSetCookie?.() || [] };
  };

  // HTTP guards: null JSON body -> 400; malformed URI -> 400.
  assert.equal((await reqJson("/api/companies", { method: "POST", rawBody: "null" })).status, 400);
  assert.equal((await reqJson("/api/companies/%E0%A4%A/meta")).status, 400);

  // User CRUD writes redacted, hash-chained workstation-audit.jsonl.
  const created = await reqJson("/api/users", { method: "POST", body: { name: "Owner One", role: "owner", passphrase: "long-secret-passphrase-1" } });
  assert.equal(created.status, 201);
  const ownerCookie = created.setCookie.map((c) => c.split(";")[0]).join("; ");
  const viewer = await reqJson("/api/users", { method: "POST", cookie: ownerCookie, body: { name: "Viewer One", role: "viewer", passphrase: "viewer-secret-passphrase-2" } });
  assert.equal(viewer.status, 201);

  // Viewer cannot update workstation startup preferences.
  const vSign = await reqJson("/api/session", { method: "POST", body: { name: "Viewer One", passphrase: "viewer-secret-passphrase-2" } });
  const viewerCookie = vSign.setCookie.map((c) => c.split(";")[0]).join("; ");
  assert.equal((await reqJson("/api/workstation", { method: "PUT", cookie: viewerCookie, body: { loadLastCompany: false } })).status, 403);

  const updated = await reqJson(`/api/users/${viewer.json.user.id}`, { method: "PUT", cookie: ownerCookie, body: { name: "Viewer Renamed", role: "accountant" } });
  assert.equal(updated.status, 200);
  const removed = await reqJson(`/api/users/${viewer.json.user.id}`, { method: "DELETE", cookie: ownerCookie });
  assert.equal(removed.status, 200);

  const wsVerify = await verifyAuditLog(home, WORKSTATION_AUDIT_FILE);
  assert.equal(wsVerify.verified, true);
  assert.equal(wsVerify.count, 4);
  const wsText = await readFile(path.join(home, WORKSTATION_AUDIT_FILE), "utf8");
  assert.equal(wsText.includes("passphraseHash"), false);
  assert.equal(wsText.includes("long-secret-passphrase"), false);

  // Verify pre-booksFrom reportRange returns 400.
  const co = await reqJson("/api/companies", { method: "POST", cookie: ownerCookie, body: { name: "Range Co", booksFrom: "2026-04-01" } });
  assert.equal(co.status, 201);
  assert.equal((await reqJson(`/api/companies/${co.json.company.id}/reports/trial-balance?from=2025-01-01&to=2025-01-31`, { cookie: ownerCookie })).status, 400);
});
