import http from "node:http";
import path from "node:path";
import express from "express";
import { config } from "./config.js";
import { db, now } from "./db.js";
import { createAnonymous, staffLogin, sessionCookie, clearCookie, userFromRequest, logout, isStaff, restriction, getIp } from "./auth.js";
import { attachChat, REPORT_REASONS } from "./chat.js";
import { admin } from "./admin.js";
import { INTERESTS } from "./interests.js";

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "32kb" }));

app.use((req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
  });
  // Block cross-site form posts: POSTs must come from our own pages.
  if (req.method === "POST") {
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) return res.status(403).json({ ok: false, error: "bad_origin" });
  }
  next();
});

// ---------- accounts ----------
// Start: creates an anonymous account (after the student accepts the rules).
app.post("/api/start", (req, res) => {
  if (userFromRequest(req)) return res.json({ ok: true });
  const r = createAnonymous(req, { device: req.body?.device, fp: req.body?.fp, accept: !!req.body?.accept_terms });
  if (r.error) return res.status(r.error === "terms" ? 400 : 403).json({ ok: false, error: r.error, msg: r.msg });
  res.set("Set-Cookie", sessionCookie(r.session)).json({ ok: true });
});

app.post("/api/staff/login", (req, res) => {
  const r = staffLogin(req, req.body?.username, req.body?.password);
  if (r.error) return res.status(r.error === "slow_down" ? 429 : 401).json({ ok: false, error: r.error });
  res.set("Set-Cookie", sessionCookie(r.session)).json({ ok: true });
});

app.post("/api/auth/logout", (req, res) => { logout(req); res.set("Set-Cookie", clearCookie()).json({ ok: true }); });

// What the student's page needs to know. The hidden internal id and alias are deliberately NOT included.
app.get("/api/me", (req, res) => {
  const u = userFromRequest(req);
  if (!u) return res.json({ ok: true, signedIn: false });
  const r = restriction(u, getIp(req));
  res.json({ ok: true, signedIn: true, staff: isStaff(u) ? u.role : null, restricted: r ? { e: r.e, msg: r.msg } : null });
});

app.get("/api/config", (req, res) => res.json({
  ok: true, appName: config.appName, retentionDays: config.retentionDays,
  interests: INTERESTS.map(([id, name]) => ({ id, name })), reasons: REPORT_REASONS,
}));

// ---------- admin ----------
app.use("/api/admin", admin);
app.get("/admin", (req, res) => res.sendFile(path.join(config.root, "public", "admin.html")));

app.use(express.static(path.join(config.root, "public"), { extensions: ["html"] }));

// ---------- retention: delete old messages, except chats with an open report ----------
function cleanup() {
  const cutoff = now() - config.retentionDays * 86400000;
  const keep = "SELECT chat_id FROM reports WHERE status = 'open'";
  db.exec("BEGIN");
  try {
    db.prepare(`DELETE FROM flags WHERE created_at < ? AND chat_id NOT IN (${keep})`).run(cutoff);
    const r = db.prepare(`DELETE FROM messages WHERE sent_at < ? AND chat_id NOT IN (${keep})`).run(cutoff);
    db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(now());
    db.exec("COMMIT");
    if (r.changes) console.log(`retention: deleted ${r.changes} messages older than ${config.retentionDays} days`);
  } catch (e) { db.exec("ROLLBACK"); console.error("cleanup failed", e); }
}
cleanup();
setInterval(cleanup, 6 * 3600 * 1000);

const server = http.createServer(app);
attachChat(server);
server.listen(config.port, () => {
  console.log(`${config.appName} running at ${config.baseUrl}`);
  const staff = db.prepare("SELECT COUNT(*) n FROM users WHERE role IN ('admin', 'moderator')").get().n;
  if (!staff) console.log("No staff accounts yet. Create one with: npm run create-staff -- <username> admin");
  console.log(`Reading visitor IPs from ${config.trustProxy ? "X-Forwarded-For (behind a proxy)" : "the direct connection"}.`);
});
