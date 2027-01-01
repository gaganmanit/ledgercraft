import { assertCreditReviews } from "./gst-credit-review.js";
import { assertUniqueGstDocuments } from "./gst-document-identity.js";
import { assertTallyGstBook } from "./tally-gst.js";
import { assertOutwardAmendments } from "./gst-outward-amendments.js";
import { assertItcBook } from "./gst-itc.js";
import { assertStatementLibrary, restoreStatementFiles } from "./gst-statement-library.js";
import { assertStockBook } from "./stock-engine.js";
import { mkdir, mkdtemp, open, readdir, rename, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { assertVoucher } from "./engine.js";
import { reservedGroups } from "./groups.js";
import { assertNumbering, nextNumbers, numberKey } from "./numbering.js";
import { appendAudit, assertLocksShape, auditBackup, checkedAuditBackup, dmy, writeAuditLines } from "./audit-log.js";
import { isIsoDate } from "./money.js";
import { assertRcmBook } from "./gst-rcm.js";
import { assertReconciliation } from "./reconciliation.js";
import { assertBankRules } from "./bank-rules.js";
import { assertGstMasters, assertGstBookReferences } from "./gst.js";
import { gstr3bSettingsView } from "./gst-3b.js";
import { reconciliationSettings } from "./gst-reconcile.js";
import { checkedSource, copyVoucherMetadata } from "./voucher-metadata.js";
import { syncDirectory } from "./book-transaction.js";

const ID = /^[a-z0-9-]{1,48}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const COMPANY_KEYS = new Set(["id", "name", "booksFrom", "groups", "ledgers", "gst", "gstStatements", "stock", "reconciliation", "numbering", "locks", "source", "tallyWorkbook"]);
const GROUP_KEYS = new Set(["id", "name", "parentId", "nature", "gross", "cashBank", "reserved", "source"]);
const LEDGER_KEYS = new Set(["id", "name", "groupId", "opening", "msme", "msmeAgreement", "msmeCategory", "creditDays", "gstin", "address", "source", "tally"]);
const OPENING_KEYS = new Set(["dc", "paise"]);

function rejectForbiddenKeys(value) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) { for (const item of value) rejectForbiddenKeys(item); return; }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) throw new Error("The backup contains an unsupported property name");
    rejectForbiddenKeys(value[key]);
  }
}

function name(value, label) {
  if (typeof value !== "string" || value !== value.trim() || value.length < 2 || value.length > 80 || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`Invalid ${label} name`);
}

function unique(items, field, label) {
  const found = new Set();
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`Invalid ${label} entry`);
    const raw = item[field];
    if (typeof raw !== "string") throw new Error(`Invalid or duplicate ${label} ${field}`);
    const value = field === "name" ? raw.trim() : raw;
    if ((field === "id" && !ID.test(value)) || found.has(value.toLowerCase())) throw new Error(`Invalid or duplicate ${label} ${field}`);
    found.add(value.toLowerCase());
  }
}

export function assertBookAmounts(company, vouchers) {
  const totals = { Dr: 0, Cr: 0 };
  const add = (dc, amount, opening) => {
    if (!["Dr", "Cr"].includes(dc) || !Number.isSafeInteger(amount) || amount < (opening ? 0 : 1)) {
      throw new Error("The book contains an invalid amount");
    }
    totals[dc] += amount;
    if (!Number.isSafeInteger(totals[dc])) throw new Error("The book totals exceed the supported amount");
  };
  for (const ledger of company.ledgers) add(ledger.opening.dc, ledger.opening.paise, true);
  for (const voucher of vouchers) {
    for (const line of voucher.lines) add(line.dc, line.paise, false);
  }
  return totals;
}

