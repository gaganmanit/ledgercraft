// GSTR-2B month-end support: Invoice Management System (IMS) actions on statement rows,
// the ITC eligibility helper other modules read, and the rule 37 unpaid-supplier watch.
import { randomBytes } from "node:crypto";
import { openingSigned } from "./engine.js";
import { fyStart, isIsoDate, todayISO } from "./money.js";
import { gstRequestHash, invoiceValuePaise, supplierDocDate } from "./gst.js";
import { itcState, ITC_COMPONENTS } from "./gst-itc.js";
import { billReport } from "./reconciliation-bills.js";
import { balanceAt, bookEntries, partySide } from "./reconciliation-common.js";

/*
 * IMS went live on the GST portal on 14-10-2024 for documents from October 2024
 * (GSTN advisories of 03-09-2024 and 14-10-2024; GSTN IMS FAQs of 17-10-2024;
 * section 38 CGST Act as substituted by the Finance (No. 2) Act, 2024 and rule 60 as
 * amended by Notification 20/2024-Central Tax). A recipient may accept, reject or keep a
 * document pending; a document left without action is deemed accepted when GSTR-2B is
 * generated. Rejected documents do not reach the ITC-available part of GSTR-2B and
 * pending documents are deferred to a later statement, so neither is available credit.
 */
export const IMS_ACTIONS = ["accept", "reject", "pending", "no-action"];
export const IMS_SOURCES = [
  { title: "GSTN advisories on the Invoice Management System (IMS), 03-09-2024 and 14-10-2024" },
  { title: "GSTN IMS FAQ: credit already reversed or never availed, 17-10-2024", url: "https://tutorial.gst.gov.in/downloads/news/additional_faqs_ims_17_10_2024.pdf" },
];
const LABEL = { accept: "accepted", reject: "rejected", pending: "kept pending", "no-action": "left without action" };
// Portal IMS status codes as carried on downloaded rows (A, R, P, N), or the words.
const PORTAL_CODES = { A: "accept", R: "reject", P: "pending", N: "no-action", ACCEPT: "accept", ACCEPTED: "accept", REJECT: "reject", REJECTED: "reject", PENDING: "pending", "NO-ACTION": "no-action", "NO ACTION": "no-action" };
const REQUEST_ID = /^[A-Za-z0-9-]{16,80}$/;
const SHA = /^[a-f0-9]{64}$/;

export function portalImsAction(code) {
  const text = String(code ?? "").trim().toUpperCase();
  return text ? PORTAL_CODES[text] ?? null : null;
}

/**
 * Pure helper for ITC consumers (lib/gst-itc.js may call it): false when the row's IMS
 * action, recorded here or carried from the portal, is reject or pending.
 */
export function imsEligible(row) {
  const recorded = row?.ims?.action;
  const action = recorded !== undefined && recorded !== null ? recorded : portalImsAction(row?.imsStatus);
  return action !== "reject" && action !== "pending";
}

export function imsDocumentKey(row) {
  return [row.gstin, row.type, String(row.number || "").trim().toUpperCase(), fyStart(row.date)].join("|");
}

function imsLedger(company) {
  const ims = company.gst?.ims;
  if (ims === undefined) return { version: 1, actions: [] };
  if (!ims || typeof ims !== "object" || ims.version !== 1 || !Array.isArray(ims.actions)) throw new Error("Invalid IMS action history");
  return ims;
}
export function imsActions(company) { return imsLedger(company).actions; }

const historyView = record => ({ id: record.id, action: record.action, at: record.at, reason: record.reason, recordedAt: record.recordedAt, statementId: record.statementId, requestId: record.requestId, previous: record.previous });
export function imsHistory(company, rowKey) {
  return imsLedger(company).actions.filter(row => row.rowKey === rowKey).sort((a, b) => a.sequence - b.sequence).map(historyView);
}

function latestBy(actions, field) {
  const result = new Map();
  for (const row of actions) if (!result.has(row[field]) || result.get(row[field]).sequence < row.sequence) result.set(row[field], row);
  return result;
}
const HEADS = ["taxable", "igst", "cgst", "sgst", "cess"];
const bucket = () => ({ count: 0, ...Object.fromEntries(HEADS.map(head => [head + "Paise", 0])) });

