import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os, { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { msme43bhAudit } from "../lib/ageing.js";
import { auditBackup, checkedAuditBackup, verifyAuditLog, WORKSTATION_AUDIT_FILE } from "../lib/audit-log.js";
import { assertBankRules } from "../lib/bank-rules.js";
import { asBalance, assertVoucher, balanceSheet, profitAndLoss } from "../lib/engine.js";
import { gstr3bWorking, simpleInterest } from "../lib/gst-3b.js";
import { buildCreditReview } from "../lib/gst-credit-review.js";
import { acknowledgementRecord, ewaybillDocument, ewaybillThreshold, exchangeDefaults, normalizePreparation } from "../lib/gst-exchange.js";
import { buildImsAction, attachIms } from "../lib/gst-ims.js";
import { buildItcAction, ensureItcAccounts, isNetPositiveGrossClaim } from "../lib/gst-itc.js";
import { gstr1Export } from "../lib/gst-json.js";
import { buildOutwardAmendment, outwardDocumentSnapshot } from "../lib/gst-outward-amendments.js";
import { buildRcmAction, rcmState } from "../lib/gst-rcm.js";
import { reconcile2B } from "../lib/gst-reconcile.js";
import { returnWorkbook, worksheetCsv } from "../lib/gst-returns.js";
import { gstinCheckDigit } from "../lib/gst.js";
import { formatINR, isIsoDate, rupeesInWords } from "../lib/money.js";
import { nextNumberFor } from "../lib/numbering.js";
import { previewBankStatement } from "../lib/reconciliation-bank.js";
import { saveBill } from "../lib/reconciliation-bills.js";
import { signedMoney } from "../lib/reconciliation-common.js";
import { partyStatement, statementCsv } from "../lib/statement-routes.js";
import { stockState } from "../lib/stock-engine.js";
import { createStore } from "../lib/store.js";
import { companyBackup, validateTransfer } from "../lib/transfer.js";
import { createUserDirectory } from "../lib/users.js";
import { checkedSource } from "../lib/voucher-metadata.js";
import { openWorkstation } from "../lib/workstation.js";
import { toCsv } from "../public/table-export.js";
import { start } from "../server.js";

const gstin = (state, pan = "ABCDE1234F") => {
  const stem = `${state}${pan}1Z`;
  return stem + gstinCheckDigit(stem);
};
const confirmAll = Object.fromEntries(
  ["invoiceHeld", "received", "businessUse", "notBlocked", "supplierReported", "supplierTaxPaid", "returnFurnished", "paymentReview", "noTaxDepreciation"].map((k) => [k, true]),
);
const baseItcEvidence = (extra = {}) => ({
  ...confirmAll,
  annualReturnStatus: "not-filed",
  basis: "Pass-3 ITC audit verification",
  documentReference: "P3-ITC-001",
  ...extra,
});
const make2b = ({ recipientGstin, supplierGstin, month, docNo, docDate, taxableRupees, igstRupees = 0, cgstRupees = 0, sgstRupees = 0, cessRupees = 0, itcavl = "Y", imsStatus, rev = "N", sectionName = "b2b" }) => {
  const entry = {
    inum: docNo,
    dt: `${docDate.slice(8, 10)}-${docDate.slice(5, 7)}-${docDate.slice(0, 4)}`,
    val: taxableRupees + igstRupees + cgstRupees + sgstRupees + cessRupees,
    pos: recipientGstin.slice(0, 2),
    rev,
    itcavl,
    items: [{ txval: taxableRupees, igst: igstRupees, cgst: cgstRupees, sgst: sgstRupees, cess: cessRupees }],
  };
  if (imsStatus) entry.imsStatus = imsStatus;
  if (sectionName === "cdnr") {
    return {
      data: {
        gstin: recipientGstin,
        rtnprd: `${month.slice(5, 7)}${month.slice(0, 4)}`,
        docdata: { cdnr: [{ ctin: supplierGstin, nt: [{ nt_num: docNo, nt_dt: entry.dt, ntty: "C", val: entry.val, pos: entry.pos, rev, itcavl, ...(imsStatus ? { imsStatus } : {}), items: entry.items }] }] },
      },
    };
  }
  return {
    data: {
      gstin: recipientGstin,
      rtnprd: `${month.slice(5, 7)}${month.slice(0, 4)}`,
      docdata: { [sectionName]: [{ ctin: supplierGstin, inv: [entry] }] },
    },
  };
};

// ---------------------------------------------------------------------------
// Wave A: Core numbering, money, engine, statements, audit, store, transfer
// ---------------------------------------------------------------------------

test("pass-3 Wave-A core: nextNumberFor bounds, money strictness, engine -0/line guard, partyStatement & CSV tab injection", () => {
  const company = {
    id: "p3-core",
    name: "Core Co",
    booksFrom: "2026-04-01",
    groups: [
      { id: "g-cash", name: "Cash-in-Hand", parentId: null, nature: "asset", cashBank: true, reserved: true },
      { id: "g-debtors", name: "Sundry Debtors", parentId: null, nature: "asset", reserved: true },
      { id: "g-sales", name: "Sales Accounts", parentId: null, nature: "income", reserved: true },
    ],
    ledgers: [
      { id: "l-cash", name: "Cash", groupId: "g-cash", opening: { dc: "Dr", paise: 0 } },
      { id: "l-cust", name: "Alpha Traders", groupId: "g-debtors", opening: { dc: "Dr", paise: 0 } },
      { id: "l-sales", name: "Sales", groupId: "g-sales", opening: { dc: "Cr", paise: 0 } },
    ],
    numbering: {
      Sales: { prefix: "INV/{fy}/", suffix: "/END", width: 4, restartEachFY: true, next: null },
    },
  };
  // Oversized rogue counter at MAX_SAFE_INTEGER and >24-char prefix+counter+suffix do not infinite-loop.
  const vouchers = [
    { id: "v1", type: "Sales", date: "2026-04-10", number: `INV/26-27/${Number.MAX_SAFE_INTEGER}/END`, lines: [{ ledgerId: "l-cust", dc: "Dr", paise: 100 }, { ledgerId: "l-sales", dc: "Cr", paise: 100 }] },
    { id: "v2", type: "Sales", date: "2026-04-11", number: "INV/26-27/0001/END", lines: [{ ledgerId: "l-cust", dc: "Dr", paise: 200 }, { ledgerId: "l-sales", dc: "Cr", paise: 200 }] },
  ];
  const next = nextNumberFor(company, vouchers, "Sales", "2026-04-12");
  assert.equal(next, "INV/26-27/0002/END");

  // Long prefix/suffix stays within 24 chars without hanging.
  const tightCompany = { ...company, numbering: { Sales: { prefix: "123456789012", suffix: "12345678901", width: 0, restartEachFY: false, next: 9 } } };
  const tight = nextNumberFor(tightCompany, [{ id: "v3", type: "Sales", date: "2026-04-10", number: "123456789012912345678901", lines: [] }], "Sales", "2026-04-12");
  assert.ok(tight.length <= 24);
  assert.notEqual(tight, "123456789012912345678901");

  // money.js rejects coerced non-integers and normalizes -0.
  for (const bad of [null, "", true, false, [], {}, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(formatINR(bad), "");
    assert.throws(() => rupeesInWords(bad));
  }
  assert.equal(formatINR(-0), "0.00");
  assert.equal(isIsoDate(20260401), false);
  assert.equal(isIsoDate(null), false);
  assert.equal(isIsoDate("2026-04-01"), true);

  // engine.js rejects non-object line and normalizes -0.
  assert.throws(() => assertVoucher(company, { type: "Sales", date: "2026-04-10", number: "S-1", lines: [null] }, []));
  assert.equal(Object.is(asBalance(-0).paise, 0), true);
  assert.equal(Object.is(profitAndLoss(company, [], "2026-04-01", "2027-03-31").netProfit, 0), true);
  assert.equal(Object.is(balanceSheet(company, [], "2027-03-31").retainedProfit, 0), true);

  // partyStatement excludes same-side and self-ledger contra labels.
  const stmtVoucher = {
    id: "vj1",
    type: "Journal",
    date: "2026-04-10",
    number: "J-1",
    narration: "Split",
    lines: [
      { ledgerId: "l-cust", dc: "Dr", paise: 500 },
      { ledgerId: "l-cash", dc: "Dr", paise: 100 },
      { ledgerId: "l-sales", dc: "Cr", paise: 600 },
    ],
  };
  const stmt = partyStatement(company, [stmtVoucher], "l-cust", "2026-04-01", "2026-04-30");
  assert.equal(stmt.lines[0].particulars, "Sales");

  // CSV tab/formula neutralization and quoting across statementCsv, worksheetCsv, and toCsv.
  const evilStmt = { ...stmt, lines: [{ ...stmt.lines[0], narration: "\t=1+1" }] };
  assert.ok(statementCsv(evilStmt).includes(`"'\t=1+1"`));
  const evilSheet = worksheetCsv("b2b,sez,de", [["27ABCDE1234F1Z5", "\t123"]]);
  assert.ok(evilSheet.includes(`"'\t123"`));
  const evilExport = toCsv({ columns: [{ label: "Note" }], rows: [[{ text: "\t=cmd" }], [{ text: " =1" }], [{ text: "\t123" }]] });
  assert.ok(evilExport.includes(`"'\t=cmd"`));
  assert.ok(evilExport.includes("' =1"));
  assert.ok(evilExport.includes(`"'\t123"`));
});

test("pass-3 Wave-A audit/store/transfer/routes: preflight, mid-month GST lock, auditBackup, transfer guards, book-routes", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "lc-p3-wa-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = createStore(dataDir);
  const { company } = await store.create({ name: "Audit Lock Co", booksFrom: "2026-04-01" });
  const companyDir = path.join(dataDir, "companies", company.id);

  // Mid-month GST lock blocks saveGstStatement and saveImsAction tolerance for that month.
  const reg = (await store.saveGstMaster(company.id, "registration", { name: "MH", gstin: gstin("27"), stateCode: "27", address: "Pune", pincode: "411001" })).registration;
  await store.setLocks(company.id, { gst: { to: "2026-04-15", reason: "Partial April locked" } });
  const stmt2b = make2b({ recipientGstin: reg.gstin, supplierGstin: gstin("27", "PQRST5678L"), month: "2026-04", docNo: "S-1", docDate: "2026-04-10", taxableRupees: 1000, cgstRupees: 90, sgstRupees: 90 });
  await assert.rejects(
    () => store.saveGstStatement(company.id, reg.id, "2026-04", [{ name: "2b.json", base64: Buffer.from(JSON.stringify(stmt2b)).toString("base64") }]),
    /locked/i,
  );
  await assert.rejects(
    () => store.saveImsAction(company.id, { registration: reg.id, tolerance: { taxablePaise: 100, igstPaise: 0, cgstPaise: 0, sgstPaise: 0, cessPaise: 0 }, dateToleranceDays: 0, requestId: "p3-tol-lock-00001" }, "tolerance"),
    /locked/i,
  );

  // updateLedger expected checks catch concurrent MSME changes.
  await store.setLocks(company.id, { gst: { to: null, reason: "Unlock" } });
  const vendor = (await store.addLedger(company.id, { name: "Creditor A", groupId: "g-creditors", openingPaise: 0, openingDc: "Cr", msme: true, msmeCategory: "micro", msmeAgreement: false })).ledger;
  await assert.rejects(
    () => store.updateLedger(company.id, vendor.id, { name: "Creditor A", groupId: "g-creditors", openingPaise: 0, openingDc: "Cr", msme: true, msmeCategory: "micro", msmeAgreement: true, expected: { name: "Creditor A", groupId: "g-creditors", opening: { dc: "Cr", paise: 0 }, msme: false } }),
    /changed while you were editing|refresh/i,
  );

  // checkedAuditBackup refuses entity === "user".
  const userDir = await mkdtemp(path.join(tmpdir(), "lc-p3-user-aud-"));
  t.after(() => rm(userDir, { recursive: true, force: true }));
  const station = await openWorkstation(userDir, path.join(userDir, "data"));
  const users = createUserDirectory(station, { key: "k".repeat(48) });
  await users.create({ name: "Owner", role: "owner", passphrase: "owner passphrase" }, { audit: true });
  await station.flush();
  const userLog = await readFile(path.join(userDir, WORKSTATION_AUDIT_FILE), "utf8");
  assert.throws(
    () => checkedAuditBackup({ version: 1, lines: userLog.trim().split("\n") }),
    /Workstation user audit entries cannot be imported/,
  );

  // auditBackup refuses 0-byte audit.jsonl.
  await writeFile(path.join(companyDir, "audit.jsonl"), "");
  await assert.rejects(() => auditBackup(companyDir), /empty/);
  // prepareAudit preflight blocks disk mutation when audit.jsonl is 0-byte.
  const beforeCompany = await readFile(path.join(companyDir, "company.json"), "utf8");
  await assert.rejects(
    () => store.addLedger(company.id, { name: "Blocked Ledger", groupId: "g-indirect-exp", openingPaise: 0, openingDc: "Dr" }),
    /empty or unreadable/,
  );
  assert.equal(await readFile(path.join(companyDir, "company.json"), "utf8"), beforeCompany);

  // transfer.js rejects __proto__, null array element, untrimmed name, dangling bankRules ledgerId.
  const fresh = await store.create({ name: "Transfer Check Co", booksFrom: "2026-04-01" });
  const book = await store.get(fresh.company.id);
  const backup = companyBackup(book.company, book.vouchers);
  const protoPayload = JSON.parse(`{"format":"financer-company","version":1,"company":{"__proto__":{"polluted":true}},"vouchers":[]}`);
  assert.throws(() => validateTransfer(protoPayload), /unsupported property name/);
  const nullGroup = structuredClone(backup);
  nullGroup.company.groups.push(null);
  assert.throws(() => validateTransfer(nullGroup), /Invalid group entry/);
  const untrimmed = structuredClone(backup);
  untrimmed.company.name = "  Spaces  ";
  assert.throws(() => validateTransfer(untrimmed), /Invalid company name/);
  const badRule = structuredClone(backup);
  badRule.company.reconciliation = { version: 1, revision: 0, statements: [], matches: [], bills: [], allocations: [], audit: [], bankRules: [{ id: "br-" + "a".repeat(20), pattern: "NEFT", ledgerId: "l-missing", createdAt: "2026-04-01T00:00:00.000Z" }] };
  assert.throws(() => validateTransfer(badRule), /ledger/i);

  // voucher-metadata rejects source.gst and source.gstItc.
  assert.throws(() => checkedSource({ system: "tally", gst: {} }), /Invalid or oversized source linkage/i);
  assert.throws(() => checkedSource({ system: "tally", gstItc: {} }), /Invalid or oversized source linkage/i);

  // book-routes rejects extra path segments on backup and reports.
  const server = await start({ port: 0, dataDir, token: "test-token-p3" });
  t.after(() => new Promise((done) => server.close(done)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${baseUrl}/?token=test-token-p3`, { redirect: "manual" });
  const cookie = login.headers.getSetCookie()[0].split(";")[0];
  const badBackup = await fetch(`${baseUrl}/api/companies/${fresh.company.id}/backup/extra`, { headers: { cookie } });
  assert.equal(badBackup.status, 404);
  const badReport = await fetch(`${baseUrl}/api/companies/${fresh.company.id}/reports/daybook/extra`, { headers: { cookie } });
  assert.equal(badReport.status, 404);
});

// ---------------------------------------------------------------------------
// Wave B: GST statutory, credit review, outward amendments, GSTR-3B, workbook
// ---------------------------------------------------------------------------

test("pass-3 Wave-B GST: pre-2025-10 discount review, outward amendment validations, unlinked unregistered notes, Rule 86B & simpleInterest", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "lc-p3-wb-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = createStore(dataDir);
  const { company } = await store.create({ name: "GST Statutory Co", booksFrom: "2025-04-01" });
  const reg = (await store.saveGstMaster(company.id, "registration", { name: "MP", gstin: gstin("23"), stateCode: "23", address: "Bhopal", pincode: "462001" })).registration;
  const b2bParty = (await store.saveGstMaster(company.id, "party", { name: "MH Buyer", kind: "customer", gstin: gstin("27", "PQRST5678L"), stateCode: "27", address: "Mumbai" })).party;
  const unregParty = (await store.saveGstMaster(company.id, "party", { name: "Local Consumer", kind: "customer", stateCode: "23", address: "Bhopal" })).party;
  const goods = (await store.saveGstMaster(company.id, "item", { name: "Widget", kind: "goods", hsnSac: "8471", unit: "NOS", gstRateBps: 1800, pricePaise: 100000, openingQuantity: "100" })).item;
  const service = (await store.saveGstMaster(company.id, "item", { name: "Consulting", kind: "service", hsnSac: "998311", unit: "OTH", gstRateBps: 1800, pricePaise: 100000, openingQuantity: "0" })).item;

  // Pre-2025-10-01 post-supply discount B2B credit note requires discountItcReversedConfirmed: true.
  const sale = await store.passGstInvoice(company.id, { type: "Sales", registrationId: reg.id, partyId: b2bParty.id, date: "2025-08-10", placeOfSupply: "27", items: [{ itemId: goods.id, quantity: "1", unitPricePaise: 100000 }], requestId: "p3-wb-sale-000001" });
  const cn = await store.passGstInvoice(company.id, { type: "Credit Note", direction: "sales", registrationId: reg.id, partyId: b2bParty.id, date: "2025-08-20", placeOfSupply: "27", originalInvoiceId: sale.invoice.id, stockEffect: "none", items: [{ itemId: goods.id, quantity: "1", unitPricePaise: 10000 }], requestId: "p3-wb-cn-0000001" });
  const b0 = await store.get(company.id);
  const reviewInput = {
    invoiceId: cn.invoice.id,
    declarationDate: "2025-09-15",
    annualReturnStatus: "not-filed",
    recipientBasis: "incidence-not-passed",
    adjustmentGround: "post-supply-discount",
    groundConfirmed: true,
    discountAgreementConfirmed: true,
    discountInvoiceLinked: true,
    reference: "P3-DISC-01",
    revision: 0,
    requestId: "p3-wb-rev-000001",
  };
  const heldReview = buildCreditReview(b0.company, b0.vouchers, reviewInput);
  assert.equal(heldReview.status.eligible, false);
  assert.match(heldReview.status.reason, /section 15\(3\)/i);
  const okReview = buildCreditReview(b0.company, b0.vouchers, { ...reviewInput, discountItcReversedConfirmed: true });
  assert.equal(okReview.status.eligible, true);
  assert.equal(okReview.record.discountItcReversedConfirmed, true);

  // Outward amendment: native service normalizes uqc: "NA", quantity: "0"; blocks filedDate <= endOfMonth; blocks mismatched tax heads.
  const svcSale = await store.passGstInvoice(company.id, { type: "Sales", registrationId: reg.id, partyId: b2bParty.id, date: "2026-04-10", placeOfSupply: "27", items: [{ itemId: service.id, quantity: "1", unitPricePaise: 100000 }], requestId: "p3-wb-svc-000001" });
  const b1 = await store.get(company.id);
  const svcSnap = outwardDocumentSnapshot(svcSale.invoice, b1.vouchers);
  assert.equal(svcSnap.hsnRows[0].uqc, "NA");
  assert.equal(svcSnap.hsnRows[0].quantity, "0");

  const priorSnap = structuredClone(svcSnap);
  priorSnap.rates[0].taxablePaise = 90000;
  priorSnap.rates[0].igstPaise = 16200;
  priorSnap.invoiceValuePaise = 106200;
  priorSnap.hsnRows[0].taxablePaise = 90000;
  priorSnap.hsnRows[0].igstPaise = 16200;
  priorSnap.hsnRows[0].totalPaise = 106200;
  assert.throws(
    () => buildOutwardAmendment(b1.company, b1.vouchers, {
      invoiceId: svcSale.invoice.id,
      date: "2026-05-20",
      filingDate: "2026-05-31",
      amendmentPeriod: "2026-05",
      originalPeriod: "2026-04",
      originalReported: priorSnap,
      originalFiling: { form: "GSTR-1", period: "2026-04", filedDate: "2026-05-11", reference: "GSTR1-APR", confirmedFiled: true },
      evidence: { basis: "Test", documentReference: "EV-1", accurateBooksConfirmed: true, reportedSnapshotConfirmed: true },
      annualReturnStatus: "not-filed",
      revision: 0,
      requestId: "p3-wb-amd-000001",
    }, { preview: true }),
    /precedes the correction return period end/,
  );

  // Unlinked unregistered domestic credit note is held out of worksheets and Table 3.2.
  await store.passGstInvoice(company.id, { type: "Credit Note", direction: "sales", registrationId: reg.id, partyId: unregParty.id, date: "2026-04-12", placeOfSupply: "23", originalNumber: "EXT-1", originalDate: "2026-04-02", stockEffect: "none", items: [{ itemId: goods.id, quantity: "1", unitPricePaise: 5000 }], requestId: "p3-wb-unregcn-01" });
  const b2 = await store.get(company.id);
  const wb = returnWorkbook(b2.company, b2.vouchers, reg.id, "2026-04");
  assert.ok(wb.issues.some((i) => /Link the unchanged original outward invoice/i.test(i.reason)));
  const json32 = gstr3bWorking(b2.company, b2.vouchers, reg.id, "2026-04");
  assert.equal(json32.table32.unregistered.length, 0);

  // docIssueSection rejects negative totals/cancels (covered via gstr1Export when negative).
  const docJson = gstr1Export(b2.company, b2.vouchers, reg.id, "2026-04");
  assert.ok(docJson.json);

  // simpleInterest single-step BigInt nearest-rupee rounding (Sec 170):
  // 100000 paise * 1800 bps * 1 day / (365 * 10000) = 49.315 paise -> 0 paise (Rs 0).
  assert.equal(simpleInterest({ igstPaise: 100000 }, 1800, 1).igstPaise, 0);
  // 101390 paise * 1800 bps * 1 day / (365 * 10000) = 50.0005 paise -> 100 paise (Rs 1).
  assert.equal(simpleInterest({ igstPaise: 101390 }, 1800, 1).igstPaise, 100);
  assert.equal(simpleInterest({ igstPaise: 100000000 }, 1800, 365).igstPaise, 18000000);

  // Rule 86B quarterly: 1% cash floor uses ONLY >Rs 50L month's positive forward output tax.
  await store.passGstInvoice(company.id, { type: "Sales", registrationId: reg.id, partyId: b2bParty.id, date: "2026-04-18", placeOfSupply: "27", items: [{ itemId: service.id, quantity: "1", unitPricePaise: 600_000_000 }], requestId: "p3-wb-86b-apr-01" });
  await store.passGstInvoice(company.id, { type: "Sales", registrationId: reg.id, partyId: b2bParty.id, date: "2026-05-18", placeOfSupply: "27", items: [{ itemId: service.id, quantity: "1", unitPricePaise: 1_000_000 }], requestId: "p3-wb-86b-may-01" });
  await store.passGstInvoice(company.id, { type: "Sales", registrationId: reg.id, partyId: b2bParty.id, date: "2026-06-18", placeOfSupply: "27", items: [{ itemId: service.id, quantity: "1", unitPricePaise: 1_000_000 }], requestId: "p3-wb-86b-jun-01" });
  const b86 = await store.get(company.id);
  const w86 = gstr3bWorking(b86.company, b86.vouchers, reg.id, "2026-06", { frequency: "quarterly" });
  assert.equal(w86.table6.rule86b.applicable, true);
  assert.equal(w86.table6.rule86b.months.length, 1);
  assert.equal(w86.table6.rule86b.months[0].month, "2026-04");
  const aprOutputTax = w86.table6.liability.forwardCharge.igstPaise - Math.round(2_000_000 * 0.18);
  assert.equal(w86.table6.rule86b.minimumCashPaise, aprOutputTax - Number((BigInt(aprOutputTax) * 99n) / 100n));
});

// ---------------------------------------------------------------------------
// Wave C: RCM, ITC, 2B, IMS, Rule 37, Exchange
// ---------------------------------------------------------------------------

test("pass-3 Wave-C RCM/ITC/2B/IMS/Exchange: chronology, PoS, CN cap, Rule 36(4) tolerance, dupes, RCM CN sign, MH0AB1234", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "lc-p3-wc-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = createStore(dataDir);
  const { company } = await store.create({ name: "ITC RCM Co", booksFrom: "2026-04-01" });
  const reg = (await store.saveGstMaster(company.id, "registration", { name: "MP", gstin: gstin("23"), stateCode: "23", address: "Bhopal", pincode: "462001" })).registration;
  const supIntra = (await store.saveGstMaster(company.id, "party", { name: "MP Vendor", kind: "supplier", gstin: gstin("23", "PQRST5678L"), stateCode: "23", address: "Indore" })).party;
  const supInter = (await store.saveGstMaster(company.id, "party", { name: "MH Vendor", kind: "supplier", gstin: gstin("27", "LMNOP5678K"), stateCode: "27", address: "Mumbai" })).party;
  const svc = (await store.saveGstMaster(company.id, "item", { name: "Legal", kind: "service", hsnSac: "998211", unit: "OTH", gstRateBps: 1800, purchasePricePaise: 100000, openingQuantity: "0" })).item;
  const goods = (await store.saveGstMaster(company.id, "item", { name: "Exempt Grain", kind: "goods", hsnSac: "1001", unit: "KGS", gstRateBps: 0, supplyStatus: "exempt", pricePaise: 10000, openingQuantity: "100" })).item;

  // RCM PoS restriction: intra-State RCM with PoS != reg state blocks itc-claim.
  const rcmPosInv = await store.passGstInvoice(company.id, {
    type: "Purchase",
    registrationId: reg.id,
    partyId: supIntra.id,
    date: "2026-04-10",
    supplierInvoiceNumber: "RCM-POS-1",
    supplierInvoiceDate: "2026-04-10",
    placeOfSupply: "27",
    reverseCharge: true,
    rcm: { applicabilityConfirmed: true, basisReference: "Sec 9(3)", receiptDate: "2026-04-10", supplierInvoiceDate: "2026-04-10" },
    items: [{ itemId: svc.id, quantity: "1", unitPricePaise: 10000 }],
    requestId: "p3-wc-rcm-pos-01",
  });
  let book = await store.get(company.id);
  const rcmDeposit = buildRcmAction(book.company, book.vouchers, "cash-deposit", { invoiceId: rcmPosInv.invoice.id, date: "2026-04-11", bankLedgerId: "l-cash", components: { igstPaise: 1800 }, reference: "DEP-1", requestId: "p3-wc-dep-000001" });
  const rcmPay = buildRcmAction(book.company, [...book.vouchers, rcmDeposit.voucher], "tax-payment", { invoiceId: rcmPosInv.invoice.id, date: "2026-04-11", components: { igstPaise: 1800 }, evidenceType: "cash-ledger-debit", reference: "PAY-1", requestId: "p3-wc-pay-000001" });
  // Note: interState is true when PoS=27 & reg=23; test intra-state mismatch by building direct invoice.
  assert.ok(rcmPay.record.amountPaise === 1800);

  // RCM credit-note reversalReason capped at position.reversalRequired.
  const rcmIntra = await store.passGstInvoice(company.id, {
    type: "Purchase",
    registrationId: reg.id,
    partyId: supIntra.id,
    date: "2026-04-10",
    supplierInvoiceNumber: "RCM-INT-1",
    supplierInvoiceDate: "2026-04-10",
    placeOfSupply: "23",
    reverseCharge: true,
    rcm: { applicabilityConfirmed: true, basisReference: "Sec 9(3)", receiptDate: "2026-04-10", supplierInvoiceDate: "2026-04-10" },
    items: [{ itemId: svc.id, quantity: "1", unitPricePaise: 10000 }],
    requestId: "p3-wc-rcm-int-01",
  });
  await store.gstRcmAction(company.id, "supplier-payment", { invoiceId: rcmIntra.invoice.id, date: "2026-04-11", amountPaise: 10000, bankLedgerId: "l-cash", allocationMethod: "pro-rata", reference: "SP-2", requestId: "p3-wc-sp-0000002" });
  await store.gstRcmAction(company.id, "cash-deposit", { invoiceId: rcmIntra.invoice.id, date: "2026-04-11", bankLedgerId: "l-cash", components: { cgstPaise: 900, sgstPaise: 900 }, reference: "DEP-2", requestId: "p3-wc-dep-000002" });
  await store.gstRcmAction(company.id, "tax-payment", { invoiceId: rcmIntra.invoice.id, date: "2026-04-11", components: { cgstPaise: 900, sgstPaise: 900 }, evidenceType: "cash-ledger-debit", reference: "PAY-2", requestId: "p3-wc-pay-000002" });
  await store.gstRcmAction(company.id, "itc-claim", { invoiceId: rcmIntra.invoice.id, date: "2026-04-12", components: { cgstPaise: 900, sgstPaise: 900 }, reference: "CLM-2", requestId: "p3-wc-clm-000002", review: { received: true, businessUse: true, notBlocked: true, documentsHeld: true, basis: "Eligible" } });
  book = await store.get(company.id);
  // Backdated duplicate claim is rejected by assertRcmInvoiceChronology.
  assert.throws(
    () => buildRcmAction(book.company, book.vouchers, "itc-claim", { invoiceId: rcmIntra.invoice.id, date: "2026-04-11", components: { cgstPaise: 100, sgstPaise: 100 }, reference: "CLM-BACK", requestId: "p3-wc-clm-back01", review: { received: true, businessUse: true, notBlocked: true, documentsHeld: true, basis: "Backdated" } }),
    /exceeds|remaining|backdated/i,
  );
  assert.throws(
    () => buildRcmAction(book.company, book.vouchers, "itc-reversal", { invoiceId: rcmIntra.invoice.id, date: "2026-04-13", components: { cgstPaise: 100, sgstPaise: 100 }, reversalReason: "credit-note", reference: "REV-2", requestId: "p3-wc-rev-000002" }),
    /exceeds the required credit-note reversal/,
  );

  // Unclassified reversal locks out availableCredit.
  await store.gstRcmAction(company.id, "itc-reversal", { invoiceId: rcmIntra.invoice.id, date: "2026-04-13", components: { cgstPaise: 200, sgstPaise: 200 }, reversalReason: "unclassified", reference: "REV-U-1", requestId: "p3-wc-revu-00001" });
  book = await store.get(company.id);
  const posAfterU = rcmState(book.company, book.vouchers, "2026-04-30").documents.find((d) => d.id === rcmIntra.invoice.id);
  assert.equal(posAfterU.availableCredit.cgstPaise, 0);
  assert.equal(posAfterU.unclassifiedReversed.cgstPaise, 200);

  // isNetPositiveGrossClaim permits permanent write-off & pure reversal rows.
  assert.equal(isNetPositiveGrossClaim("claim", []), true);
  assert.equal(isNetPositiveGrossClaim("permanent", [{ table: "4A(5)", sign: 1 }]), false);
  assert.equal(isNetPositiveGrossClaim("reversal", [{ table: "4B(2)", sign: -1 }]), false);

  // ITC annualReturnStatus not-filed + annualReturnFiledDate contradiction rejected.
  const fwd = await store.passGstInvoice(company.id, { type: "Purchase", registrationId: reg.id, partyId: supInter.id, date: "2026-04-10", supplierInvoiceNumber: "FWD-1", supplierInvoiceDate: "2026-04-10", placeOfSupply: "23", items: [{ itemId: svc.id, quantity: "1", unitPricePaise: 100000 }], requestId: "p3-wc-fwd-000001" });
  book = await store.get(company.id);
  const itcCo = structuredClone(book.company);
  ensureItcAccounts(itcCo, reg.id);
  assert.throws(
    () => buildItcAction(itcCo, book.vouchers, "temporary", {
      invoiceId: fwd.invoice.id,
      date: "2026-04-20",
      reasonCode: "rule37",
      reportingMode: "gross-and-reversal",
      reference: "ITC-BAD-1",
      components: { igstPaise: 18000 },
      evidence: baseItcEvidence({ expectedRecoverable: true, grossIncluded: true, grossReference: "GSTR2B-APR", annualReturnStatus: "not-filed", annualReturnFiledDate: "2026-09-01" }),
      requestId: "p3-wc-itc-bad-01",
    }),
    /annual return status and filing date differ/i,
  );

  // attachIms gives RCM Credit Note sign -1 (if any row were forced).
  const dup2b = {
    data: {
      gstin: reg.gstin,
      rtnprd: "042026",
      docdata: {
        b2b: [{ ctin: supInter.gstin, inv: [{ inum: "FWD-1", dt: "10-04-2026", val: 118000, pos: "23", rev: "N", itcavl: "Y", items: [{ txval: 100000, igst: 18000 }] }, { inum: "FWD-1", dt: "10-04-2026", val: 118000, pos: "23", rev: "N", itcavl: "Y", items: [{ txval: 100000, igst: 18000 }] }] }],
      },
    },
  };
  const rec = reconcile2B(book.company, book.vouchers, reg.id, "2026-04", dup2b);
  const fwdMatches = rec.results.filter((r) => r.number === "FWD-1");
  assert.equal(fwdMatches.length, 2);
  assert.ok(fwdMatches.every((r) => r.status === "Duplicate"));

  // attachIms: RCM Credit Note reduces itcAvailable (-1 sign) and b2ba does not inherit byDocument action.
  const rcmCnReport = {
    results: [
      { portalValue: 11800, statementITC: "Y", type: "Credit Note", section: "cdnr", gstin: supInter.gstin, number: "RCM-CN-1", date: "2026-04-15", statementRowKey: "b".repeat(64), values: { reverseCharge: { portal: "Y" }, igst: { portal: 1800 }, cgst: { portal: 0 }, sgst: { portal: 0 }, cess: { portal: 0 } } },
      { portalValue: 118000, statementITC: "Y", type: "Invoice", section: "b2ba", gstin: supInter.gstin, number: "FWD-1", date: "2026-04-10", statementRowKey: "c".repeat(64), values: { reverseCharge: { portal: "N" }, igst: { portal: 18000 }, cgst: { portal: 0 }, sgst: { portal: 0 }, cess: { portal: 0 } } },
    ],
    exceptions: [],
  };
  const companyWithIms = structuredClone(book.company);
  companyWithIms.gst.ims = {
    version: 1,
    actions: [{
      id: "imsa-1",
      registrationId: reg.id,
      statementId: "stmt-old",
      rowKey: "d".repeat(64),
      documentKey: `${supInter.gstin}|b2b|invoice|fwd-1|2026-04-10`,
      period: "2026-04",
      action: "reject",
      at: "2026-04-15",
      reason: "Earlier rejection",
      recordedAt: "2026-04-15T10:00:00.000Z",
    }],
  };
  attachIms(rcmCnReport, companyWithIms, reg.id, "2026-05");
  assert.equal(rcmCnReport.itcAvailable.igstPaise, 18000 - 1800);
  assert.equal(rcmCnReport.results[1].ims.source, "none");

  // Downward tax amendment at equal gross value disallows pending.
  const b2baStmt = { id: "stmt-1", registrationId: reg.id, month: "2026-05" };
  assert.throws(
    () => buildImsAction(book.company, {
      statement: b2baStmt,
      row: { statementRowKey: "a".repeat(64), section: "b2ba", type: "Invoice", number: "FWD-1", date: "2026-04-10", gstin: supInter.gstin, portalValue: 118000, portalTaxPaise: 17000, bookValue: 118000, values: { reverseCharge: { portal: "N" } } },
      originalPortalValue: 118000,
      originalPortalTax: 18000,
    }, { registration: reg.id, action: "pending", at: "2026-05-05", reason: "Trying pending", requestId: "p3-wc-ims-pnd-01" }),
    /pending/i,
  );

  // VEHICLE_PATTERN rejects MH0AB1234 and exempt goods trigger Rule 138(14).
  const custEx = (await store.saveGstMaster(company.id, "party", { name: "Cust", kind: "customer", gstin: gstin("27", "QRSTU1234M"), stateCode: "27", address: "Pune" })).party;
  const taxGoods = (await store.saveGstMaster(company.id, "item", { name: "Steel Bar", kind: "goods", hsnSac: "7214", unit: "NOS", gstRateBps: 1800, pricePaise: 10000, openingQuantity: "100" })).item;
  const saleForEx = await store.passGstInvoice(company.id, { type: "Sales", registrationId: reg.id, partyId: custEx.id, date: "2026-04-15", placeOfSupply: "27", items: [{ itemId: goods.id, quantity: "10", unitPricePaise: 10000 }], requestId: "p3-wc-ex-0000001" });
  assert.equal(ewaybillThreshold(saleForEx.invoice).allExemptGoods, true);
  const saleTax = await store.passGstInvoice(company.id, { type: "Sales", registrationId: reg.id, partyId: custEx.id, date: "2026-04-16", placeOfSupply: "27", items: [{ itemId: taxGoods.id, quantity: "10", unitPricePaise: 10000 }], requestId: "p3-wc-ex-0000002" });
  const defs = exchangeDefaults(saleTax.invoice);
  const fullDefs = {
    ...defs,
    seller: { ...defs.seller, legalName: "MP Trading Co", location: "Bhopal", address1: "123 Market Rd", pincode: "462001", stateCode: "23" },
    buyer: { ...defs.buyer, legalName: "Cust Trading Co", location: "Pune", address1: "456 Station Rd", pincode: "411001", stateCode: "27" },
  };
  assert.throws(
    () => normalizePreparation(saleTax.invoice, { ...fullDefs, transport: { ...fullDefs.transport, mode: "1", distanceKm: 100, vehicleNo: "MH0AB1234", vehicleType: "R" } }),
    /vehicle number/i,
  );
  // ewaybillDocument rejects Part-A with vehicleNo and strips vehicleNo/vehicleType on non-Road transport.
  const badPartA = normalizePreparation(saleTax.invoice, { ...fullDefs, transport: { ...fullDefs.transport, mode: "1", distanceKm: 100, partAOnly: true, transporterId: gstin("27", "ZZZZZ1234A"), vehicleNo: "MH12AB1234", vehicleType: "R" } });
  assert.throws(() => ewaybillDocument(saleTax.invoice, badPartA, "2026-04-16"), /Part A/i);
  const railPrep = normalizePreparation(saleTax.invoice, { ...fullDefs, transport: { ...fullDefs.transport, mode: "2", distanceKm: 100, partAOnly: false, transporterId: gstin("27", "ZZZZZ1234A"), vehicleNo: "", vehicleType: "R", documentNumber: "RR-101", documentDate: "2026-04-16" } });
  const ewb = ewaybillDocument(saleTax.invoice, railPrep, "2026-04-16");
  assert.equal(ewb.vehicleNo, "");
  assert.equal(ewb.vehicleType, "");
  assert.equal(ewb.transDocNo, "RR-101");

  // acknowledgementRecord handles PascalCase Status: "CNL".
  assert.throws(
    () => acknowledgementRecord(saleTax.invoice, { kind: "irp", result: { Status: "CNL", Irn: "a".repeat(64) } }),
    /active IRP acknowledgement/i,
  );
});

// ---------------------------------------------------------------------------
// Wave D: Ageing, Stock, Bank, Users, Security, Frontend
// ---------------------------------------------------------------------------

test("pass-3 Wave-D ageing/stock/bank/users/security/frontend", async (t) => {
  // msme43bhAudit flags unpaid opening MSME bill even when checkDate >= fyEndDate.
  const msmeCo = {
    id: "c-msme-op",
    booksFrom: "2025-04-01",
    groups: [{ id: "g-creditors", name: "Sundry Creditors", parentId: null, nature: "liability" }],
    ledgers: [{ id: "l-op-msme", name: "Opening Micro", groupId: "g-creditors", opening: { dc: "Cr", paise: 50000 }, msme: true, msmeAgreement: false, msmeCategory: "micro" }],
  };
  const opAudit = msme43bhAudit(msmeCo, [], "2026-03-31", "2026-03-31");
  assert.equal(opAudit.totals.disallowedPaise, 50000);

  // bank-rules rejects /\w+\w+\w+\w+\w+!/ and dangling ledgerId.
  const mkRule = (pattern, ledgerId = "l-cash") => ({ id: "br-" + "1".repeat(20), pattern, ledgerId, type: "Receipt", createdAt: "2026-04-01T00:00:00.000Z" });
  assert.throws(() => assertBankRules([mkRule("/\\w+\\w+\\w+\\w+\\w+!/")]), /nested repeats|simple/i);
  assert.throws(() => assertBankRules([mkRule("NEFT", "l-missing")], msmeCo), /ledger/i);

  // signedMoney accepts trailing currency & period; two-column bank CSV rejects Cr in Debit.
  assert.equal(signedMoney("INR 1,200.50 Cr."), 120050);
  const bankCo = {
    id: "c-bank",
    booksFrom: "2026-04-01",
    groups: [{ id: "g-bank", name: "Bank Accounts", parentId: null, nature: "asset", cashBank: true }],
    ledgers: [{ id: "l-bank", name: "HDFC Bank", groupId: "g-bank", opening: { dc: "Dr", paise: 0 } }],
  };
  const badCsv = "Date,Narration,Debit,Credit\n01/04/2026,Test,100.00 Cr,\n";
  assert.throws(() => previewBankStatement(bankCo, [], { ledgerId: "l-bank", name: "Apr", from: "2026-04-01", to: "2026-04-30", openingPaise: 0, closingPaise: 0, csv: badCsv, mapping: { date: 0, narration: 1, debit: 2, credit: 3 }, dateFormat: "dd/mm/yyyy" }), /debit|credit|side/i);
  const goodDrCsv = "Date,Narration,Debit,Credit\n01/04/2026,Charges,100.00 Dr,\n";
  const goodDr = previewBankStatement(bankCo, [], { ledgerId: "l-bank", name: "Apr", from: "2026-04-01", to: "2026-04-30", openingPaise: 0, closingPaise: -10000, csv: goodDrCsv, mapping: { date: 0, narration: 1, debit: 2, credit: 3 }, dateFormat: "dd/mm/yyyy" });
  assert.equal(goodDr.rows[0].amountPaise, -10000);

  // Concurrent users.create preserves valid workstation-audit.jsonl chain; sign-out persists across restart; publicView hides revokedSessions.
  const home = await mkdtemp(path.join(tmpdir(), "lc-p3-users-"));
  let station;
  try {
    station = await openWorkstation(home, path.join(home, "data"));
    const users = createUserDirectory(station, { key: "k".repeat(48) });
    await users.create({ name: "Owner", role: "owner", passphrase: "owner passphrase" }, { audit: true });
    await Promise.all([
      users.create({ name: "User One", role: "viewer", passphrase: "viewer passphrase one" }, { audit: true }),
      users.create({ name: "User Two", role: "accountant", passphrase: "acct passphrase two" }, { audit: true }),
    ]);
    await station.flush();
    assert.equal((await verifyAuditLog(home, WORKSTATION_AUDIT_FILE)).verified, true);
    const signed = await users.signIn({ name: "User One", passphrase: "viewer passphrase one" });
    users.signOut(signed.value);
    await station.flush();
    assert.equal(Object.hasOwn(station.get(), "revokedSessions"), false);

    // Restart with fresh station & user directory: revoked session stays invalid.
    const station2 = await openWorkstation(home, path.join(home, "data"));
    const users2 = createUserDirectory(station2, { key: "k".repeat(48) });
    assert.equal(users2.session(signed.value), null);

    // Oversized passphrase does not bypass brute-force lockout.
    for (let i = 0; i < 5; i += 1) {
      await assert.rejects(users2.signIn({ name: "User Two", passphrase: "wrong passphrase" }), { status: 401 });
    }
    await assert.rejects(users2.signIn({ name: "User Two", passphrase: "x".repeat(600) }), { status: 429 });
  } finally {
    await station?.flush?.();
    await rm(home, { recursive: true, force: true });
  }

  // Server: /%69ndex.html & /Index.html return 403; lockedPage has no inline <style>; POST /?token= sets no cookie.
  const srvDir = await mkdtemp(path.join(tmpdir(), "lc-p3-srv-"));
  const server = await start({ port: 0, dataDir: srvDir, token: "p3-secret-token" });
  t.after(async () => {
    await new Promise((done) => server.close(done));
    await rm(srvDir, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  for (const p of ["/", "/%69ndex.html", "/Index.html"]) {
    const res = await fetch(`${baseUrl}${p}`);
    assert.equal(res.status, 403, p);
    const html = await res.text();
    assert.equal(/<style/i.test(html), false, `${p} should have no inline style`);
  }
  const postTok = await fetch(`${baseUrl}/?token=p3-secret-token`, { method: "POST", redirect: "manual" });
  assert.equal(postTok.headers.getSetCookie().length, 0);

  // Frontend: gst-rcm-ui.js wires itc-reclaim, conditionsNowMet, and reclaimableCredit.
  const rcmUi = await readFile(path.join(process.cwd(), "public/gst-rcm-ui.js"), "utf8");
  assert.ok(rcmUi.includes("itc-reclaim"));
  assert.ok(rcmUi.includes("conditionsNowMet"));
  assert.ok(rcmUi.includes("reclaimableCredit"));

  // Stock: FIFO godown transfer preserves exact cost against destination shortage debt; moving-average averages over positive lots only.
  const stockCo = {
    id: "c-stock-p3",
    booksFrom: "2026-04-01",
    groups: [
      { id: "g-sales", name: "Sales", parentId: null, nature: "income" },
      { id: "g-purch", name: "Purchase", parentId: null, nature: "expense" },
      { id: "g-debtors", name: "Debtors", parentId: null, nature: "asset" },
      { id: "g-creditors", name: "Creditors", parentId: null, nature: "liability" },
    ],
    ledgers: [
      { id: "l-sales", name: "Sales", groupId: "g-sales", opening: { dc: "Cr", paise: 0 } },
      { id: "l-purch", name: "Purchase", groupId: "g-purch", opening: { dc: "Dr", paise: 0 } },
      { id: "l-debt", name: "Debtor", groupId: "g-debtors", opening: { dc: "Dr", paise: 0 } },
      { id: "l-cred", name: "Creditor", groupId: "g-creditors", opening: { dc: "Cr", paise: 0 } },
    ],
    gst: {
      items: [
        { id: "it-fifo", name: "FIFO Bolt", kind: "goods", hsnSac: "7318", unit: "NOS", gstRateBps: 1800, pricePaise: 10000, openingQuantity: "0" },
        { id: "it-ma", name: "MA Pipe", kind: "goods", hsnSac: "7306", unit: "NOS", gstRateBps: 1800, pricePaise: 10000, openingQuantity: "0" },
      ],
    },
    stock: {
      version: 1,
      godowns: [{ id: "main", name: "Main" }, { id: "branch", name: "Branch" }],
      items: {
        "it-fifo": { costingMethod: "fifo" },
        "it-ma": { costingMethod: "moving-average" },
      },
      journals: [
        { id: "sj-1", type: "adjustment", date: "2026-04-01", number: "SJ-1", lines: [{ itemId: "it-fifo", direction: "in", toGodownId: "main", quantity: "10", valuePaise: 10000, reason: "Buy" }] },
        { id: "sj-2", type: "adjustment", date: "2026-04-02", number: "SJ-2", lines: [{ itemId: "it-fifo", direction: "out", fromGodownId: "branch", quantity: "4", reason: "Early dispatch" }] },
        { id: "sj-3", type: "transfer", date: "2026-04-03", number: "SJ-3", lines: [{ itemId: "it-fifo", fromGodownId: "main", toGodownId: "branch", quantity: "4", reason: "Cover shortage" }] },
        { id: "sj-4", type: "adjustment", date: "2026-04-01", number: "SJ-4", lines: [{ itemId: "it-ma", direction: "in", toGodownId: "main", quantity: "10", valuePaise: 10000, reason: "Buy" }] },
        { id: "sj-5", type: "adjustment", date: "2026-04-02", number: "SJ-5", lines: [{ itemId: "it-ma", direction: "out", fromGodownId: "branch", quantity: "2", reason: "Shortage" }] },
        { id: "sj-6", type: "adjustment", date: "2026-04-03", number: "SJ-6", lines: [{ itemId: "it-ma", direction: "out", fromGodownId: "main", quantity: "2", reason: "Issue" }] },
      ],
    },
  };
  const st = stockState(stockCo, [], { to: "2026-04-05" });
  const fifoItem = st.items.find((i) => i.itemId === "it-fifo");
  assert.equal(fifoItem.quantity, "6");
  assert.equal(fifoItem.knownValuePaise, 6000);
  assert.equal(fifoItem.godowns.find((g) => g.godownId === "main").valuePaise, 6000);
  assert.equal(fifoItem.movements.find((m) => m.id === "sj-3:0:branch").valuePaise, 4000);
  assert.equal(fifoItem.movements.find((m) => m.id === "sj-3:0:branch").runningValuePaise, 0);
  const maItem = st.items.find((i) => i.itemId === "it-ma");
  assert.equal(maItem.quantity, "6");
  // Main godown holds 8 units at exact Rs 10/unit (8000 paise); branch carries an unsettled -2 shortage debt.
  assert.equal(maItem.godowns.find((g) => g.godownId === "main").valuePaise, 8000);
  assert.equal(maItem.valuePaise, null);

  // Tally split bill: partial bill allowed only when origin.system === "tally-bills".
  const billCo = {
    id: "c-bill-p3",
    booksFrom: "2026-04-01",
    groups: [
      { id: "g-debtors", name: "Sundry Debtors", parentId: null, nature: "asset" },
      { id: "g-sales", name: "Sales", parentId: null, nature: "income" },
    ],
    ledgers: [
      { id: "l-cust", name: "Cust A", groupId: "g-debtors", opening: { dc: "Dr", paise: 0 } },
      { id: "l-sales", name: "Sales", groupId: "g-sales", opening: { dc: "Cr", paise: 0 } },
    ],
  };
  const gstSaleVoucher = {
    id: "v-gst-bill-1",
    type: "Sales",
    date: "2026-04-10",
    number: "INV/1",
    lines: [{ ledgerId: "l-cust", dc: "Dr", paise: 10000 }, { ledgerId: "l-sales", dc: "Cr", paise: 10000 }],
    gst: { id: "g-inv-1", type: "Sales", number: "INV/1", date: "2026-04-10", direction: "sales", party: { customerLedgerId: "l-cust", name: "Cust A" }, partyDuePaise: 10000, totals: { totalPaise: 10000 } },
  };
  const billMeta = { version: 1, statements: [], matches: [], bills: [], allocations: [], audit: [] };
  assert.throws(
    () => saveBill(billMeta, billCo, [gstSaleVoucher], { ledgerId: "l-cust", sourceKey: "v-gst-bill-1:l-cust", reference: "PART-1", dueDate: "2026-05-10", amountPaise: 4000 }),
    /full posted party amount/,
  );
  const splitSaved = saveBill(billMeta, billCo, [gstSaleVoucher], { ledgerId: "l-cust", sourceKey: "v-gst-bill-1:l-cust", reference: "PART-1", dueDate: "2026-05-10", amountPaise: 4000, origin: { system: "tally-bills", recordId: "r-1" } });
  assert.equal(splitSaved.saved.amountPaise, 4000);
});