export function validateTransfer(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Choose a Ledgercraft company backup or a company.json with vouchers.json");
  rejectForbiddenKeys(input);
  if (input.format !== undefined && input.format !== "financer-company") throw new Error("This source is not a Ledgercraft company backup");
  if (input.version !== undefined && input.version !== 1) throw new Error("This Ledgercraft backup version cannot be imported by this app");
  if (input.format === "financer-company" && input.version !== 1) throw new Error("The backup needs its Ledgercraft format version");
  const company = structuredClone(input.company);
  const source = input.vouchers;
  if (!company || typeof company !== "object" || Array.isArray(company) || !Array.isArray(company.groups) || !Array.isArray(company.ledgers) || !Array.isArray(source)) throw new Error("The source needs a company, account groups, ledgers, and a flat voucher list");
  if (Object.keys(company).some((key) => !COMPANY_KEYS.has(key))) throw new Error("The company backup contains an unsupported property");
  name(company.name, "company");
  if (typeof company.id !== "string" || !ID.test(company.id) || !isIsoDate(company.booksFrom)) throw new Error("Invalid company identity or books begin date");
  if (company.groups.length > 10_000 || company.ledgers.length > 100_000 || source.length > 100_000) throw new Error("This backup exceeds the supported book size");
  unique(company.groups, "id", "group");
  unique(company.groups, "name", "group");
  unique(company.ledgers, "id", "ledger");
  unique(company.ledgers, "name", "ledger");
  unique(source, "id", "voucher");
  const groups = new Map(company.groups.map((group) => [group.id, group]));
  const reserved = new Map(reservedGroups().map((group) => [group.id, group]));
  for (const expected of reserved.values()) {
    const group = groups.get(expected.id);
    if (!group || Object.keys(expected).some((key) => group[key] !== expected[key])) throw new Error("A reserved account group was changed or removed");
  }
  for (const group of company.groups) {
    if (Object.keys(group).some((key) => !GROUP_KEYS.has(key))) throw new Error("An account group contains an unsupported property");
    if (group.source !== undefined) group.source = checkedSource(group.source);
    name(group.name, "group");
    if (reserved.has(group.id)) continue;
    if (group.reserved !== false || group.nature !== null || group.gross !== false || group.cashBank !== false || !groups.has(group.parentId)) throw new Error("Custom account groups must inherit a valid parent group");
    const seen = new Set([group.id]);
    let parent = groups.get(group.parentId);
    while (parent) {
      if (seen.has(parent.id)) throw new Error("The group tree contains a cycle");
      seen.add(parent.id);
      parent = groups.get(parent.parentId);
    }
  }
  for (const ledger of company.ledgers) {
    if (Object.keys(ledger).some((key) => !LEDGER_KEYS.has(key))) throw new Error("A ledger contains an unsupported property");
    if (ledger.source !== undefined) ledger.source = checkedSource(ledger.source);
    if (ledger.gstin !== undefined && (typeof ledger.gstin !== "string" || ledger.gstin.length > 20)) throw new Error("A ledger has an invalid GSTIN");
    if (ledger.address !== undefined && (typeof ledger.address !== "string" || ledger.address.length > 500)) throw new Error("A ledger has an invalid address");
    name(ledger.name, "ledger");
    if (!groups.has(ledger.groupId) || !ledger.opening || typeof ledger.opening !== "object" || Array.isArray(ledger.opening) || Object.keys(ledger.opening).some((key) => !OPENING_KEYS.has(key)) || !["Dr", "Cr"].includes(ledger.opening.dc) || !Number.isSafeInteger(ledger.opening.paise) || ledger.opening.paise < 0) throw new Error("A ledger has an invalid group or opening balance");
    if (ledger.msme !== undefined && typeof ledger.msme !== "boolean") throw new Error("A ledger has an invalid MSME setting");
    if (ledger.msmeAgreement !== undefined && typeof ledger.msmeAgreement !== "boolean") throw new Error("A ledger has an invalid MSME agreement setting");
    if (ledger.msmeCategory !== undefined && !["micro", "small", "medium"].includes(ledger.msmeCategory)) throw new Error("A ledger has an invalid MSME category");
    if (ledger.creditDays !== undefined && (!Number.isSafeInteger(ledger.creditDays) || ledger.creditDays < 0 || ledger.creditDays > 3650)) throw new Error("A ledger has invalid credit days");
  }
  assertGstMasters(company);
  if (company.gst?.returns3b !== undefined) {
    if (!company.gst.returns3b || typeof company.gst.returns3b !== "object" || Array.isArray(company.gst.returns3b)) throw new Error("Invalid saved GSTR-3B settings");
    for (const regId of Object.keys(company.gst.returns3b)) gstr3bSettingsView(company, regId);
  }
  if (company.gst?.reconciliation2B !== undefined) reconciliationSettings(company);
  assertStatementLibrary(company);
  assertNumbering(company.numbering);
  assertLocksShape(company.locks, company.booksFrom);
  if (company.source !== undefined) company.source = checkedSource(company.source);
  const vouchers = [];
  const numbers = new Set();
  for (const voucher of source) {
    if (!voucher || typeof voucher !== "object" || Array.isArray(voucher) || typeof voucher.number !== "string" || voucher.number !== voucher.number.trim() || typeof voucher.narration !== "string" || voucher.narration.length > 280 || !Array.isArray(voucher.lines) || voucher.lines.some((line) => !line || typeof line !== "object" || Array.isArray(line) || !Number.isSafeInteger(line.paise))) throw new Error("A voucher contains an invalid number, narration, or amount");
    // Unique per type, and per financial year for series that restart yearly.
    const key = numberKey(company, voucher);
    if (numbers.has(key)) throw new Error("That voucher number is already used for this type");
    numbers.add(key);
    const checked = assertVoucher(company, voucher, [], voucher.id);
    if (checked.lines.length !== voucher.lines.length) throw new Error("A voucher contains an empty posting line");
    vouchers.push(copyVoucherMetadata(company, voucher, checked));
  }
  assertUniqueGstDocuments(vouchers);
  assertGstBookReferences(vouchers);
  assertBookAmounts(company, vouchers);
  assertReconciliation(company, vouchers);
  assertBankRules(company.reconciliation?.bankRules, company);
  assertRcmBook(company, vouchers);
  assertItcBook(company,vouchers);
  assertOutwardAmendments(company,vouchers);
  assertCreditReviews(company,vouchers);
  assertTallyGstBook(company,vouchers);
  assertStockBook(company, vouchers);
  return { company, vouchers };
}