/**
 * Adds `ims: {action, at, reason, source}` and `itcAvailable` to every reconciliation row and
 * `imsCounts`, `itcAvailable` and `itcExcludedByIms` to the report. A row's own statement row key
 * wins; otherwise the latest action recorded on the same supplier document is inherited.
 */
export function attachIms(report, company, registrationId, statementMonth = "") {
  const actions = imsLedger(company).actions.filter(row => row.registrationId === registrationId);
  const byRow = latestBy(actions, "rowKey"), byDocument = latestBy(actions, "documentKey");
  const counts = Object.fromEntries([...IMS_ACTIONS, "none"].map(action => [action, 0]));
  const available = bucket(), excluded = bucket();
  for (const row of report.results) {
    if (row.portalValue === undefined) {
      row.ims = { action: null, at: null, reason: "", source: "none" };
      row.itcAvailable = false;
      continue;
    }
    const statementAvailable = row.statementITC === "Y";
    const sign = row.type === "Credit Note" ? -1 : 1;
    if (row.values?.reverseCharge?.portal === "Y") {
      row.ims = { action: null, at: null, reason: "", source: "none" };
      counts.none++;
      row.itcAvailable = statementAvailable;
      if (!statementAvailable) continue;
      available.count++;
      for (const head of HEADS) available[head + "Paise"] += sign * (row.values?.[head]?.portal || 0);
      continue;
    }
    const portal = portalImsAction(row.imsStatus);
    const byRowAction = row.statementRowKey ? byRow.get(row.statementRowKey) : null;
    const isAmendment = ["b2ba", "cdnra"].includes(row.section);
    const candidateDoc = !byRowAction && !isAmendment ? byDocument.get(imsDocumentKey(row)) : null;
    const laterPortalOverrides = Boolean(candidateDoc && portal && statementMonth && candidateDoc.period && statementMonth > candidateDoc.period);
    const recorded = byRowAction || (laterPortalOverrides ? null : candidateDoc);
    if (recorded) {
      row.ims = { action: recorded.action, at: recorded.at, reason: recorded.reason, source: "recorded", recordId: recorded.id,
        ...(recorded.rowKey !== row.statementRowKey ? { inherited: true, statementId: recorded.statementId } : {}) };
    } else {
      row.ims = { action: portal, at: null, reason: "", source: portal ? "portal" : "none" };
    }
    counts[row.ims.action || "none"]++;
    if (row.type === "Credit Note" && row.ims.action === "pending") {
      row.itcAvailable = statementAvailable;
      if (Array.isArray(report.exceptions)) {
        const msg = `Credit Note ${row.number} is marked pending in GSTR-2B; credit notes cannot be kept pending on IMS`;
        if (!report.exceptions.includes(msg)) report.exceptions.push(msg);
      }
    } else {
      row.itcAvailable = statementAvailable && imsEligible(row);
    }
    if (!statementAvailable) continue;
    const target = row.itcAvailable ? available : excluded;
    target.count++;
    for (const head of HEADS) target[head + "Paise"] += sign * (row.values?.[head]?.portal || 0);
  }
  report.imsCounts = counts;
  report.itcAvailable = available;
  report.itcExcludedByIms = excluded;
  return report;
}

function checkedRequestId(value) {
  if (typeof value !== "string" || !REQUEST_ID.test(value)) throw new Error("Invalid IMS action save identifier");
  return value;
}
function imsRequestHash(input) {
  const { registration, statementId, rowKey, action, reason, at } = input;
  return gstRequestHash({ registration, statementId, rowKey, action, reason: typeof reason === "string" ? reason.trim() : reason, at });
}

/** Returns the saved result for a repeated request id, or null. */
export function replayedImsAction(company, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Enter an IMS action");
  const requestId = checkedRequestId(input.requestId);
  const prior = imsLedger(company).actions.find(row => row.requestId === requestId);
  if (!prior) return null;
  if (prior.requestHash !== imsRequestHash(input)) throw new Error("This save identifier already belongs to a different IMS action");
  return { replayed: true, result: { record: prior, ims: currentView(prior), history: imsHistory(company, prior.rowKey), replayed: true } };
}
const currentView = record => ({ action: record.action, at: record.at, reason: record.reason, source: "recorded", recordId: record.id });
const monthEnd = month => month + "-" + String(new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).getUTCDate()).padStart(2, "0");
const dmy = iso => iso.split("-").reverse().join("-");

