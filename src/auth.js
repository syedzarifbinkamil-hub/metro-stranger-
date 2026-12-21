// Accounts.
// Students: no email or signup. Pressing "Start" (after accepting the rules) creates an anonymous
// account with a hidden internal id and a generated fake name (alias). Neither is shown to the student.
// The account lives in a long-lived session cookie; the browser also keeps a random device id.
// Every IP address an account uses is recorded (ip_log), so admins can ban by account, device or IP.
// Staff: username + password, created with `npm run create-staff`.
import crypto from "node:crypto";
import { db, now, randomId, sha256 } from "./db.js";
import { config } from "./config.js";

const SESSION_COOKIE = "cc_session";
const STUDENT_DAYS = 365;
const STAFF_DAYS = 7;

// ---------- IP address ----------
// With TRUST_PROXY=true the last X-Forwarded-For entry (added by our own proxy) is used.
export function getIp(req) {
  let ip = "";
  if (config.trustProxy) {
    const xff = String(req.headers["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
    ip = xff[xff.length - 1] || "";
  }
  ip = ip || req.socket?.remoteAddress || "";
  return ip.replace(/^::ffff:/, "");
}

// ---------- rate limits (in memory) ----------
const hits = new Map();
function limited(key, max, windowMs) {
  const t = now();
  const arr = (hits.get(key) || []).filter((x) => t - x < windowMs);
  arr.push(t);
  hits.set(key, arr);
  return arr.length > max;
}

// ---------- bans on IP / device ----------
const banStmt = db.prepare("SELECT * FROM bans WHERE kind = ? AND value = ? AND (until IS NULL OR until > ?)");
export const activeBan = (kind, value) => (value ? banStmt.get(kind, value, now()) || null : null);
function banText(b, what) {
  return b.until ? `This ${what} is banned until ${new Date(b.until).toLocaleString()}.` : `This ${what} is permanently banned.`;
}

// ---------- aliases ----------
const ADJ = ["Quiet", "Brave", "Clever", "Gentle", "Swift", "Calm", "Bright", "Lucky", "Silent", "Happy", "Bold", "Kind", "Witty", "Sunny", "Misty", "Wild", "Cosmic", "Golden", "Silver", "Crimson", "Azure", "Amber", "Jade", "Ivory"];
const NOUN = ["Falcon", "Tiger", "River", "Lotus", "Comet", "Panda", "Otter", "Kestrel", "Cobra", "Heron", "Fox", "Owl", "Dolphin", "Raven", "Lynx", "Mango", "Banyan", "Monsoon", "Delta", "Hilsa", "Kite", "Lantern", "Pebble", "Rocket"];
function newAlias() {
  for (;;) {
    const a = `${ADJ[crypto.randomInt(ADJ.length)]} ${NOUN[crypto.randomInt(NOUN.length)]} ${crypto.randomInt(1000, 10000)}`;
    if (!db.prepare("SELECT 1 FROM users WHERE alias = ?").get(a)) return a;
  }
}
const cleanId = (v, n) => (typeof v === "string" && /^[a-zA-Z0-9_-]{8,128}$/.test(v) ? v.slice(0, n) : null);

// ---------- IP log ----------
const ipUpsert = db.prepare(`INSERT INTO ip_log (user_id, ip, user_agent, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(user_id, ip) DO UPDATE SET last_seen = excluded.last_seen, hits = hits + 1, user_agent = excluded.user_agent`);
export function recordIp(userId, ip, ua) {
  if (!ip) return;
  const t = now();
  ipUpsert.run(userId, ip, String(ua || "").slice(0, 300), t, t);
  db.prepare("UPDATE users SET last_ip = ?, last_seen_at = ? WHERE internal_id = ?").run(ip, t, userId);
}

// ---------- student accounts ----------
// Returns { session } or { error, msg }.
export function createAnonymous(req, { device, fp, accept }) {
  if (!accept) return { error: "terms", msg: "You must accept the rules to use the chat." };
  const ip = getIp(req), ua = String(req.headers["user-agent"] || "").slice(0, 300);
  device = cleanId(device, 64); fp = cleanId(fp, 64);
  const ipBan = activeBan("ip", ip);
  if (ipBan) return { error: "banned", msg: banText(ipBan, "network (IP address)") };
  const devBan = activeBan("device", device);
  if (devBan) return { error: "banned", msg: banText(devBan, "device") };
  if (limited("new:" + ip, config.newAccountsPerIpPerHour, 3600000)) return { error: "slow_down", msg: "Too many new accounts from this network. Try again later." };

  let id;
  do { id = randomId("u_"); } while (db.prepare("SELECT 1 FROM users WHERE internal_id = ?").get(id));
  const t = now();
  db.prepare(`INSERT INTO users (internal_id, alias, device_id, fingerprint, user_agent, first_ip, last_ip, accepted_terms_at, created_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, newAlias(), device, fp, ua, ip, ip, t, t, t);
  recordIp(id, ip, ua);

  // Possible ban evasion: same browser fingerprint AND same IP as a banned or suspended account.
  // Not blocked automatically (many students share phone models and campus Wi-Fi), only flagged.
  if (fp) {
    const twin = db.prepare(`SELECT u.internal_id FROM users u JOIN ip_log l ON l.user_id = u.internal_id
      WHERE u.fingerprint = ? AND l.ip = ? AND u.status != 'active' AND u.internal_id != ? LIMIT 1`).get(fp, ip, id);
    if (twin) db.prepare("INSERT INTO flags (msg_id, chat_id, user_id, kind, severity, created_at) VALUES (NULL, NULL, ?, 'ban_evasion', 1, ?)").run(id, t);
  }
  return { session: newSession(id, STUDENT_DAYS) };
}

function newSession(userId, days) {
  const session = crypto.randomBytes(32).toString("base64url");
  db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .run(sha256(session), userId, now(), now() + days * 86400000);
  return { token: session, days };
}

// ---------- staff accounts ----------
export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return "scrypt$" + salt.toString("base64") + "$" + crypto.scryptSync(pw, salt, 64).toString("base64");
}
// Remove a staff member's access: no password (can't sign in) and every session ended.
// The account row stays, because chats, actions and the access log refer to it.
export function disableStaff(username) {
  const u = db.prepare("SELECT internal_id FROM users WHERE username = ?").get(String(username).trim().toLowerCase());
  if (!u) return false;
  db.prepare("UPDATE users SET password_hash = NULL WHERE internal_id = ?").run(u.internal_id);
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(u.internal_id);
  return true;
}

function checkPassword(pw, stored) {
  const [kind, salt, hash] = String(stored || "").split("$");
  if (kind !== "scrypt") return false;
  const h = crypto.scryptSync(String(pw), Buffer.from(salt, "base64"), 64);
  return crypto.timingSafeEqual(h, Buffer.from(hash, "base64"));
}
export function staffLogin(req, username, password) {
  const ip = getIp(req);
  username = String(username || "").trim().toLowerCase();
  if (limited("staff:" + ip, 10, 15 * 60000) || limited("staffu:" + username, 10, 15 * 60000)) return { error: "slow_down" };
  const u = db.prepare("SELECT * FROM users WHERE username = ? AND role IN ('admin', 'moderator')").get(username);
  if (!u || !checkPassword(password, u.password_hash)) return { error: "wrong" };
  recordIp(u.internal_id, ip, req.headers["user-agent"]);
  return { session: newSession(u.internal_id, STAFF_DAYS) };
}
export function createStaff(username, role, password) {
  username = String(username).trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) throw new Error("Username: 3-32 letters, digits, . _ -");
  if (!["admin", "moderator"].includes(role)) throw new Error("Role must be admin or moderator");
  const existing = db.prepare("SELECT internal_id FROM users WHERE username = ?").get(username);
  if (existing) {
    db.prepare("UPDATE users SET role = ?, password_hash = ? WHERE internal_id = ?").run(role, hashPassword(password), existing.internal_id);
    return existing.internal_id;
  }
  const id = randomId("u_");
  db.prepare("INSERT INTO users (internal_id, alias, username, password_hash, role, accepted_terms_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, "Staff: " + username, username, hashPassword(password), role, now(), now());
  return id;
}

// ---------- sessions ----------
export function sessionCookie({ token, days }) {
  const secure = config.baseUrl.startsWith("https://") ? "; Secure" : "";
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${days * 86400}${secure}`;
}
export const clearCookie = () => `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;

function readCookie(header) {
  const m = new RegExp("(?:^|;\\s*)" + SESSION_COOKIE + "=([^;]+)").exec(header || "");
  return m ? m[1] : null;
}

// Expire timed bans whose time has passed.
export function refreshBan(user) {
  if (user && user.status === "banned" && user.banned_until && user.banned_until < now()) {
    db.prepare("UPDATE users SET status = 'active', banned_until = NULL, ban_reason = NULL WHERE internal_id = ?").run(user.internal_id);
    user.status = "active"; user.banned_until = null; user.ban_reason = null;
  }
  return user;
}

export function userFromRequest(req) {
  const token = readCookie(req.headers.cookie);
  if (!token) return null;
  const s = db.prepare("SELECT * FROM sessions WHERE token_hash = ?").get(sha256(token));
  if (!s || s.expires_at < now()) return null;
  const user = db.prepare("SELECT * FROM users WHERE internal_id = ?").get(s.user_id);
  return refreshBan(user);
}

export function logout(req) {
  const token = readCookie(req.headers.cookie);
  if (token) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
}

export const isStaff = (u) => u && (u.role === "admin" || u.role === "moderator");

// Why this account / network / device may not chat right now, or null. Staff are never IP-blocked.
export function restriction(user, ip) {
  if (!user) return { e: "signin", msg: "Please start again." };
  if (user.status === "banned") return { e: "banned", msg: user.banned_until ? "Your account is banned until " + new Date(user.banned_until).toLocaleString() + "." : "Your account is permanently banned.", until: user.banned_until || 0 };
  if (user.status === "suspended") return { e: "suspended", msg: "Your account is suspended while a report is reviewed." };
  if (isStaff(user)) return null;
  const devBan = activeBan("device", user.device_id);
  if (devBan) return { e: "banned", msg: banText(devBan, "device") };
  const ipBan = activeBan("ip", ip);
  if (ipBan) return { e: "banned", msg: banText(ipBan, "network (IP address)") };
  return null;
}
