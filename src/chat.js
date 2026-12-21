// Real-time chat over one WebSocket per student: matching, messages, typing, end, report, block.
// Every message is stored (encrypted) under the sender's hidden internal id. Students never receive ids.
//
// Client -> server: {t:"find", it:[ids]}  {t:"cancel"}  {t:"msg", id, x}  {t:"typ", on}
//                   {t:"end"}  {t:"report", r, note}  {t:"block"}  "ping"
// Server -> client: {t:"hello", n}  {t:"searching"}  {t:"match", shared, icebreaker, history?}
//                   {t:"msg", x}  {t:"ack", id, warn?, support?}  {t:"err", id?, e, msg?}
//                   {t:"typ", on}  {t:"end", why}  {t:"away"} {t:"back"}  {t:"count", n}
//                   {t:"stopped", e, msg, until?}  {t:"reported"}  {t:"blocked"}  "pong"
import { WebSocketServer } from "ws";
import { db, now, randomId, sha256 } from "./db.js";
import { encrypt, decrypt } from "./crypto.js";
import { checkMessage, TIER_MESSAGES } from "./filter.js";
import { INTERESTS, INTEREST_IDS } from "./interests.js";
import { userFromRequest, getIp, recordIp, restriction } from "./auth.js";

const MAX_LEN = 1000;
const GRACE_MS = 30000;          // a dropped connection keeps its chat this long
const REPORT_WINDOW_MS = 120000; // the last chat can still be reported / blocked this long after it ended
const ANY_MATCH_AFTER_MS = 6000; // after this wait, match without shared interests
const TIER1_SUSPEND_AT = 3;      // tier-1 strikes before automatic suspension (pending admin review)
export const SERIOUS_REASONS = new Set(["sexual_harassment", "threats", "hate"]);
export const REPORT_REASONS = ["sexual_harassment", "threats", "hate", "bullying", "spam", "underage", "other"];

const clients = new Map();   // userId -> client
const rooms = new Map();     // chatId -> { chatId, a, b, startedAt, shared }
const queue = new Set();     // userIds searching

const stmt = {
  insChat: db.prepare("INSERT INTO chats (chat_id, user_a, user_b, shared, started_at) VALUES (?, ?, ?, ?, ?)"),
  endChat: db.prepare("UPDATE chats SET ended_at = ?, ended_by = ?, end_reason = ? WHERE chat_id = ? AND ended_at IS NULL"),
  insMsg: db.prepare("INSERT INTO messages (chat_id, sender, client_id, ip, text_enc, sent_at, filter_tier, blocked) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"),
  insFlag: db.prepare("INSERT INTO flags (msg_id, chat_id, user_id, kind, severity, created_at) VALUES (?, ?, ?, ?, ?, ?)"),
  chatMsgs: db.prepare("SELECT msg_id, sender, ip, text_enc, sent_at, filter_tier, blocked FROM messages WHERE chat_id = ? ORDER BY msg_id"),
  blocked: db.prepare("SELECT 1 FROM blocks WHERE (blocker = ? AND blocked = ?) OR (blocker = ? AND blocked = ?)"),
  insBlock: db.prepare("INSERT OR IGNORE INTO blocks (blocker, blocked, created_at) VALUES (?, ?, ?)"),
  insReport: db.prepare("INSERT INTO reports (chat_id, reporter, reported, reason, note, snapshot_enc, snapshot_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"),
  strike: db.prepare("UPDATE users SET strikes = strikes + 1 WHERE internal_id = ? RETURNING strikes"),
  suspend: db.prepare("UPDATE users SET status = 'suspended', ban_reason = ? WHERE internal_id = ? AND status = 'active'"),
  insAction: db.prepare("INSERT INTO actions (report_id, user_id, staff_id, decision, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)"),
  getUser: db.prepare("SELECT * FROM users WHERE internal_id = ?"),
};

const send = (ws, obj) => { if (ws && ws.readyState === 1) ws.send(typeof obj === "string" ? obj : JSON.stringify(obj)); };
const sendTo = (userId, obj) => { const c = clients.get(userId); if (c && !c.away) send(c.ws, obj); };
const peerOf = (room, userId) => (room.a === userId ? room.b : room.a);

export function onlineCount() { let n = 0; for (const c of clients.values()) if (!c.away) n++; return n; }