/**
 * Builds one appended IMS action for a saved statement row. `context` is the saved statement
 * and its reconciled row (with statementRowKey). The caller asserts the GST period locks on
 * `lockDates`, applies `update` to its own company copy, writes and logs `entry`.
 */
export function buildImsAction(company, { statement, row, originalPortalValue, originalPortalTax }, input, now = new Date()) {
  const replay = replayedImsAction(company, input);
  if (replay) return replay;
  if (input.registration !== statement.registrationId) throw new Error("The statement belongs to a different GST registration");
  if (!row || row.portalValue === undefined || !SHA.test(row.statementRowKey || "")) throw new Error("Choose a document row from this statement");
  if (!IMS_ACTIONS.includes(input.action)) throw new Error("Choose accept, reject, pending or no-action for the IMS action");
  if (input.reason !== undefined && input.reason !== null && typeof input.reason !== "string") throw new Error("Enter the IMS reason as text");
  const reason = String(input.reason ?? "").trim().replace(/\s+/g, " ");
  if (reason.length > 240) throw new Error("Keep the IMS reason within 240 characters");
  if (row.values?.reverseCharge?.portal === "Y") {
    throw new Error("Reverse-charge inward supplies are outside IMS action controls");
  }
  if (input.action === "pending") {
    if (row.type === "Credit Note") {
      throw new Error("Credit notes cannot be kept pending on IMS; choose accept or reject");
    }
    const baseline = Number.isFinite(originalPortalValue) ? originalPortalValue : row.bookValue;
    const baselineTax = Number.isFinite(originalPortalTax) ? originalPortalTax : ["igst", "cgst", "sgst", "cess"].reduce((sum, h) => sum + (row.values?.[h]?.book || 0), 0);
    const portalTax = ["igst", "cgst", "sgst", "cess"].reduce((sum, h) => sum + (row.values?.[h]?.portal || 0), 0);
    if (["b2ba", "cdnra"].includes(row.section) && ((Number.isFinite(baseline) && Number.isFinite(row.portalValue) && row.portalValue < baseline) || (Number.isFinite(baselineTax) && portalTax < baselineTax))) {
      throw new Error("Downward amendments cannot be kept pending on IMS; choose accept or reject");
    }
  }
  // The books keep why a document was rejected or deferred, though the portal does not ask.
  if (["reject", "pending"].includes(input.action) && reason.length < 3) throw new Error("Give a reason for rejecting or keeping the document pending");
  const at = input.at === undefined || input.at === null || input.at === "" ? todayISO(now) : input.at;
  if (!isIsoDate(at)) throw new Error("Enter the date of the IMS action");
  if (at < row.date) throw new Error("The IMS action cannot precede the supplier document date");
  if (company.booksFrom && at < company.booksFrom) throw new Error("The IMS action cannot precede these books");
  const ledger = imsLedger(company);
  const current = latestBy(ledger.actions.filter(item => item.registrationId === statement.registrationId), "rowKey").get(row.statementRowKey);
  if (input.expected !== undefined) {
    const expected = input.expected?.recordId ?? null;
    if (expected !== (current?.id ?? null)) throw new Error("This document's IMS action changed while you were editing. Reopen it to review the latest action");
  }
  const record = { version: 1, id: `ims-${randomBytes(10).toString("hex")}`, sequence: Math.max(0, ...ledger.actions.map(item => item.sequence)) + 1,
    registrationId: statement.registrationId, statementId: statement.id, period: statement.month, rowKey: row.statementRowKey, documentKey: imsDocumentKey(row),
    document: { section: row.section, gstin: row.gstin, type: row.type, number: row.number, date: row.date },
    action: input.action, reason, at, recordedAt: now.toISOString(), previous: current ? { id: current.id, action: current.action } : null,
    requestId: input.requestId, requestHash: imsRequestHash(input) };
  return {
    replayed: false, record,
    // A filed return's period stays closed: both the action date and the statement month.
    lockDates: [at, `${statement.month}-01`],
    update(target) { target.gst.ims = { version: 1, actions: [...imsActions(target), structuredClone(record)] }; },
    entry: { action: "create", entity: "gst-document", id: record.id, number: row.number,
      summary: `IMS: supplier document ${row.number} dated ${dmy(row.date)} from ${row.gstin} ${LABEL[record.action]} on ${dmy(at)} in the ${statement.month} GSTR-2B.${reason ? ` Reason: ${reason}` : ""}`,
      after: { action: record.action, at, reason, statementId: statement.id, rowKey: record.rowKey, previous: record.previous }, requestId: record.requestId },
    result: { record, ims: currentView(record), history: [...imsHistory(company, record.rowKey), historyView(record)], replayed: false },
  };
}

