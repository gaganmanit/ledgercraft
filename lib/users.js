// Users and roles for a Mac shared by several people.
//
// workstation.json keeps `users`: [{id, name, role, passphraseHash, createdAt,
// disabledAt?, sessionEpoch?}]. While the list is empty Ledgercraft behaves as a
// single-user app: whoever holds the start-link token is the owner. Once one user exists,
// every /api/ request (except /api/health and /api/session) also needs a signed-in user,
// carried in the HttpOnly cookie userCookieName(port): USER_COOKIE plus the port the
// request arrived on, because browsers share cookies between ports of one host.
//
// Passphrases are hashed with scrypt (node:crypto, N=16384, r=8, p=1, 16-byte per-user
// salt, 32-byte key) and compared with timingSafeEqual. The session cookie is
// "<userId>.<sessionId>.<expiresAtMs>.<epoch>.<hmac>", where the HMAC-SHA256 key is the
// workstation token. It lasts 12 hours and slides: every signed-in API request renews it.
// A session ends when the user signs out (its id is revoked in memory), when the user is
// disabled or removed, or when the passphrase is reset (sessionEpoch moves on). The role
// is read from the saved user on every request, so a role change applies at once.
import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

/** Base name of the user cookie; the cookie itself is scoped by port, see userCookieName. */
export const USER_COOKIE = "ledgercraft_user";
export const SESSION_SECONDS = 12 * 60 * 60;
export const ROLES = ["owner", "accountant", "viewer"];
export const PASSPHRASE_MIN = 10;
const PASSPHRASE_MAX = 512;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32, saltBytes: 16 };
const MAX_FAILURES = 5;
const THROTTLE_MS = 30_000;

export const USER_MESSAGES = {
  signIn: "Sign in to use these books",
  badSignIn: "That name and passphrase do not match",
  throttled: "Too many sign-in attempts. Wait half a minute and try again",
  noUsers: "No users are set up on this Mac. The start link opens the books",
  viewer: "Your role can view these books but not change them",
  ownerUsers: "Only the owner can manage users",
  ownerLocks: "Only the owner can change period locks",
  ownerNumbering: "Only the owner can change voucher numbering",
  ownerCompanies: "Only the owner can create or import companies",
  lastOwner: "Keep at least one owner: the last owner cannot be removed, disabled or given another role",
  firstOwner: "The first user must be an owner",
  shortPassphrase: `A passphrase needs at least ${PASSPHRASE_MIN} characters`,
  longPassphrase: `A passphrase can have at most ${PASSPHRASE_MAX} characters`,
  role: "Choose a role: owner, accountant or viewer",
  name: "Use a name between 2 and 40 characters",
  duplicate: "A user with that name already exists",
  missing: "That user does not exist",
  changed: "This user changed while you were editing. Reopen the list to review the latest version",
};

/** An error that carries the HTTP status the route should answer with. */
export class UserError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const scryptAsync = (passphrase, salt, { N, r, p, keylen }) => new Promise((resolve, reject) => {
  scrypt(passphrase, salt, keylen, { N, r, p, maxmem: 64 * 1024 * 1024 }, (error, key) => (error ? reject(error) : resolve(key)));
});

function checkedPassphrase(value) {
  if (typeof value !== "string" || [...value].length < PASSPHRASE_MIN) throw new UserError(USER_MESSAGES.shortPassphrase);
  if ([...value].length > PASSPHRASE_MAX) throw new UserError(USER_MESSAGES.longPassphrase);
  return value;
}