// ---------- chats ----------
function startChat(aId, bId) {
  const a = clients.get(aId), b = clients.get(bId);
  queue.delete(aId); queue.delete(bId);
  const shared = (a.interests || []).filter((x) => (b.interests || []).includes(x)).slice(0, 6);
  const chatId = randomId("c_", 8);
  const room = { chatId, a: aId, b: bId, startedAt: now(), shared };
  rooms.set(chatId, room);
  stmt.insChat.run(chatId, aId, bId, JSON.stringify(shared), room.startedAt);
  for (const c of [a, b]) { c.state = "chatting"; c.chatId = chatId; c.lastChat = null; }
  const ice = shared.length ? INTERESTS.find((i) => i[0] === shared[0])[2] : null;
  const m = { t: "match", shared, icebreaker: ice };
  send(a.ws, m); send(b.ws, m);
}

function endChat(chatId, by, reason, opts = {}) {
  const room = rooms.get(chatId);
  if (!room) return;
  rooms.delete(chatId);
  stmt.endChat.run(now(), by, reason, chatId);
  for (const uid of [room.a, room.b]) {
    const c = clients.get(uid);
    if (!c || c.chatId !== chatId) continue;
    c.state = "idle"; c.chatId = null;
    c.lastChat = { chatId, peer: peerOf(room, uid), endedAt: now() };
    if (uid !== by || opts.notifyBoth) send(c.ws, { t: "end", why: reason });
  }
}

function matchmaker() {
  const waiting = [...queue].map((id) => clients.get(id)).filter((c) => c && !c.away && c.state === "searching");
  waiting.sort((x, y) => x.searchSince - y.searchSince);
  const used = new Set();
  for (const c of waiting) {
    if (used.has(c.userId)) continue;
    let best = null, bestScore = -1;
    for (const d of waiting) {
      if (d === c || used.has(d.userId)) continue;
      if (stmt.blocked.get(c.userId, d.userId, d.userId, c.userId)) continue;
      const score = (c.interests || []).filter((x) => (d.interests || []).includes(x)).length;
      const patient = now() - c.searchSince > ANY_MATCH_AFTER_MS && now() - d.searchSince > ANY_MATCH_AFTER_MS;
      const noPrefs = !(c.interests || []).length || !(d.interests || []).length;
      if ((score > 0 || patient || noPrefs) && score > bestScore) { best = d; bestScore = score; }
    }
    if (best) { used.add(c.userId); used.add(best.userId); startChat(c.userId, best.userId); }
  }
}

// ---------- messages ----------
function handleMsg(c, m) {
  const room = c.chatId && rooms.get(c.chatId);
  const cid = String(m.id || "").slice(0, 32);
  if (!room) return send(c.ws, { t: "err", id: cid, e: "no_chat" });
  const text = String(m.x || "").trim();
  if (!text) return;
  if (text.length > MAX_LEN) return send(c.ws, { t: "err", id: cid, e: "too_long", msg: `Messages can be at most ${MAX_LEN} characters.` });
  // Rate limit: 8 messages per 5 seconds.
  c.sent = (c.sent || []).filter((t) => now() - t < 5000); c.sent.push(now());
  if (c.sent.length > 8) return send(c.ws, { t: "err", id: cid, e: "slow_down", msg: "You're sending messages too fast." });

  const check = checkMessage(text);
  const blocked = check.tier === 1 || check.tier === 2;
  const t = now();
  const { lastInsertRowid: msgId } = stmt.insMsg.run(room.chatId, c.userId, cid, c.ip || null, encrypt(text), t, check.tier || (check.support ? 4 : 0), blocked ? 1 : 0);
  for (const f of check.flags) stmt.insFlag.run(msgId, room.chatId, c.userId, f.kind, f.severity, t);

  if (check.tier === 1) {
    const { strikes } = stmt.strike.get(c.userId);
    if (strikes >= TIER1_SUSPEND_AT) {
      stmt.suspend.run(`Automatic: ${strikes} zero-tolerance messages`, c.userId);
      stmt.insAction.run(null, c.userId, "system", "suspend", `${strikes} tier-1 strikes`, t);
      send(c.ws, { t: "err", id: cid, e: "blocked", tier: 1, msg: TIER_MESSAGES[1] });
      return stopUser(c.userId, "suspended", "Your account is suspended while an admin reviews your messages.");
    }
  }
  if (blocked) return send(c.ws, { t: "err", id: cid, e: "blocked", tier: check.tier, msg: TIER_MESSAGES[check.tier] });

  sendTo(peerOf(room, c.userId), { t: "msg", x: text });
  send(c.ws, { t: "ack", id: cid, warn: check.tier === 3 ? TIER_MESSAGES[3] : undefined, support: check.support ? TIER_MESSAGES[4] : undefined });
}