/** Shape and reference check for company.gst.ims; run with the statement library check. */
export function assertImsBook(company) {
  const { actions } = imsLedger(company);
  const ids = new Set(), requests = new Set(), sequences = new Set();
  for (const row of actions) {
    if (!row || typeof row !== "object" || row.version !== 1 || typeof row.id !== "string" || !/^ims-[a-f0-9]{20}$/.test(row.id) || ids.has(row.id) || requests.has(row.requestId) || sequences.has(row.sequence) ||
      !Number.isSafeInteger(row.sequence) || row.sequence < 1 || !REQUEST_ID.test(row.requestId || "") || !SHA.test(row.requestHash || "")) throw new Error("Duplicate or invalid IMS action identity");
    ids.add(row.id); requests.add(row.requestId); sequences.add(row.sequence);
    const statement = (company.gstStatements || []).find(item => item.id === row.statementId);
    if (!statement || statement.registrationId !== row.registrationId || statement.month !== row.period || !SHA.test(row.rowKey || "")) throw new Error("An IMS action is missing its saved statement row");
    if (!IMS_ACTIONS.includes(row.action) || typeof row.reason !== "string" || row.reason.length > 240 || (["reject", "pending"].includes(row.action) && row.reason.length < 3) ||
      !isIsoDate(row.at) || typeof row.recordedAt !== "string" || !Number.isFinite(Date.parse(row.recordedAt)) || typeof row.documentKey !== "string") throw new Error("Invalid IMS action details");
  }
  return true;
}

/*
 * Rule 37 watch. Second proviso to section 16(2) CGST Act and rule 37(1) CGST Rules as
 * substituted by Notification 19/2022-Central Tax (28-09-2022, from 01-10-2022): when a
 * recipient has not paid the supplier the value of a supply with tax within 180 days from
 * the invoice date, the ITC proportionate to the unpaid amount is added to output tax in
 * GSTR-3B for the tax period immediately following the period in which the 180 days end,
 * with interest under section 50. Section 50(3) charges interest only on credit wrongly
 * availed and utilised, at 18% a year (Notification 13/2017-Central Tax as amended by
 * Notification 9/2022-Central Tax). Reverse-charge supplies are outside the proviso.
 * Rule 37(2) restores the credit when the supplier is paid.
 */
export const RULE37_DAYS = 180;
export const RULE37_NOTICE_DAYS = 30;
export const RULE37_INTEREST_BPS = 1800;
export const RULE37_SOURCES = [
  { title: "CGST Act section 16(2), second proviso, and rule 37 CGST Rules as substituted by Notification 19/2022-Central Tax" },
  { title: "CGST Act section 50(3): interest at 18% a year (Notification 13/2017-Central Tax as amended by Notification 9/2022-Central Tax)" },
];
const DAY = 86400000;
const daysBetween = (from, to) => Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / DAY);
const addDays = (iso, days) => new Date(Date.parse(iso + "T00:00:00Z") + days * DAY).toISOString().slice(0, 10);
function followingMonth(iso) {
  const [y, m] = iso.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}
const zero = () => Object.fromEntries(ITC_COMPONENTS.map(key => [key + "Paise", 0]));
const componentTotal = value => ITC_COMPONENTS.reduce((sum, key) => sum + (value[key + "Paise"] || 0), 0);

