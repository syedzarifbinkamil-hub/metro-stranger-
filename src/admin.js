// Admin panel API. Students are anonymous: each has a hidden internal id and a generated fake name
// (alias). Admins also see IP addresses, devices and linked accounts; moderators see ids and aliases only. Every chat opened, search, decision and referral is written to access_log.
import express from "express";
import { db, now, logAccess, sha256 } from "./db.js";
import { decrypt } from "./crypto.js";
import { userFromRequest, isStaff } from "./auth.js";
import { liveChats, liveStats, adminEndChat, stopUser, stopIp, isLive, REPORT_REASONS } from "./chat.js";
import { config } from "./config.js";

export const admin = express.Router();

admin.use((req, res, next) => {
  const u = userFromRequest(req);
  if (!isStaff(u)) return res.status(403).json({ ok: false, error: "staff_only" });
  req.staff = u;
  next();
});
const adminOnly = (req, res, next) => (req.staff.role === "admin" ? next() : res.status(403).json({ ok: false, error: "admin_only" }));

// ---------- helpers ----------
const getUser = db.prepare("SELECT * FROM users WHERE internal_id = ?");
// What the current staff member may see about a user.
function who(req, userId) {
  if (!userId || userId === "system") return { id: userId };
  const u = getUser.get(userId);
  if (!u) return { id: userId };
  const base = { id: u.internal_id, alias: u.alias, status: u.status, strikes: u.strikes, banned_until: u.banned_until, role: u.role };
  if (req.staff.role !== "admin") return base;
  return { ...base, last_ip: u.last_ip };
}
function msgRows(req, chatId, afterId = 0) {
  const rows = db.prepare("SELECT msg_id, sender, ip, text_enc, sent_at, filter_tier, blocked FROM messages WHERE chat_id = ? AND msg_id > ? ORDER BY msg_id").all(chatId, afterId);
  const flags = db.prepare("SELECT msg_id, kind FROM flags WHERE chat_id = ? AND msg_id > ?").all(chatId, afterId);
  const fmap = {};
  for (const f of flags) (fmap[f.msg_id] ||= []).push(f.kind);
  const admin = req.staff.role === "admin";
  return rows.map((r) => ({ msg_id: r.msg_id, sender: r.sender, ip: admin ? r.ip : undefined, text: decrypt(r.text_enc), sent_at: r.sent_at, tier: r.filter_tier, blocked: !!r.blocked, flags: fmap[r.msg_id] || [] }));
}
const int = (v, d) => (Number.isFinite(Number(v)) && v !== "" && v != null ? Number(v) : d);
function record(userId, staffId, decision, detail, reportId = null) {
  db.prepare("INSERT INTO actions (report_id, user_id, staff_id, decision, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(reportId, userId, staffId, decision, detail || null, now());
}

// An account ban also bans the browser's device id, so clearing the session cookie alone does not get round it.
function banDevice(req, u, until, reason) {
  if (!u.device_id) return;
  db.prepare(`INSERT INTO bans (kind, value, until, reason, user_id, created_by, created_at) VALUES ('device', ?, ?, ?, ?, ?, ?)
    ON CONFLICT(kind, value) DO UPDATE SET until = excluded.until, reason = excluded.reason, user_id = excluded.user_id`)
    .run(u.device_id, until, reason, u.internal_id, req.staff.internal_id, now());
}

// Apply a decision to a user. Returns an error string or null.
function applyDecision(req, userId, decision, { days, note, reportId } = {}) {
  const u = getUser.get(userId);
  if (!u) return "no_user";
  if (u.role === "admin" && decision !== "warn") return "cannot_ban_admin";
  const reason = note || (reportId ? `Report #${reportId}` : "Admin decision");
  switch (decision) {
    case "warn":
      db.prepare("UPDATE users SET strikes = strikes + 1 WHERE internal_id = ?").run(userId);
      if (u.status === "suspended") db.prepare("UPDATE users SET status = 'active', ban_reason = NULL WHERE internal_id = ?").run(userId);
      break;
    case "temp_ban": {
      const d = Math.max(1, Math.min(365, int(days, 7)));
      db.prepare("UPDATE users SET status = 'banned', banned_until = ?, ban_reason = ? WHERE internal_id = ?").run(now() + d * 86400000, reason, userId);
      banDevice(req, u, now() + d * 86400000, reason);
      stopUser(userId, "banned", `Your account is banned for ${d} day(s).`);
      break;
    }
    case "perm_ban":
      db.prepare("UPDATE users SET status = 'banned', banned_until = NULL, ban_reason = ? WHERE internal_id = ?").run(reason, userId);
      banDevice(req, u, null, reason);
      stopUser(userId, "banned", "Your account is permanently banned.");
      break;
    case "suspend":
      db.prepare("UPDATE users SET status = 'suspended', ban_reason = ? WHERE internal_id = ?").run(reason, userId);
      stopUser(userId, "suspended", "Your account is suspended while an admin reviews it.");
      break;
    case "unban":
      db.prepare("UPDATE users SET status = 'active', banned_until = NULL, ban_reason = NULL WHERE internal_id = ?").run(userId);
      db.prepare("DELETE FROM bans WHERE kind = 'device' AND user_id = ?").run(userId);
      break;
    case "dismiss":
      break;
    default:
      return "bad_decision";
  }
  record(userId, req.staff.internal_id, decision, [days && `${days} days`, note].filter(Boolean).join(" · "), reportId);
  logAccess(req.staff.internal_id, "decision", userId, { decision, days, reportId });
  return null;
}

// ---------- overview ----------
admin.get("/me", (req, res) => res.json({ ok: true, role: req.staff.role, name: req.staff.username, appName: config.appName }));

admin.get("/stats", (req, res) => {
  res.json({
    ok: true, ...liveStats(),
    open_reports: db.prepare("SELECT COUNT(*) n FROM reports WHERE status = 'open'").get().n,
    open_flags: db.prepare("SELECT COUNT(DISTINCT COALESCE(chat_id, 'acct:' || user_id)) n FROM flags WHERE reviewed = 0").get().n,
    ip_bans: db.prepare("SELECT COUNT(*) n FROM bans WHERE kind = 'ip' AND (until IS NULL OR until > ?)").get(now()).n,
    pending_referrals: db.prepare("SELECT COUNT(*) n FROM referrals WHERE status = 'pending'").get().n,
    users: db.prepare("SELECT COUNT(*) n FROM users").get().n,
    chats_today: db.prepare("SELECT COUNT(*) n FROM chats WHERE started_at > ?").get(now() - 86400000).n,
  });
});

// ---------- live chats ----------
admin.get("/live", (req, res) => {
  const cnt = db.prepare("SELECT COUNT(*) n, MAX(msg_id) last FROM messages WHERE chat_id = ?");
  const fl = db.prepare("SELECT COUNT(*) n, MIN(severity) sev FROM flags WHERE chat_id = ?");
  const chats = liveChats().map((c) => {
    const m = cnt.get(c.chat_id), f = fl.get(c.chat_id);
    return { ...c, user_a: who(req, c.user_a), user_b: who(req, c.user_b), messages: m.n, flags: f.n, severity: f.sev };
  }).sort((x, y) => (x.severity || 9) - (y.severity || 9) || y.started_at - x.started_at);
  res.json({ ok: true, chats });
});

// ---------- one chat (live or past) ----------
admin.get("/chats/:id", (req, res) => {
  const chat = db.prepare("SELECT * FROM chats WHERE chat_id = ?").get(req.params.id);
  if (!chat) return res.status(404).json({ ok: false, error: "not_found" });
  const after = int(req.query.after, 0);
  if (!after) logAccess(req.staff.internal_id, "open_chat", chat.chat_id);
  const reports = after ? undefined : db.prepare("SELECT report_id, reporter, reported, reason, status, created_at FROM reports WHERE chat_id = ?").all(chat.chat_id);
  res.json({
    ok: true,
    chat: { ...chat, live: isLive(chat.chat_id), user_a: who(req, chat.user_a), user_b: who(req, chat.user_b), shared: JSON.parse(chat.shared || "[]") },
    messages: msgRows(req, chat.chat_id, after),
    reports,
  });
});

admin.post("/chats/:id/end", (req, res) => {
  const ok = adminEndChat(req.params.id, req.staff.internal_id);
  logAccess(req.staff.internal_id, "end_chat", req.params.id);
  res.json({ ok });
});

// Chat history list, filterable by user and date.
admin.get("/chats", (req, res) => {
  const where = [], args = [];
  if (req.query.user) { where.push("(user_a = ? OR user_b = ?)"); args.push(req.query.user, req.query.user); }
  if (req.query.from) { where.push("started_at >= ?"); args.push(Date.parse(req.query.from)); }
  if (req.query.to) { where.push("started_at <= ?"); args.push(Date.parse(req.query.to) + 86400000); }
  const rows = db.prepare(`SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.chat_id) messages,
      (SELECT MIN(severity) FROM flags f WHERE f.chat_id = c.chat_id) severity
    FROM chats c ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY started_at DESC LIMIT 200`).all(...args);
  res.json({ ok: true, chats: rows.map((c) => ({ ...c, live: isLive(c.chat_id), user_a: who(req, c.user_a), user_b: who(req, c.user_b) })) });
});

// Find accounts by internal id, fake name (alias) or — admins only — an IP address they used.
function findUsers(req, term) {
  term = String(term || "").trim();
  const t = term.toLowerCase();
  if (!t) return [];
  const rows = db.prepare("SELECT internal_id FROM users WHERE lower(internal_id) = ? OR lower(alias) LIKE ? OR lower(username) = ? LIMIT 200").all(t, `%${t}%`, t);
  if (req.staff.role === "admin" && /^[0-9a-f.:]+$/i.test(term)) rows.push(...db.prepare("SELECT DISTINCT user_id internal_id FROM ip_log WHERE ip = ?").all(term));
  return [...new Set(rows.map((r) => r.internal_id))];
}

// ---------- search all messages ----------
// Messages are encrypted, so the text match runs after decrypting. SQL narrows by user, date and flag
// first; the newest 20,000 matching rows are scanned.
admin.get("/search", (req, res) => {
  const q = String(req.query.q || "").trim().toLowerCase();
  const where = [], args = [];
  let userIds = null;
  if (req.query.user) {
    userIds = findUsers(req, req.query.user);
    if (!userIds.length) return res.json({ ok: true, results: [], scanned: 0 });
    where.push(`m.sender IN (${userIds.map(() => "?").join(",")})`); args.push(...userIds);
  }
  if (req.query.ip && req.staff.role === "admin") { where.push("m.ip = ?"); args.push(String(req.query.ip).trim()); }
  if (req.query.from) { where.push("m.sent_at >= ?"); args.push(Date.parse(req.query.from)); }
  if (req.query.to) { where.push("m.sent_at <= ?"); args.push(Date.parse(req.query.to) + 86400000); }
  if (req.query.flag) { where.push("m.msg_id IN (SELECT msg_id FROM flags WHERE kind = ?)"); args.push(String(req.query.flag)); }
  const rows = db.prepare(`SELECT m.msg_id, m.chat_id, m.sender, m.ip, m.text_enc, m.sent_at, m.filter_tier, m.blocked FROM messages m
    ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY m.msg_id DESC LIMIT 20000`).all(...args);
  const results = [];
  for (const r of rows) {
    const text = decrypt(r.text_enc);
    if (q && !text.toLowerCase().includes(q)) continue;
    results.push({ msg_id: r.msg_id, chat_id: r.chat_id, sender: who(req, r.sender), ip: req.staff.role === "admin" ? r.ip : undefined, text, sent_at: r.sent_at, tier: r.filter_tier, blocked: !!r.blocked });
    if (results.length >= 300) break;
  }
  logAccess(req.staff.internal_id, "search", null, { q, user: req.query.user, ip: req.query.ip, flag: req.query.flag, from: req.query.from, to: req.query.to });
  res.json({ ok: true, results, scanned: rows.length });
});

// ---------- flagged queue ----------
admin.get("/flags", (req, res) => {
  // Message flags are grouped per chat; account flags (possible ban evasion) per account.
  const rows = db.prepare(`SELECT COALESCE(chat_id, 'acct:' || user_id) chat_id, MIN(severity) severity, COUNT(*) n, GROUP_CONCAT(DISTINCT kind) kinds,
      GROUP_CONCAT(DISTINCT user_id) users, MAX(created_at) latest
    FROM flags WHERE reviewed = 0 GROUP BY COALESCE(chat_id, 'acct:' || user_id) ORDER BY severity ASC, latest DESC LIMIT 200`).all();
  res.json({ ok: true, flags: rows.map((r) => ({ ...r, kinds: r.kinds.split(","), users: r.users.split(",").map((u) => who(req, u)), live: isLive(r.chat_id) })) });
});
admin.post("/flags/review", (req, res) => {
  const key = String(req.body.chat_id || "");
  if (key.startsWith("acct:")) db.prepare("UPDATE flags SET reviewed = 1 WHERE chat_id IS NULL AND user_id = ?").run(key.slice(5));
  else db.prepare("UPDATE flags SET reviewed = 1 WHERE chat_id = ?").run(key);
  logAccess(req.staff.internal_id, "review_flags", req.body.chat_id);
  res.json({ ok: true });
});

// ---------- reports ----------
admin.get("/reports", (req, res) => {
  const status = ["open", "dismissed", "actioned"].includes(req.query.status) ? req.query.status : "open";
  const rows = db.prepare("SELECT report_id, chat_id, reporter, reported, reason, note, status, created_at FROM reports WHERE status = ? ORDER BY created_at DESC LIMIT 200").all(status);
  res.json({ ok: true, reports: rows.map((r) => ({ ...r, reporter: who(req, r.reporter), reported: who(req, r.reported) })) });
});

admin.get("/reports/:id", (req, res) => {
  const r = db.prepare("SELECT * FROM reports WHERE report_id = ?").get(int(req.params.id, 0));
  if (!r) return res.status(404).json({ ok: false, error: "not_found" });
  const json = decrypt(r.snapshot_enc);
  const snapshot = JSON.parse(json.startsWith("{") ? json : "{}");
  logAccess(req.staff.internal_id, "open_report", String(r.report_id));
  res.json({
    ok: true,
    report: { ...r, snapshot_enc: undefined, reporter: who(req, r.reporter), reported: who(req, r.reported) },
    snapshot, hash_ok: sha256(json) === r.snapshot_hash,
    history: {
      reports_against: db.prepare("SELECT report_id, reason, status, created_at FROM reports WHERE reported = ? ORDER BY created_at DESC").all(r.reported),
      actions: db.prepare("SELECT decision, detail, staff_id, created_at FROM actions WHERE user_id = ? ORDER BY created_at DESC").all(r.reported),
    },
    referrals: db.prepare("SELECT * FROM referrals WHERE report_id = ?").all(r.report_id),
  });
});

admin.post("/reports/:id/decision", (req, res) => {
  const r = db.prepare("SELECT * FROM reports WHERE report_id = ?").get(int(req.params.id, 0));
  if (!r) return res.status(404).json({ ok: false, error: "not_found" });
  const { decision, days, note } = req.body || {};
  if (!["dismiss", "warn", "temp_ban", "perm_ban"].includes(decision)) return res.status(400).json({ ok: false, error: "bad_decision" });
  if (decision === "perm_ban" && req.staff.role !== "admin") return res.status(403).json({ ok: false, error: "admin_only" });
  const err = applyDecision(req, r.reported, decision, { days, note, reportId: r.report_id });
  if (err) return res.status(400).json({ ok: false, error: err });
  db.prepare("UPDATE reports SET status = ? WHERE report_id = ?").run(decision === "dismiss" ? "dismissed" : "actioned", r.report_id);
  // A dismissed report lifts the automatic suspension, unless another serious report is still open.
  if (decision === "dismiss") {
    const u = getUser.get(r.reported);
    const other = db.prepare("SELECT 1 FROM reports WHERE reported = ? AND status = 'open'").get(r.reported);
    if (u.status === "suspended" && !other) db.prepare("UPDATE users SET status = 'active', ban_reason = NULL WHERE internal_id = ?").run(r.reported);
  }
  res.json({ ok: true });
});

// ---------- referral to the university (admin only, needs a second admin to approve) ----------
admin.post("/reports/:id/refer", adminOnly, (req, res) => {
  const r = db.prepare("SELECT * FROM reports WHERE report_id = ?").get(int(req.params.id, 0));
  if (!r) return res.status(404).json({ ok: false, error: "not_found" });
  if (db.prepare("SELECT 1 FROM referrals WHERE report_id = ? AND status != 'rejected'").get(r.report_id)) return res.status(400).json({ ok: false, error: "already_referred" });
  const sentTo = String(req.body.sent_to || "").slice(0, 200) || "University authority";
  db.prepare("INSERT INTO referrals (report_id, user_id, requested_by, sent_to, created_at) VALUES (?, ?, ?, ?, ?)").run(r.report_id, r.reported, req.staff.internal_id, sentTo, now());
  logAccess(req.staff.internal_id, "refer_request", String(r.report_id), { sentTo });
  res.json({ ok: true });
});

admin.get("/referrals", adminOnly, (req, res) => {
  const rows = db.prepare("SELECT * FROM referrals ORDER BY created_at DESC LIMIT 200").all();
  res.json({ ok: true, me: req.staff.internal_id, referrals: rows.map((x) => ({ ...x, user: who(req, x.user_id), requested_by_who: who(req, x.requested_by), approved_by_who: x.approved_by ? who(req, x.approved_by) : null })) });
});

admin.post("/referrals/:id/:verdict", adminOnly, (req, res) => {
  const ref = db.prepare("SELECT * FROM referrals WHERE referral_id = ?").get(int(req.params.id, 0));
  if (!ref || ref.status !== "pending") return res.status(400).json({ ok: false, error: "not_pending" });
  if (!["approve", "reject"].includes(req.params.verdict)) return res.status(400).json({ ok: false, error: "bad_verdict" });
  if (ref.requested_by === req.staff.internal_id) return res.status(400).json({ ok: false, error: "second_admin_required" });
  const status = req.params.verdict === "approve" ? "approved" : "rejected";
  db.prepare("UPDATE referrals SET status = ?, approved_by = ?, approved_at = ? WHERE referral_id = ?").run(status, req.staff.internal_id, now(), ref.referral_id);
  if (status === "approved") record(ref.user_id, req.staff.internal_id, "refer_university", ref.sent_to, ref.report_id);
  logAccess(req.staff.internal_id, "refer_" + req.params.verdict, String(ref.referral_id));
  res.json({ ok: true });
});

// Printable evidence package (use the browser's Print → Save as PDF).
admin.get("/referrals/:id/evidence", adminOnly, (req, res) => {
  const ref = db.prepare("SELECT * FROM referrals WHERE referral_id = ?").get(int(req.params.id, 0));
  if (!ref || ref.status !== "approved") return res.status(400).send("Only approved referrals have an evidence package.");
  const r = db.prepare("SELECT * FROM reports WHERE report_id = ?").get(ref.report_id);
  const json = decrypt(r.snapshot_enc);
  const snap = JSON.parse(json);
  const u = getUser.get(ref.user_id), reporter = getUser.get(r.reporter);
  const reqBy = getUser.get(ref.requested_by), apBy = getUser.get(ref.approved_by);
  const actions = db.prepare("SELECT decision, detail, created_at FROM actions WHERE user_id = ? ORDER BY created_at").all(ref.user_id);
  const ips = db.prepare("SELECT ip, first_seen, last_seen, hits FROM ip_log WHERE user_id = ? ORDER BY first_seen").all(ref.user_id);
  const prior = db.prepare("SELECT report_id, reason, status, created_at FROM reports WHERE reported = ? ORDER BY created_at").all(ref.user_id);
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const t = (ms) => (ms ? new Date(ms).toLocaleString("en-GB", { timeZone: "Asia/Dhaka" }) + " (BST)" : "");
  const evidenceHash = sha256(json + "|" + ref.referral_id);
  db.prepare("UPDATE referrals SET evidence_hash = ? WHERE referral_id = ?").run(evidenceHash, ref.referral_id);
  logAccess(req.staff.internal_id, "export_evidence", String(ref.referral_id));
  res.type("html").send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Evidence package – referral #${ref.referral_id}</title>
<style>body{font:14px/1.5 system-ui,sans-serif;max-width:820px;margin:24px auto;color:#111;padding:0 16px}h1{font-size:20px}h2{font-size:16px;margin-top:28px;border-bottom:1px solid #ccc}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:6px 8px;text-align:left;vertical-align:top}th{background:#f3f3f3;width:200px}
.msg td{font-size:13px}.acc{background:#fff4f4}.blk{color:#a00}.mono{font-family:ui-monospace,monospace;font-size:12px;word-break:break-all}
@media print{button{display:none}}</style></head><body>
<button onclick="print()">Print / Save as PDF</button>
<h1>${esc(config.appName)} – Misconduct evidence package</h1>
<p>Referral #${ref.referral_id} · Report #${r.report_id} · Generated ${t(now())}</p>
<h2>Referred to</h2><p>${esc(ref.sent_to)}</p>
<h2>Accused account</h2>
<p>Accounts on this platform are anonymous. The person can be identified by matching the IP addresses and
times below with the university network's login records (campus Wi-Fi) or, through the proper legal process,
with the mobile/internet provider.</p><table>
<tr><th>Platform alias</th><td>${esc(u.alias)}</td></tr>
<tr><th>Platform ID</th><td class="mono">${esc(u.internal_id)}</td></tr>
<tr><th>Account created</th><td>${t(u.created_at)}</td></tr>
<tr><th>Device ID</th><td class="mono">${esc(u.device_id || "—")}</td></tr>
<tr><th>Browser</th><td class="mono">${esc(u.user_agent || "—")}</td></tr>
<tr><th>Account status</th><td>${esc(u.status)}${u.status === "banned" ? (u.banned_until ? " until " + t(u.banned_until) : " (permanent)") : ""}</td></tr></table>
<h2>IP addresses used by this account</h2>
<table><tr><th>IP address</th><th>First seen</th><th>Last seen</th><th>Connections</th></tr>
${ips.map((x) => `<tr><td class="mono">${esc(x.ip)}</td><td>${t(x.first_seen)}</td><td>${t(x.last_seen)}</td><td>${x.hits}</td></tr>`).join("")}</table>
<h2>Report</h2><table>
<tr><th>Reason</th><td>${esc(r.reason.replace(/_/g, " "))}</td></tr><tr><th>Reporter's note</th><td>${esc(r.note) || "—"}</td></tr>
<tr><th>Reported at</th><td>${t(r.created_at)}</td></tr>
<tr><th>Reporter</th><td>${esc(reporter.alias)} (<span class="mono">${esc(reporter.internal_id)}</span>), details available to the authority on request</td></tr></table>
<h2>Chat transcript (frozen at the time of the report)</h2>
<p>Chat ${esc(snap.chat_id)} · started ${t(snap.started_at)}${snap.ended_at ? " · ended " + t(snap.ended_at) : ""}. Rows from the accused student are highlighted. "Not delivered" means the filter blocked the message before the other person saw it.</p>
<table class="msg"><tr><th style="width:160px">Time</th><th style="width:90px">From</th><th style="width:120px">Sender IP</th><th>Message</th></tr>
${snap.messages.map((m) => `<tr class="${m.sender === u.internal_id ? "acc" : ""}"><td>${t(m.sent_at)}</td><td>${m.sender === u.internal_id ? "Accused" : "Reporter"}</td><td class="mono">${m.sender === u.internal_id ? esc(m.ip || "—") : "withheld"}</td><td>${esc(m.text)}${m.blocked ? ' <span class="blk">(not delivered)</span>' : ""}</td></tr>`).join("")}
</table>
<h2>Previous reports and actions against this student</h2>
<table><tr><th>Date</th><th>What</th></tr>
${prior.map((p) => `<tr><td>${t(p.created_at)}</td><td>Report #${p.report_id}: ${esc(p.reason.replace(/_/g, " "))} (${esc(p.status)})</td></tr>`).join("")}
${actions.map((a) => `<tr><td>${t(a.created_at)}</td><td>Action: ${esc(a.decision.replace(/_/g, " "))}${a.detail ? " – " + esc(a.detail) : ""}</td></tr>`).join("")}</table>
<h2>Integrity</h2><table>
<tr><th>Transcript SHA-256</th><td class="mono">${esc(r.snapshot_hash)}</td></tr>
<tr><th>Transcript check</th><td>${sha256(json) === r.snapshot_hash ? "Matches the hash recorded when the report was made (unchanged)." : "<b>MISMATCH – the stored transcript differs from the original.</b>"}</td></tr>
<tr><th>Package SHA-256</th><td class="mono">${evidenceHash}</td></tr>
<tr><th>Requested by</th><td>${esc(reqBy?.username)} · ${t(ref.created_at)}</td></tr>
<tr><th>Approved by</th><td>${esc(apBy?.username)} · ${t(ref.approved_at)}</td></tr></table>
</body></html>`);
});

// ---------- users ----------
admin.get("/users", (req, res) => {
  const term = String(req.query.q || "").trim();
  const ids = term ? findUsers(req, term)
    : db.prepare(req.staff.role === "admin"
      ? "SELECT internal_id FROM users ORDER BY COALESCE(last_seen_at, created_at) DESC LIMIT 200"
      : "SELECT internal_id FROM users WHERE status != 'active' OR strikes > 0 ORDER BY last_seen_at DESC LIMIT 200").all().map((r) => r.internal_id);
  if (term) logAccess(req.staff.internal_id, "search_users", null, term);
  res.json({ ok: true, users: ids.map((id) => who(req, id)) });
});

admin.get("/users/:id", (req, res) => {
  const u = getUser.get(req.params.id);
  if (!u) return res.status(404).json({ ok: false, error: "not_found" });
  logAccess(req.staff.internal_id, "view_user", u.internal_id);
  const isAdmin = req.staff.role === "admin";
  const out = {
    ok: true,
    user: { ...who(req, u.internal_id), ban_reason: u.ban_reason, created_at: u.created_at, last_seen_at: u.last_seen_at },
    chats: db.prepare(`SELECT c.chat_id, c.started_at, c.ended_at, c.end_reason, CASE WHEN c.user_a = ? THEN c.user_b ELSE c.user_a END peer,
        (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.chat_id) messages, (SELECT MIN(severity) FROM flags f WHERE f.chat_id = c.chat_id) severity
      FROM chats c WHERE c.user_a = ? OR c.user_b = ? ORDER BY c.started_at DESC LIMIT 100`).all(u.internal_id, u.internal_id, u.internal_id)
      .map((c) => ({ ...c, peer: who(req, c.peer), live: isLive(c.chat_id) })),
    reports_against: db.prepare("SELECT report_id, chat_id, reason, status, created_at FROM reports WHERE reported = ? ORDER BY created_at DESC").all(u.internal_id),
    reports_made: db.prepare("SELECT report_id, chat_id, reason, status, created_at FROM reports WHERE reporter = ? ORDER BY created_at DESC").all(u.internal_id),
    actions: db.prepare("SELECT decision, detail, staff_id, report_id, created_at FROM actions WHERE user_id = ? ORDER BY created_at DESC").all(u.internal_id),
    flags: db.prepare("SELECT kind, COUNT(*) n FROM flags WHERE user_id = ? GROUP BY kind").all(u.internal_id),
  };
  if (isAdmin) {
    out.device = { device_id: u.device_id, fingerprint: u.fingerprint, user_agent: u.user_agent, first_ip: u.first_ip, device_banned: !!(u.device_id && db.prepare("SELECT 1 FROM bans WHERE kind = 'device' AND value = ? AND (until IS NULL OR until > ?)").get(u.device_id, now())) };
    out.ips = db.prepare(`SELECT l.ip, l.first_seen, l.last_seen, l.hits, l.user_agent,
        (SELECT COUNT(DISTINCT x.user_id) FROM ip_log x WHERE x.ip = l.ip AND x.last_seen > ?) accounts_30d,
        (SELECT until FROM bans b WHERE b.kind = 'ip' AND b.value = l.ip AND (b.until IS NULL OR b.until > ?)) ban_until,
        (SELECT COUNT(*) FROM bans b WHERE b.kind = 'ip' AND b.value = l.ip AND (b.until IS NULL OR b.until > ?)) banned
      FROM ip_log l WHERE l.user_id = ? ORDER BY l.last_seen DESC`).all(now() - 30 * 86400000, now(), now(), u.internal_id);
    // Other accounts that share this device id, browser fingerprint or an IP address.
    const linked = new Map();
    const add = (id, why) => { if (id === u.internal_id) return; (linked.get(id) || linked.set(id, new Set()).get(id)).add(why); };
    if (u.device_id) db.prepare("SELECT internal_id FROM users WHERE device_id = ?").all(u.device_id).forEach((r) => add(r.internal_id, "same device"));
    if (u.fingerprint) db.prepare("SELECT internal_id FROM users WHERE fingerprint = ?").all(u.fingerprint).forEach((r) => add(r.internal_id, "same browser fingerprint"));
    db.prepare("SELECT DISTINCT x.user_id FROM ip_log x JOIN ip_log me ON me.ip = x.ip WHERE me.user_id = ? LIMIT 300").all(u.internal_id).forEach((r) => add(r.user_id, "shared IP"));
    out.linked = [...linked].map(([id, why]) => ({ ...who(req, id), why: [...why] })).filter((l) => l.role === "student").slice(0, 100);
  }
  res.json(out);
});

admin.post("/users/:id/action", (req, res) => {
  const { decision, days, note } = req.body || {};
  if (!["warn", "temp_ban", "perm_ban", "unban", "suspend"].includes(decision)) return res.status(400).json({ ok: false, error: "bad_decision" });
  if (["perm_ban", "unban"].includes(decision) && req.staff.role !== "admin") return res.status(403).json({ ok: false, error: "admin_only" });
  const err = applyDecision(req, req.params.id, decision, { days, note });
  res.status(err ? 400 : 200).json({ ok: !err, error: err || undefined });
});

// ---------- IP bans (admin only) ----------
// Careful: campus Wi-Fi and mobile networks put many people behind one IP address.
// The admin panel shows how many accounts used an IP before banning it.
admin.get("/ip/:ip", adminOnly, (req, res) => {
  const ip = String(req.params.ip);
  const accounts = db.prepare("SELECT user_id, first_seen, last_seen, hits FROM ip_log WHERE ip = ? ORDER BY last_seen DESC LIMIT 300").all(ip);
  logAccess(req.staff.internal_id, "view_ip", ip);
  res.json({ ok: true, ip, ban: db.prepare("SELECT * FROM bans WHERE kind = 'ip' AND value = ?").get(ip) || null,
    accounts: accounts.map((a) => ({ ...a, user: who(req, a.user_id) })),
    accounts_30d: accounts.filter((a) => a.last_seen > now() - 30 * 86400000).length });
});

admin.get("/ip-bans", adminOnly, (req, res) => {
  const rows = db.prepare("SELECT * FROM bans WHERE kind = 'ip' AND (until IS NULL OR until > ?) ORDER BY created_at DESC").all(now());
  res.json({ ok: true, bans: rows.map((b) => ({ ...b, user: b.user_id ? who(req, b.user_id) : null, by: who(req, b.created_by),
    accounts_30d: db.prepare("SELECT COUNT(DISTINCT user_id) n FROM ip_log WHERE ip = ? AND last_seen > ?").get(b.value, now() - 30 * 86400000).n })) });
});

admin.post("/ip-bans", adminOnly, (req, res) => {
  const ip = String(req.body?.ip || "").trim();
  if (!/^[0-9a-f.:]{3,45}$/i.test(ip)) return res.status(400).json({ ok: false, error: "bad_ip" });
  const days = int(req.body?.days, 1);   // 0 = permanent
  const until = days > 0 ? now() + Math.min(days, 3650) * 86400000 : null;
  const reason = String(req.body?.reason || "").slice(0, 300) || null;
  const userId = req.body?.user_id ? String(req.body.user_id) : null;
  db.prepare(`INSERT INTO bans (kind, value, until, reason, user_id, created_by, created_at) VALUES ('ip', ?, ?, ?, ?, ?, ?)
    ON CONFLICT(kind, value) DO UPDATE SET until = excluded.until, reason = excluded.reason, user_id = excluded.user_id, created_by = excluded.created_by, created_at = excluded.created_at`)
    .run(ip, until, reason, userId, req.staff.internal_id, now());
  // Everyone currently connected from that IP is removed.
  const kicked = stopIp(ip, until ? "This network (IP address) is banned until " + new Date(until).toLocaleString() + "." : "This network (IP address) is permanently banned.");
  if (userId) record(userId, req.staff.internal_id, "ip_ban", `${ip} · ${days > 0 ? days + " days" : "permanent"}${reason ? " · " + reason : ""}`);
  logAccess(req.staff.internal_id, "ip_ban", ip, { days, reason, kicked });
  res.json({ ok: true, kicked });
});

admin.post("/ip-bans/remove", adminOnly, (req, res) => {
  const ip = String(req.body?.ip || "").trim();
  const b = db.prepare("SELECT * FROM bans WHERE kind = 'ip' AND value = ?").get(ip);
  db.prepare("DELETE FROM bans WHERE kind = 'ip' AND value = ?").run(ip);
  if (b?.user_id) record(b.user_id, req.staff.internal_id, "ip_unban", ip);
  logAccess(req.staff.internal_id, "ip_unban", ip);
  res.json({ ok: true });
});

// ---------- access log (admin only) ----------
admin.get("/log", adminOnly, (req, res) => {
  const rows = db.prepare("SELECT * FROM access_log ORDER BY log_id DESC LIMIT 500").all();
  res.json({ ok: true, log: rows.map((r) => ({ ...r, staff: who(req, r.staff_id) })) });
});

admin.get("/meta", (req, res) => res.json({ ok: true, reasons: REPORT_REASONS }));