// Freeze a copy of the chat for the report, so later changes cannot alter the evidence.
export function snapshotChat(chatId) {
  const chat = db.prepare("SELECT * FROM chats WHERE chat_id = ?").get(chatId);
  const messages = stmt.chatMsgs.all(chatId).map((r) => ({
    msg_id: r.msg_id, sender: r.sender, ip: r.ip, text: decrypt(r.text_enc), sent_at: r.sent_at, filter_tier: r.filter_tier, blocked: !!r.blocked,
  }));
  const json = JSON.stringify({ chat_id: chatId, user_a: chat.user_a, user_b: chat.user_b, started_at: chat.started_at, ended_at: chat.ended_at, messages, taken_at: now() });
  return { json, hash: sha256(json) };
}

function currentOrLast(c) {
  if (c.chatId && rooms.get(c.chatId)) return { chatId: c.chatId, peer: peerOf(rooms.get(c.chatId), c.userId) };
  if (c.lastChat && now() - c.lastChat.endedAt < REPORT_WINDOW_MS) return c.lastChat;
  return null;
}

function handleReport(c, m) {
  const target = currentOrLast(c);
  if (!target) return send(c.ws, { t: "err", e: "no_chat", msg: "There is no chat to report." });
  const reason = REPORT_REASONS.includes(m.r) ? m.r : "other";
  const note = String(m.note || "").slice(0, 1000);
  if (rooms.get(target.chatId)) endChat(target.chatId, c.userId, "reported");
  const snap = snapshotChat(target.chatId);
  const { lastInsertRowid: reportId } = stmt.insReport.run(target.chatId, c.userId, target.peer, reason, note, encrypt(snap.json), snap.hash, now());
  stmt.insBlock.run(c.userId, target.peer, now());   // a reporter is never matched with that person again
  if (SERIOUS_REASONS.has(reason)) {
    const r = stmt.suspend.run(`Reported for ${reason.replace("_", " ")} (report #${reportId})`, target.peer);
    if (r.changes) {
      stmt.insAction.run(reportId, target.peer, "system", "suspend", "Automatic suspension on serious report", now());
      stopUser(target.peer, "suspended", "Your account is suspended while a report is reviewed.");
    }
  }
  c.lastChat = null;
  send(c.ws, { t: "reported" });
}

function handleBlock(c) {
  const target = currentOrLast(c);
  if (!target) return send(c.ws, { t: "err", e: "no_chat" });
  stmt.insBlock.run(c.userId, target.peer, now());
  if (rooms.get(target.chatId)) endChat(target.chatId, c.userId, "blocked");
  c.lastChat = null;
  send(c.ws, { t: "blocked" });
}

// ---------- used by the admin panel ----------
export function stopUser(userId, e, msg) {
  const c = clients.get(userId);
  if (!c) return;
  queue.delete(userId);
  if (c.chatId) endChat(c.chatId, "system", "disconnected", { notifyBoth: false });
  send(c.ws, { t: "stopped", e, msg });
  setTimeout(() => { try { c.ws.close(); } catch { /* ignore */ } }, 200);
}

// Remove every connected student whose current IP is `ip` (after an IP ban). Returns how many.
export function stopIp(ip, msg) {
  let n = 0;
  for (const c of [...clients.values()]) {
    if (c.ip !== ip) continue;
    const u = stmt.getUser.get(c.userId);
    if (u && (u.role === "admin" || u.role === "moderator")) continue;
    stopUser(c.userId, "banned", msg); n++;
  }
  return n;
}

export function adminEndChat(chatId, staffId) {
  const room = rooms.get(chatId);
  if (!room) return false;
  endChat(chatId, "admin:" + staffId, "ended_by_admin", { notifyBoth: true });
  return true;
}