// Claimed credit: the reviewed "claimable" balance; books that never used the ITC review
// desk took credit on purchases marked eligible when they were posted.
function claimedCredit(company, vouchers, asOf) {
  const reviewed = Boolean(company.gst?.itc?.records?.length);
  const state = itcState(company, vouchers, asOf);
  const claims = new Map();
  for (const record of state.records) {
    if (!["claim", "prior-claim", "reclaim"].includes(record.action)) continue;
    const date = record.action === "prior-claim" ? record.evidence?.priorClaimDate || record.date : record.date;
    if (!claims.has(record.invoiceId) || claims.get(record.invoiceId) > date) claims.set(record.invoiceId, date);
  }
  const result = new Map();
  const rule37ReversedByInvoice = new Map();
  const otherTempReversedByInvoice = new Map();
  const settledCreditNoteIds = new Set();
  const settledCnTransfers = new Map();
  for (const record of state.records) {
    if (record.action === "temporary") {
      const bucketMap = record.reasonCode === "rule37" ? rule37ReversedByInvoice : otherTempReversedByInvoice;
      for (const transfer of record.transfers || []) {
        if (transfer.to !== "temporary-reversed") continue;
        const target = bucketMap.get(transfer.invoiceId) || zero();
        for (const key of ITC_COMPONENTS) target[key + "Paise"] += transfer[key + "Paise"] || 0;
        bucketMap.set(transfer.invoiceId, target);
      }
    } else if (["reclaim", "permanent", "credit-note"].includes(record.action)) {
      if (record.action === "credit-note") {
        settledCreditNoteIds.add(record.invoiceId);
        const byInv = settledCnTransfers.get(record.invoiceId) || new Map();
        for (const transfer of record.transfers || []) {
          const amt = componentTotal(transfer);
          if (amt > 0) byInv.set(transfer.invoiceId, (byInv.get(transfer.invoiceId) || 0) + amt);
        }
        settledCnTransfers.set(record.invoiceId, byInv);
      }
      for (const transfer of record.transfers || []) {
        if (transfer.from !== "temporary-reversed") continue;
        const other = otherTempReversedByInvoice.get(transfer.invoiceId);
        const rule37 = rule37ReversedByInvoice.get(transfer.invoiceId);
        for (const key of ITC_COMPONENTS) {
          const f = key + "Paise";
          let rem = transfer[f] || 0;
          if (!rem) continue;
          if (other && other[f] > 0) {
            const take = Math.min(rem, other[f]);
            other[f] -= take;
            rem -= take;
          }
          if (rem > 0 && rule37 && rule37[f] > 0) {
            rule37[f] = Math.max(0, rule37[f] - rem);
          }
        }
      }
    }
  }
  for (const document of state.documents) {
    if (document.credit && document.creditSettled) settledCreditNoteIds.add(document.invoiceId);
    const credit = { ...document.balances.claimable };
    if (!reviewed && document.initialEligibility === "eligible") for (const key of ITC_COMPONENTS) credit[key + "Paise"] += document.balances.unclaimed[key + "Paise"];
    const rawRule37 = rule37ReversedByInvoice.get(document.invoiceId) || zero();
    const tempBal = document.balances["temporary-reversed"] || zero();
    const rule37AlreadyReversed = Object.fromEntries(ITC_COMPONENTS.map(key => {
      const k = key + "Paise";
      return [k, Math.min(rawRule37[k] || 0, tempBal[k] || 0)];
    }));
    result.set(document.invoiceId, { credit, rule37AlreadyReversed, availedOn: claims.get(document.invoiceId) || (reviewed ? null : document.date) });
  }
  return { byInvoice: result, settledCreditNoteIds, settledCnTransfers, reviewed };
}