export function companyBackup(company, vouchers) {
  return { format: "financer-company", version: 1, exportedAt: new Date().toISOString(), company, vouchers };
}

/** Add the company's statutory edit log to a backup so a restore keeps its history. */
export async function attachAuditLog(companyDir, backup) {
  return { ...backup, auditLog: await auditBackup(companyDir) };
}

export function importEntry(company, vouchers, input, carried) {
  const exported = typeof input.exportedAt === "string" && isIsoDate(input.exportedAt.slice(0, 10)) ? ` exported on ${dmy(input.exportedAt.slice(0, 10))}` : "";
  const count = `${vouchers.length} voucher${vouchers.length === 1 ? "" : "s"} and ${company.ledgers.length} ledger${company.ledgers.length === 1 ? "" : "s"}`;
  return carried
    ? { action: "restore", entity: "company", id: company.id, summary: `Company ${company.name} restored from a Ledgercraft backup${exported} with ${count}; ${carried} earlier edit-log entr${carried === 1 ? "y was" : "ies were"} carried over.`, after: { name: company.name, booksFrom: company.booksFrom, vouchers: vouchers.length, ledgers: company.ledgers.length } }
    : { action: "import", entity: "company", id: company.id, summary: `Company ${company.name} imported from a backup${exported} with ${count}. The backup carried no edit log, so changes before this import are not in the log.`, after: { name: company.name, booksFrom: company.booksFrom, vouchers: vouchers.length, ledgers: company.ledgers.length } };
}

async function writeDurable(file, text) {
  const handle = await open(file, "wx", 0o600);
  try { await handle.writeFile(text); await handle.sync(); }
  finally { await handle.close(); }
}

// Flush every file and folder under the import stage before it is published.
async function syncTree(folder) {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const target = path.join(folder, entry.name);
    if (entry.isDirectory()) await syncTree(target);
    else if (entry.isFile()) {
      const handle = await open(target, "r");
      try { await handle.sync(); } finally { await handle.close(); }
    }
  }
  await syncDirectory(folder);
}

export async function importCompany(dataDir, input) {
  if (input?.company?.source?.system === "tally" && input.company.source.archive !== "accounting-only") throw new Error("Restore the full Tally source archive to retain its source files, or choose the explicit accounting-only import");
  const { company, vouchers } = validateTransfer(input);
  const carried = checkedAuditBackup(input.auditLog);
  const root = path.join(dataDir, "companies");
  await mkdir(root, { recursive: true });
  const stage = await mkdtemp(path.join(root, ".financer-import-"));
  company.id = `import-${randomBytes(12).toString("hex")}`;
  try {
    await writeDurable(path.join(stage, "company.json"), JSON.stringify(company, null, 2));
    await writeDurable(path.join(stage, "vouchers.json"), JSON.stringify(vouchers, null, 2));
    await restoreStatementFiles(stage,company,vouchers,input.gstStatementFiles);
    // The edit log is append-only: the backup's history is kept and the restore is added.
    if (carried.length) await writeAuditLines(stage, carried);
    await appendAudit(stage, [importEntry(company, vouchers, input, carried.length)]);
    await syncTree(stage);
    await rename(stage, path.join(root, company.id));
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
  // The company is already published here; this only makes the rename durable.
  await syncDirectory(root);
  return { company, vouchers, nextNumbers: nextNumbers(company, vouchers) };
}
