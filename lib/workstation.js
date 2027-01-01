import { access, cp, mkdir, readFile, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { appendAudit, prepareAudit, WORKSTATION_AUDIT_FILE } from "./audit-log.js";
import { keepBackup, replaceJson, syncDirectory } from "./book-transaction.js";

const dictionaries = ["Bahasa Indonesia", "Bahasa Melayu", "Bengali", "Gujarati", "Hindi",
  "Hinglish", "Kannada", "Malayalam", "Marathi", "Punjabi", "Tamil", "Telugu"];

function isValidStation(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && typeof value.dataDirectory === "string" && path.isAbsolute(value.dataDirectory));
}

export async function openWorkstation(home, defaultDataDir, seedFolder) {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const file = path.join(home, "workstation.json");
  let damaged = false;
  async function save(settings) {
    if (!damaged) await keepBackup(file);
    await replaceJson(file, settings);
    await syncDirectory(home);
    damaged = false;
  }
  let state;
  try {
    const raw = await readFile(file, "utf8");
    try {
      const parsed = JSON.parse(raw);
      if (!isValidStation(parsed)) throw new Error("Workstation data directory must be an absolute path");
      state = parsed;
    } catch (parseErr) {
      let recovered;
      try { recovered = JSON.parse(await readFile(`${file}.bak`, "utf8")); }
      catch { throw parseErr; }
      if (!isValidStation(recovered)) throw parseErr;
      damaged = true;
      state = recovered;
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    state = { dataDirectory: path.resolve(defaultDataDir), defaultCompany: null, lastCompany: null,
      country: "India/SAARC", uiLanguageId: 1033, dictionaries, loadLastCompany: true };
    if (seedFolder) {
      const companies = path.join(state.dataDirectory, "companies");
      await mkdir(companies, { recursive: true, mode: 0o700 });
      const name = path.basename(seedFolder);
      const target = path.join(companies, name);
      try { await access(target); }
      catch (err) {
        if (err.code !== "ENOENT") throw err;
        const staging = path.join(companies, "." + randomUUID());
        try {
          await cp(seedFolder, staging, { recursive: true });
          await rename(staging, target);
        } finally { await rm(staging, { recursive: true, force: true }); }
      }
      state.defaultCompany = state.lastCompany = name;
    }
    await save(state);
  }
  let pending = Promise.resolve();
  // workstation.users holds the people who may sign in on a shared Mac (lib/users.js).
  // Both users and revokedSessions never leave the server through get().
  const publicView = () => { const { users, revokedSessions, ...rest } = state; return rest; };
  function queue(work) {
    const next = pending.then(work);
    pending = next.catch(() => {});
    return next;
  }
  return {
    get: publicView,
    update(changes) {
      return queue(async () => {
        const { users, revokedSessions, ...allowed } = changes || {};
        const updated = { ...state, ...allowed };
        await save(updated);
        state = updated;
        return publicView();
      });
    },
    /** A copy of the saved user list ([] on a workstation saved before users existed). */
    users: () => structuredClone(Array.isArray(state.users) ? state.users : []),
    /** Persisted signed-out session ids keyed by sessionId -> expiresAtMs. */
    revokedSessions: () => structuredClone(state.revokedSessions && typeof state.revokedSessions === "object" && !Array.isArray(state.revokedSessions) ? state.revokedSessions : {}),
    /** Record a signed-out session id durably, pruning expired entries. */
    revokeSession(sessionId, expiresAtMs, nowMs = Date.now()) {
      return queue(async () => {
        const current = state.revokedSessions && typeof state.revokedSessions === "object" && !Array.isArray(state.revokedSessions) ? state.revokedSessions : {};
        const next = {};
        for (const [id, until] of Object.entries(current)) {
          if (Number.isSafeInteger(until) && until > nowMs) next[id] = until;
        }
        if (sessionId && Number.isSafeInteger(expiresAtMs) && expiresAtMs > nowMs) next[sessionId] = expiresAtMs;
        const updated = { ...state, revokedSessions: next };
        await save(updated);
        state = updated;
      });
    },
    flush: () => pending.catch(() => {}),
    /**
     * Change the user list in one serialised step: `change` receives a copy of the list
     * and returns {users, result, audit?}; when `audit` carries {entries, user}, the
     * workstation edit log is preflighted before saving and appended inside this same queue.
     */
    updateUsers(change, auditHook) {
      return queue(async () => {
        const { users, result } = await change(structuredClone(Array.isArray(state.users) ? state.users : []));
        const auditPlan = auditHook ? auditHook(result) : null;
        if (auditPlan?.entries?.length) {
          await prepareAudit(home, auditPlan.entries, { user: auditPlan.user, fileName: WORKSTATION_AUDIT_FILE });
        }
        const updated = { ...state, users };
        await save(updated);
        state = updated;
        if (auditPlan?.entries?.length) {
          await appendAudit(home, auditPlan.entries, { user: auditPlan.user, fileName: WORKSTATION_AUDIT_FILE });
        }
        return result;
      });
    }
  };
}