// Open amount per supplier document. A party that uses bill-wise references uses their open
// amounts; otherwise linked GST credit notes reduce their original invoice and the remaining
// settlements clear the opening balance and oldest credits first.
function supplierOpenAmounts(company, vouchers, ledgerId, asOf, cnAllocByNote = new Map()) {
  const account = company.ledgers.find(row => row.id === ledgerId);
  if (!account) throw new Error("The supplier ledger is missing");
  if (partySide(company, account) !== "payable") throw new Error("The supplier ledger is not under sundry creditors");
  const entries = bookEntries(company, vouchers, ledgerId).filter(entry => entry.date <= asOf);
  const posted = new Map(entries.map(entry => [entry.voucherId, -entry.amountPaise]));
  const voucherById = new Map(vouchers.map(v => [v.id, v]));
  const meta = company.reconciliation;
  const billwise = Boolean(meta && ((meta.bills || []).some(row => row.ledgerId === ledgerId) || (meta.allocations || []).some(row => row.ledgerId === ledgerId)));
  const open = new Map();
  if (billwise) {
    const report = billReport({ ...meta, bills: meta.bills || [], allocations: meta.allocations || [] }, company, vouchers, asOf, ledgerId);
    for (const row of report.rows) if (row.voucherId) open.set(row.voucherId, (open.get(row.voucherId) || 0) + row.openPaise);
    for (const row of report.unreferenced) if (row.voucherId) open.set(row.voucherId, (open.get(row.voucherId) || 0) + row.remainingPaise);
  } else {
    const credits = entries.map((entry, index) => ({ ...entry, index })).filter(entry => entry.amountPaise < 0)
      .sort((a, b) => a.date.localeCompare(b.date) || a.index - b.index);
    for (const entry of credits) open.set(entry.voucherId, -entry.amountPaise);
    let rcmRefundExtra = 0;
    for (const entry of entries) {
      const v = voucherById.get(entry.voucherId);
      if (v?.gstRcm?.action === "supplier-refund" && v.gstRcm.invoiceId && open.has(v.gstRcm.invoiceId)) {
        open.set(v.gstRcm.invoiceId, (open.get(v.gstRcm.invoiceId) || 0) + Math.abs(entry.amountPaise));
        rcmRefundExtra += Math.abs(entry.amountPaise);
      }
    }
    for (const entry of entries) {
      if (entry.amountPaise <= 0) continue;
      const v = voucherById.get(entry.voucherId);
      if (v?.gstRcm?.action === "supplier-payment" && v.gstRcm.invoiceId && open.has(v.gstRcm.invoiceId)) {
        open.set(v.gstRcm.invoiceId, Math.max(0, open.get(v.gstRcm.invoiceId) - entry.amountPaise));
        continue;
      }
      const allocatedTargets = cnAllocByNote.get(entry.voucherId);
      if (allocatedTargets?.size) {
        for (const [targetInvId, part] of allocatedTargets) {
          if (open.has(targetInvId)) open.set(targetInvId, Math.max(0, open.get(targetInvId) - part));
        }
        continue;
      }
      if (entry.originalInvoiceId && open.has(entry.originalInvoiceId)) {
        const current = open.get(entry.originalInvoiceId);
        open.set(entry.originalInvoiceId, Math.max(0, current - entry.amountPaise));
      }
    }
    const openingCredit = Math.max(0, -openingSigned(account));
    let totalOpen = openingCredit;
    for (const val of open.values()) totalOpen += val;
    const targetOpen = Math.max(0, -balanceAt(company, vouchers, ledgerId, asOf)) + rcmRefundExtra;
    let settleRemaining = Math.max(0, totalOpen - targetOpen);
    settleRemaining -= Math.min(openingCredit, settleRemaining);
    for (const entry of credits) {
      if (settleRemaining <= 0) break;
      const v = voucherById.get(entry.voucherId);
      if (v?.gstRcm?.action === "supplier-refund") continue;
      const current = open.get(entry.voucherId) || 0;
      const used = Math.min(current, settleRemaining);
      open.set(entry.voucherId, current - used);
      settleRemaining -= used;
    }
  }
  return { basis: billwise ? "bill-wise" : "ledger", posted, open };
}

const share = (value, part, whole) => Number((BigInt(value) * BigInt(part) * 2n + BigInt(whole)) / (2n * BigInt(whole)));

/**
 * Purchase documents with ITC claimed whose supplier is unpaid more than 180 days after the
 * supplier invoice date (`rows`), and those within 30 days of it (`approaching`), as at `asOf`.
 */