export function liveChats() {
  return [...rooms.values()].map((r) => ({ chat_id: r.chatId, user_a: r.a, user_b: r.b, started_at: r.startedAt, shared: r.shared }));
}
export const isLive = (chatId) => rooms.has(chatId);
export function liveStats() {
  return { online: onlineCount(), searching: queue.size, chats: rooms.size };
}

// ---------- connections ----------
export function attachChat(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

  server.on("upgrade", (req, socket, head) => {
    if (!req.url.startsWith("/ws")) return socket.destroy();
    // Only accept connections from our own pages.
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) return socket.destroy();
    const user = userFromRequest(req);
    const ip = getIp(req), ua = req.headers["user-agent"];
    wss.handleUpgrade(req, socket, head, (ws) => onConnect(ws, user, ip, ua));
  });

  function onConnect(ws, user, ip, ua) {
    const stop = restriction(user, ip);
    if (stop) { send(ws, { t: "stopped", ...stop }); return setTimeout(() => ws.close(), 200); }
    const userId = user.internal_id;
    recordIp(userId, ip, ua);

    let c = clients.get(userId);
    if (c && !c.away) {   // same student opened a second tab: the old tab stops
      send(c.ws, { t: "stopped", e: "replaced", msg: "You opened the chat in another tab." });
      const old = c.ws; old.onclose = null; old.removeAllListeners("close"); setTimeout(() => old.close(), 100);
    }
    if (c) {
      clearTimeout(c.graceTimer);
      c.ws = ws; c.away = false; c.ip = ip;
    } else {
      c = { userId, ws, ip, state: "idle", chatId: null, interests: [], away: false };
      clients.set(userId, c);
    }
    send(ws, { t: "hello", n: onlineCount() });

    // Back within the grace period: reopen the chat with its history.
    const room = c.chatId && rooms.get(c.chatId);
    if (room) {
      const history = stmt.chatMsgs.all(room.chatId).filter((r) => !r.blocked || r.sender === userId)
        .map((r) => ({ mine: r.sender === userId, x: decrypt(r.text_enc), blocked: !!r.blocked }));
      send(ws, { t: "match", shared: room.shared, resumed: true, history });
      sendTo(peerOf(room, userId), { t: "back" });
    } else if (c.state === "searching") {
      queue.add(userId); send(ws, { t: "searching" });
    }

    ws.on("message", (data) => {
      const s = data.toString();
      if (s === "ping") return send(ws, "pong");
      let m; try { m = JSON.parse(s); } catch { return; }
      if (clients.get(userId) !== c || c.ws !== ws) return;
      // Re-check the account on every action, so a ban takes effect at once.
      const fresh = stmt.getUser.get(userId);
      const st = restriction(fresh, c.ip);
      if (st) return stopUser(userId, st.e, st.msg);
      switch (m.t) {
        case "find":
          if (c.chatId) endChat(c.chatId, userId, "left");
          c.interests = Array.isArray(m.it) ? [...new Set(m.it.map(Number).filter((x) => INTEREST_IDS.has(x)))].slice(0, 6) : [];
          c.state = "searching"; c.searchSince = now(); queue.add(userId);
          send(ws, { t: "searching" });
          matchmaker();
          break;
        case "cancel": queue.delete(userId); if (c.state === "searching") c.state = "idle"; break;
        case "msg": handleMsg(c, m); break;
        case "typ": { const r = c.chatId && rooms.get(c.chatId); if (r) sendTo(peerOf(r, userId), { t: "typ", on: !!m.on }); break; }
        case "end": queue.delete(userId); if (c.chatId) endChat(c.chatId, userId, "left"); c.state = "idle"; break;
        case "report": handleReport(c, m); break;
        case "block": handleBlock(c); break;
      }
    });

    ws.on("close", () => {
      if (clients.get(userId) !== c || c.ws !== ws) return;
      c.away = true;
      queue.delete(userId);
      const r = c.chatId && rooms.get(c.chatId);
      if (r) sendTo(peerOf(r, userId), { t: "away" });
      c.graceTimer = setTimeout(() => {
        if (!c.away) return;
        if (c.chatId) endChat(c.chatId, userId, "disconnected");
        clients.delete(userId);
      }, GRACE_MS);
    });
  }

  setInterval(matchmaker, 1000);
  setInterval(() => { const n = onlineCount(); for (const c of clients.values()) if (!c.away) send(c.ws, { t: "count", n }); }, 10000);
  return wss;
}