/** "scrypt$N$r$p$<salt base64url>$<key base64url>" for a passphrase, with a fresh salt. */
export async function hashPassphrase(passphrase, salt = randomBytes(SCRYPT.saltBytes)) {
  const key = await scryptAsync(String(passphrase).normalize("NFC"), salt, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

/** True when the passphrase matches a stored hash. Compared in constant time. */
export async function verifyPassphrase(passphrase, stored) {
  const parts = typeof stored === "string" ? stored.split("$") : [];
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  if (![N, r, p].every(Number.isSafeInteger) || N < 2 || N > 1 << 20 || (N & (N - 1)) !== 0 || r < 1 || r > 32 || p < 1 || p > 16) return false;
  const salt = Buffer.from(parts[4], "base64url");
  const expected = Buffer.from(parts[5], "base64url");
  if (!salt.length || !expected.length || expected.length > 128) return false;
  const actual = await scryptAsync(String(passphrase ?? "").normalize("NFC"), salt, { N, r, p, keylen: expected.length });
  return timingSafeEqual(actual, expected);
}

export function publicUser(user) {
  return { id: user.id, name: user.name, role: user.role, createdAt: user.createdAt, ...(user.disabledAt ? { disabledAt: user.disabledAt } : {}) };
}

function cleanName(value) {
  const name = String(value ?? "").normalize("NFC").trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 40) throw new UserError(USER_MESSAGES.name);
  return name;
}

function checkedRole(value) {
  if (!ROLES.includes(value)) throw new UserError(USER_MESSAGES.role);
  return value;
}

const activeOwners = (users) => users.filter((user) => user.role === "owner" && !user.disabledAt).length;

/**
 * The user cookie for the server listening on `port`. Browsers scope cookies by host, not
 * by port, so two Ledgercraft servers on 127.0.0.1 would otherwise overwrite each other's
 * sign-in.
 */
export function userCookieName(port) {
  return `${USER_COOKIE}_${port}`;
}

/** Set-Cookie value for the user session of the server on `port`; maxAge 0 clears it. */
export function userCookie(port, value, maxAge = SESSION_SECONDS) {
  return `${userCookieName(port)}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
}

/**
 * Add a Set-Cookie header to a response without dropping cookies of other names already
 * set on it; a cookie of the same name is replaced.
 */
export function appendCookie(res, cookie) {
  const name = cookie.slice(0, cookie.indexOf("=") + 1);
  const existing = [res.getHeader("set-cookie") ?? []].flat().filter((value) => !String(value).startsWith(name));
  res.setHeader("set-cookie", existing.length ? [...existing, cookie] : cookie);
}

/**
 * Why a signed-in role may not make this request, or null when it may.
 * `parts` is the request path split on "/" without empty pieces (as the server routes it).
 *   viewer:     GET/HEAD only.
 *   accountant: everything except changing period locks or numbering, managing users,
 *               and creating or importing companies.
 *   owner:      everything.
 */
export function roleRefusal(role, method, parts) {
  const write = method !== "GET" && method !== "HEAD";
  if (parts[0] !== "api") return null;
  if (parts[1] === "users") return role === "owner" ? null : USER_MESSAGES.ownerUsers;
  if (role === "owner") return null;
  if (parts.length === 5 && parts[1] === "tally" && parts[2] === "preview" && parts[4] === "report") return USER_MESSAGES.ownerCompanies;
  if (!write) return ROLES.includes(role) ? null : USER_MESSAGES.signIn;
  if (role === "viewer") return USER_MESSAGES.viewer;
  if (role !== "accountant") return USER_MESSAGES.signIn;
  if (parts[1] === "companies" && parts.length === 4 && parts[3] === "locks") return USER_MESSAGES.ownerLocks;
  if (parts[1] === "companies" && parts.length === 4 && parts[3] === "numbering") return USER_MESSAGES.ownerNumbering;
  if (method === "POST" && parts.length === 2 && ["companies", "specimen", "import"].includes(parts[1])) return USER_MESSAGES.ownerCompanies;
  if (method === "POST" && parts.length === 3 && parts[1] === "tally" && ["preview", "commit"].includes(parts[2])) return USER_MESSAGES.ownerCompanies;
  return null;
}

/**
 * The users of one workstation. `station` is the object from openWorkstation; `key` is
 * the workstation token (a random per-process key when the server runs without one);
 * `now` returns milliseconds and exists for tests.
 */
const DECOY_HASH = "scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

export function createUserDirectory(station, { key, now = () => Date.now() } = {}) {
  const secret = key ? Buffer.from(String(key)) : randomBytes(32);
  const initialRevoked = station.revokedSessions?.() || {};
  const revoked = new Map(Object.entries(initialRevoked).filter(([, until]) => Number.isSafeInteger(until) && until > now()));
  const failures = new Map();
  const inFlightBySlot = new Map();

  const pruneFailures = (stamp) => {
    for (const [slot, rec] of failures) {
      if (rec.until > 0 && rec.until <= stamp) failures.delete(slot);
    }
  };
  const recordFailure = (slot, stamp) => {
    const prev = failures.get(slot);
    const active = prev && (prev.until === 0 || prev.until > stamp) ? prev : null;
    const count = (active?.count ?? 0) + 1;
    failures.delete(slot);
    failures.set(slot, count >= MAX_FAILURES ? { count: 0, until: stamp + THROTTLE_MS } : { count, until: 0 });
    if (failures.size > 1000) {
      pruneFailures(stamp);
      for (const [oldSlot, rec] of failures) {
        if (failures.size <= 1000) break;
        if (rec.until === 0) failures.delete(oldSlot);
      }
    }
  };

  const sign = (payload) => createHmac("sha256", secret).update(`ledgercraft-user-session-v1\n${payload}`).digest("base64url");
  const all = () => station.users();
  const hasUsers = () => all().length > 0;

  function issue(user, sessionId = randomBytes(16).toString("hex")) {
    const expiresAt = now() + SESSION_SECONDS * 1000;
    const payload = `${user.id}.${sessionId}.${expiresAt}.${user.sessionEpoch ?? 0}`;
    const value = `${payload}.${sign(payload)}`;
    // The caller turns value into a Set-Cookie with userCookie(port, value): the cookie name
    // depends on the port the request arrived on.
    return { value, expiresAt: new Date(expiresAt).toISOString(), sessionId };
  }

  /** The signed-in session for a cookie value, or null. */
  function session(value) {
    if (typeof value !== "string" || !value || value.length > 400) return null;
    const parts = value.split(".");
    if (parts.length !== 5) return null;
    const [userId, sessionId, expires, epoch, mac] = parts;
    const expected = Buffer.from(sign(parts.slice(0, 4).join(".")));
    const given = Buffer.from(mac);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const expiresAt = Number(expires);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now() || revoked.has(sessionId)) return null;
    const user = all().find((item) => item.id === userId);
    if (!user || user.disabledAt || String(user.sessionEpoch ?? 0) !== epoch) return null;
    return { user: { id: user.id, name: user.name, role: user.role }, sessionId, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** A renewed session value for a live session: the 12 hours start again from now. */
  function renew(current) {
    const user = all().find((item) => item.id === current.user.id);
    return issue(user, current.sessionId);
  }

  function signOut(value) {
    const current = session(value);
    const stamp = now();
    for (const [id, until] of revoked) if (until <= stamp) revoked.delete(id);
    if (current) {
      const until = Date.parse(current.expiresAt);
      revoked.set(current.sessionId, until);
      station.revokeSession?.(current.sessionId, until, stamp)?.catch?.(() => {});
    }
    return Boolean(current);
  }

  async function signIn(input) {
    if (!hasUsers()) throw new UserError(USER_MESSAGES.noUsers, 400);
    const name = String(input?.name ?? "").normalize("NFC").trim().replace(/\s+/g, " ");
    const passphrase = typeof input?.passphrase === "string" ? input.passphrase : "";
    const slot = name.toLowerCase();
    const stamp = now();
    const record = failures.get(slot);
    if (record && record.until > stamp) throw new UserError(USER_MESSAGES.throttled, 429);
    if (passphrase.length > PASSPHRASE_MAX * 2 || [...passphrase].length > PASSPHRASE_MAX) {
      await verifyPassphrase("oversized-decoy-check", DECOY_HASH);
      throw new UserError(USER_MESSAGES.badSignIn, 401);
    }
    const inFlight = inFlightBySlot.get(slot) || 0;
    const baseCount = record && record.until === 0 ? record.count : 0;
    if (baseCount + inFlight >= MAX_FAILURES) throw new UserError(USER_MESSAGES.throttled, 429);
    inFlightBySlot.set(slot, inFlight + 1);
    let matched = false;
    let user = null;
    try {
      user = all().find((item) => item.name.toLowerCase() === slot && !item.disabledAt) || null;
      // An unknown name still costs one scrypt run, so timing does not reveal who exists.
      matched = await verifyPassphrase(passphrase, user?.passphraseHash ?? DECOY_HASH) && Boolean(user);
    } finally {
      const rem = (inFlightBySlot.get(slot) || 1) - 1;
      if (rem <= 0) inFlightBySlot.delete(slot);
      else inFlightBySlot.set(slot, rem);
    }
    if (!matched) {
      recordFailure(slot, now());
      throw new UserError(USER_MESSAGES.badSignIn, 401);
    }
    failures.delete(slot);
    return { user: { id: user.id, name: user.name, role: user.role }, ...issue(user) };
  }

  function find(users, id) {
    const user = users.find((item) => item.id === id);
    if (!user) throw new UserError(USER_MESSAGES.missing, 404);
    return user;
  }

  async function create(input, options = {}) {
    const name = cleanName(input?.name);
    const role = checkedRole(input?.role);
    const passphraseHash = await hashPassphrase(checkedPassphrase(input?.passphrase));
    return station.updateUsers((users) => {
      if (!users.length && role !== "owner") throw new UserError(USER_MESSAGES.firstOwner);
      if (users.some((item) => item.name.toLowerCase() === name.toLowerCase())) throw new UserError(USER_MESSAGES.duplicate);
      const user = { id: `u-${randomBytes(4).toString("hex")}`, name, role, passphraseHash, createdAt: new Date(now()).toISOString(), sessionEpoch: 0 };
      const first = users.length === 0;
      users.push(user);
      return { users, result: { user: publicUser(user), first, session: first ? issue(user) : null } };
    }, options.audit ? (res) => ({
      user: options.actor ?? (res.first ? res.user : null),
      entries: [{ action: "create", entity: "user", id: res.user.id, summary: `User ${res.user.name} (${res.user.role}) created.`, before: null, after: res.user }],
    }) : null);
  }

  async function update(id, input = {}, options = {}) {
    const passphraseHash = input.passphrase !== undefined ? await hashPassphrase(checkedPassphrase(input.passphrase)) : null;
    const name = input.name !== undefined ? cleanName(input.name) : null;
    const role = input.role !== undefined ? checkedRole(input.role) : null;
    if (input.disabled !== undefined && typeof input.disabled !== "boolean") throw new UserError("Disabled is yes or no");
    let before = null;
    return station.updateUsers((users) => {
      const user = find(users, id);
      before = publicUser(user);
      if (input.expected !== undefined) {
        const expected = input.expected || {};
        if (expected.name !== user.name || expected.role !== user.role || (expected.disabledAt ?? null) !== (user.disabledAt ?? null)) throw new UserError(USER_MESSAGES.changed, 409);
      }
      if (name && users.some((item) => item.id !== id && item.name.toLowerCase() === name.toLowerCase())) throw new UserError(USER_MESSAGES.duplicate);
      if (name) user.name = name;
      if (role) user.role = role;
      if (input.disabled === true && !user.disabledAt) { user.disabledAt = new Date(now()).toISOString(); user.sessionEpoch = (user.sessionEpoch ?? 0) + 1; }
      if (input.disabled === false) delete user.disabledAt;
      if (passphraseHash) { user.passphraseHash = passphraseHash; user.sessionEpoch = (user.sessionEpoch ?? 0) + 1; }
      if (!activeOwners(users)) throw new UserError(USER_MESSAGES.lastOwner);
      return { users, result: { user: publicUser(user), before, passphraseChanged: Boolean(passphraseHash), session: passphraseHash && !user.disabledAt ? issue(user) : null } };
    }, options.audit ? (res) => ({
      user: options.actor ?? null,
      entries: [{ action: "alter", entity: "user", id: res.user.id, summary: `User ${res.user.name} (${res.user.role}${res.user.disabledAt ? ", disabled" : ""}) updated${res.passphraseChanged ? " (passphrase reset)" : ""}.`, before: res.before, after: res.user }],
    }) : null);
  }

  async function remove(id, input = {}, options = {}) {
    return station.updateUsers((users) => {
      const user = find(users, id);
      if (input?.expected !== undefined) {
        const expected = input.expected || {};
        if (expected.name !== user.name || expected.role !== user.role || (expected.disabledAt ?? null) !== (user.disabledAt ?? null)) throw new UserError(USER_MESSAGES.changed, 409);
      }
      const rest = users.filter((item) => item.id !== id);
      if (!activeOwners(rest)) throw new UserError(USER_MESSAGES.lastOwner);
      return { users: rest, result: { removed: publicUser(user) } };
    }, options.audit ? (res) => ({
      user: options.actor ?? null,
      entries: [{ action: "delete", entity: "user", id: res.removed.id, summary: `User ${res.removed.name} (${res.removed.role}) removed.`, before: res.removed, after: null }],
    }) : null);
  }

  return {
    hasUsers,
    list: () => all().map(publicUser),
    flush: () => station.flush?.() ?? Promise.resolve(),
    session, renew, signIn, signOut, create, update, remove,
  };
}