export function rule37Watch(company, vouchers, asOf, { registrationId = "" } = {}) {
  if (!isIsoDate(asOf)) throw new Error("Choose the rule 37 review date");
  const totals = { ...zero(), totalPaise: 0 };
  const report = { asOf, days: RULE37_DAYS, rows: [], approaching: [], totals, issues: [], sources: RULE37_SOURCES };
  if (!company.booksFrom || asOf < company.booksFrom) return report;
  const candidates = vouchers.filter(voucher => {
    const invoice = voucher.gst;
    return invoice && invoice.id === voucher.id && invoice.direction === "purchase" && !invoice.reverseCharge && ["Purchase", "Debit Note"].includes(invoice.type) &&
      (!registrationId || invoice.registrationId === registrationId) && invoice.date <= asOf && daysBetween(supplierDocDate(invoice), asOf) > RULE37_DAYS - RULE37_NOTICE_DAYS;
  });
  if (!candidates.length) return report;
  const { byInvoice: claimed, settledCreditNoteIds, settledCnTransfers } = claimedCredit(company, vouchers, asOf);
  const settledCnValueByInvoice = new Map();
  const unsettledCnValueByInvoice = new Map();
  const unsettledCnTaxByInvoice = new Map();
  const cnAllocByNote = new Map();
  const addCnTax = (invoiceId, note) => {
    const target = unsettledCnTaxByInvoice.get(invoiceId) || zero();
    for (const key of ITC_COMPONENTS) target[key + "Paise"] += note.totals?.[key + "Paise"] || 0;
    unsettledCnTaxByInvoice.set(invoiceId, target);
  };
  for (const voucher of vouchers) {
    const note = voucher.gst;
    if (!note || note.direction !== "purchase" || note.type !== "Credit Note" || !note.originalInvoiceId || note.date > asOf) continue;
    const noteValue = note.partyDuePaise ?? invoiceValuePaise(note);
    if (settledCreditNoteIds.has(note.id) && settledCnTransfers.has(note.id)) {
      const byInv = settledCnTransfers.get(note.id);
      const totalTaxMoved = [...byInv.values()].reduce((s, v) => s + v, 0);
      if (totalTaxMoved > 0) {
        const noteTargets = new Map();
        let remaining = noteValue;
        const entries = [...byInv.entries()];
        entries.forEach(([invId, taxMoved], idx) => {
          const part = idx === entries.length - 1 ? remaining : Math.min(remaining, share(noteValue, taxMoved, totalTaxMoved));
          remaining -= part;
          settledCnValueByInvoice.set(invId, (settledCnValueByInvoice.get(invId) || 0) + part);
          noteTargets.set(invId, (noteTargets.get(invId) || 0) + part);
        });
        cnAllocByNote.set(note.id, noteTargets);
      } else {
        settledCnValueByInvoice.set(note.originalInvoiceId, (settledCnValueByInvoice.get(note.originalInvoiceId) || 0) + noteValue);
      }
    } else {
      unsettledCnValueByInvoice.set(note.originalInvoiceId, (unsettledCnValueByInvoice.get(note.originalInvoiceId) || 0) + noteValue);
      addCnTax(note.originalInvoiceId, note);
    }
  }
  const parties = new Map();
  for (const voucher of candidates) {
    const invoice = voucher.gst, ledgerId = invoice.party?.supplierLedgerId;
    const claim = claimed.get(invoice.id);
    if (!claim || !componentTotal(claim.credit)) continue;
    const unsettledTax = unsettledCnTaxByInvoice.get(invoice.id) || zero();
    const effectiveClaimCredit = Object.fromEntries(ITC_COMPONENTS.map(key => {
      const k = key + "Paise";
      return [k, Math.max(0, (claim.credit[k] || 0) - (unsettledTax[k] || 0))];
    }));
    if (!componentTotal(effectiveClaimCredit)) continue;
    if (!parties.has(ledgerId)) {
      try { parties.set(ledgerId, supplierOpenAmounts(company, vouchers, ledgerId, asOf, cnAllocByNote)); }
      catch (error) { parties.set(ledgerId, { error: error.message }); }
    }
    const party = parties.get(ledgerId);
    if (party.error) { report.issues.push({ invoiceId: invoice.id, message: `${invoice.number}: ${party.error}. Check the supplier ledger before reviewing rule 37.` }); continue; }
    const postedPaise = party.posted.get(voucher.id) || 0;
    if (postedPaise <= 0) { report.issues.push({ invoiceId: invoice.id, message: `${invoice.number} does not credit its supplier ledger, so its payment status is unknown.` }); continue; }
    const cnTotal = (settledCnValueByInvoice.get(invoice.id) || 0) + (unsettledCnValueByInvoice.get(invoice.id) || 0);
    const netPostedPaise = Math.max(0, postedPaise - cnTotal);
    const rawOpenPaise = party.open.get(voucher.id) || 0;
    const unallocatedCn = party.basis === "bill-wise"
      ? (() => {
          const allocs = company.reconciliation?.allocations || [];
          let sumUnalloc = 0;
          for (const v of vouchers) {
            const n = v.gst;
            if (!n || n.direction !== "purchase" || n.type !== "Credit Note" || n.date > asOf) continue;
            const targets = cnAllocByNote.get(n.id);
            const targetAmount = targets?.size ? (targets.get(invoice.id) || 0) : (n.originalInvoiceId === invoice.id ? (n.partyDuePaise ?? invoiceValuePaise(n)) : 0);
            if (!targetAmount) continue;
            const nTotal = n.partyDuePaise ?? invoiceValuePaise(n);
            const used = allocs.filter(a => a.creditVoucherId === v.id && a.date <= asOf).reduce((s, a) => s + a.paise, 0);
            const unalloc = Math.max(0, nTotal - used);
            sumUnalloc += targets?.size ? share(unalloc, targetAmount, nTotal) : unalloc;
          }
          return sumUnalloc;
        })()
      : 0;
    const unpaidPaise = Math.min(netPostedPaise, Math.max(0, rawOpenPaise - unallocatedCn));
    if (unpaidPaise <= 0 || netPostedPaise <= 0) continue;
    const supplierInvoiceDate = supplierDocDate(invoice), daysOutstanding = daysBetween(supplierInvoiceDate, asOf), deadline = addDays(supplierInvoiceDate, RULE37_DAYS);
    const alreadyReversed = claim.rule37AlreadyReversed || zero();
    const itcToReverse = Object.fromEntries(ITC_COMPONENTS.map(key => {
      const k = key + "Paise";
      const totalAvailed = effectiveClaimCredit[k] + alreadyReversed[k];
      const targetReversal = share(totalAvailed, unpaidPaise, netPostedPaise);
      const remaining = Math.min(effectiveClaimCredit[k], Math.max(0, targetReversal - alreadyReversed[k]));
      return [k, remaining];
    }));
    const principalPaise = componentTotal(itcToReverse);
    if (principalPaise <= 0) continue;
    const fromDate = claim.availedOn || invoice.date, interestDays = Math.max(0, daysBetween(fromDate, asOf));
    const row = { invoiceId: invoice.id, number: invoice.number, type: invoice.type, registrationId: invoice.registrationId, partyId: invoice.partyId, partyName: invoice.party?.name || "",
      partyLedgerId: ledgerId, supplierInvoiceNumber: invoice.supplierInvoiceNumber || "", supplierInvoiceDate, bookDate: invoice.date, daysOutstanding, deadline,
      reversalPeriod: followingMonth(deadline), basis: party.basis, postedPaise, unpaidPaise, itcClaimed: effectiveClaimCredit, itcToReverse, itcToReversePaise: principalPaise,
      interest: { section: "50(3)", rateBps: RULE37_INTEREST_BPS, principalPaise, fromDate, toDate: asOf, days: interestDays,
        indicativePaise: Number((BigInt(principalPaise) * BigInt(RULE37_INTEREST_BPS) * BigInt(interestDays) * 2n + 3650000n) / 7300000n),
        note: "Interest runs from the date the credit was availed to the date it is reversed, and only on credit actually utilised." } };
    if (daysOutstanding > RULE37_DAYS) {
      report.rows.push(row);
      for (const key of ITC_COMPONENTS) totals[key + "Paise"] += itcToReverse[key + "Paise"];
      totals.totalPaise += principalPaise;
    } else report.approaching.push(row);
  }
  const order = (a, b) => a.supplierInvoiceDate.localeCompare(b.supplierInvoiceDate) || a.number.localeCompare(b.number);
  report.rows.sort(order); report.approaching.sort(order);
  return report;
}
