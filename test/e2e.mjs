// End-to-end test against a running LOCAL dev server (npm start):  node test/e2e.mjs
// Only runs against localhost. Its staff accounts get random passwords each run and are
// disabled again when the test ends, so it never leaves working admin logins behind.
// Two anonymous students chat, one harasses and is reported; admins review, ban (account + device),
// ban an IP, catch a ban-evasion attempt, and refer the case with an evidence package.
import WebSocket from "ws";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";

const BASE = process.env.BASE || "http://localhost:3000";
if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(BASE).hostname)) {
  console.error("Refusing to run: this test creates staff accounts and must only run against a local dev server.");
  process.exit(1);
}
let passed = 0;
const ok = (cond, label) => { assert.ok(cond, label); passed++; console.log("  ✓ " + label); };
const rnd = () => crypto.randomBytes(16).toString("hex");

// Staff accounts (created directly in the database, like `npm run create-staff`), with a
// random password per run, and disabled again however the test ends.
const STAFF = [["test-admin1", "admin"], ["test-admin2", "admin"], ["test-mod", "moderator"]];
const staffPass = Object.fromEntries(STAFF.map(([u]) => [u, crypto.randomBytes(18).toString("base64url")]));
const disableStaff = () => { for (const [u] of STAFF) try { execFileSync(process.execPath, ["src/create-staff.js", u, "--disable"], { stdio: "ignore" }); } catch { /* ignore */ } };
process.on("exit", disableStaff);
process.on("SIGINT", () => process.exit(130));
for (const [u, role] of STAFF) {
  execFileSync(process.execPath, ["src/create-staff.js", u, role], { env: { ...process.env, STAFF_PASSWORD: staffPass[u], STAFF_QUIET: "1" } });
}

const post = (cookie, path, body) => fetch(BASE + path, { method: "POST", headers: { cookie: cookie || "", "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
const call = (cookie, path, body) => (body ? post(cookie, path, body) : fetch(BASE + path, { headers: { cookie } })).then((r) => r.json());
async function start(device = rnd(), fp = rnd()) {
  const r = await post("", "/api/start", { accept_terms: true, device, fp });
  const j = await r.json();
  return { ...j, cookie: (r.headers.get("set-cookie") || "").split(";")[0], device, fp };
}
async function staff(username) {
  const r = await post("", "/api/staff/login", { username, password: staffPass[username] });
  assert.ok(r.ok, "staff login " + username);
  return r.headers.get("set-cookie").split(";")[0];
}

function socket(cookie) {
  const ws = new WebSocket(BASE.replace("http", "ws") + "/ws", { headers: { cookie } });
  const inbox = [], waiters = [];
  ws.on("message", (d) => {
    const s = d.toString(); if (s === "pong") return;
    const m = JSON.parse(s); inbox.push(m);
    for (const w of [...waiters]) if (w.test(m)) { waiters.splice(waiters.indexOf(w), 1); w.res(m); }
  });
  return {
    ws, send: (o) => ws.send(JSON.stringify(o)),
    wait: (t, ms = 8000) => new Promise((res, rej) => {
      const test = (m) => m.t === t;
      const found = inbox.find(test); if (found) { inbox.splice(inbox.indexOf(found), 1); return res(found); }
      waiters.push({ test, res: (m) => { inbox.splice(inbox.indexOf(m), 1); res(m); } });
      setTimeout(() => rej(new Error("timeout waiting for " + t)), ms);
    }),
    open: () => new Promise((res) => ws.on("open", res)),
  };
}

console.log("Anonymous accounts");
ok((await (await post("", "/api/start", { accept_terms: false, device: rnd() })).json()).error === "terms", "rules must be accepted");
const alice = await start(), bob = await start();
ok(alice.ok && alice.cookie && bob.ok, "Start creates an account with no email");
const me = await call(alice.cookie, "/api/me");
ok(me.signedIn && !JSON.stringify(me).includes("u_") && !/alias/.test(JSON.stringify(me)), "student page never receives the hidden id or fake name");
ok((await (await post("", "/api/staff/login", { username: "test-admin1", password: "wrong" })).json()).error === "wrong", "staff login rejects a wrong password");
const admin1 = await staff("test-admin1"), admin2 = await staff("test-admin2"), mod = await staff("test-mod");

console.log("Matching and chat");
const A = socket(alice.cookie), B = socket(bob.cookie);
await Promise.all([A.open(), B.open()]);
await A.wait("hello"); await B.wait("hello");
A.send({ t: "find", it: [7, 9] }); B.send({ t: "find", it: [7, 5] });
const [mA] = await Promise.all([A.wait("match"), B.wait("match")]);
ok(mA.shared.includes(7) && !JSON.stringify(mA).includes("u_"), "matched on shared interest, no ids sent");
A.send({ t: "msg", id: "1", x: "hi! which dept are you in?" });
await A.wait("ack");
ok((await B.wait("msg")).x === "hi! which dept are you in?", "message delivered");
B.send({ t: "msg", id: "2", x: "send nudes" });
ok((await B.wait("err")).tier === 1, "zero-tolerance message is blocked");
B.send({ t: "msg", id: "3", x: "give me your whatsapp 01712345678" });
await B.wait("ack"); await A.wait("msg");

console.log("Admin monitoring");
const live = await call(admin1, "/api/admin/live");
const chat = live.chats[0];
ok(chat && chat.user_a.alias && chat.user_a.last_ip, "admin sees live chat with fake names and IPs");
const modChat = (await call(mod, "/api/admin/live")).chats[0];
ok(modChat.user_a.alias && !modChat.user_a.last_ip, "moderator sees fake names but not IPs");
const tr = await call(admin1, "/api/admin/chats/" + chat.chat_id);
ok(tr.messages.length === 3 && tr.messages.every((m) => m.ip), "every stored message has the sender's IP");
ok((await call(alice.cookie, "/api/admin/live")).error === "staff_only", "students cannot open the admin API");
const bobId = tr.messages.find((m) => m.text === "send nudes").sender;
const bobUser = await call(admin1, "/api/admin/users/" + bobId);
ok(bobUser.ips.length === 1 && bobUser.device.device_id === bob.device, "admin sees the account's IP history and device");
ok(bobUser.linked.some((l) => l.why.includes("shared IP")), "linked accounts found by shared IP");
const s1 = await call(admin1, "/api/admin/search?user=" + encodeURIComponent(bobUser.user.alias));
ok(s1.results.length === 2, "search by fake name finds that account's messages");

console.log("Report → suspension → ban (account + device) → evasion → IP ban → referral");
A.send({ t: "report", r: "sexual_harassment", note: "asked for nudes and my number" });
await A.wait("reported");
ok((await B.wait("stopped")).e === "suspended", "reported student is suspended immediately");
const rep = (await call(admin1, "/api/admin/reports?status=open")).reports[0];
ok((await call(admin1, "/api/admin/reports/" + rep.report_id)).hash_ok, "frozen transcript verified by hash");
ok((await call(admin1, "/api/admin/reports/" + rep.report_id + "/decision", { decision: "perm_ban", note: "Sexual harassment" })).ok, "admin bans permanently");
const again = await start(bob.device, rnd());
ok(again.error === "banned", "new account from the banned device is refused");
const evader = await start(rnd(), bob.fp);
ok(evader.ok, "new account with a fresh device id is allowed");
const flags = await call(admin1, "/api/admin/flags");
ok(flags.flags.some((f) => f.kinds.includes("ban_evasion")), "…but flagged as possible ban evasion (same browser + IP)");
const myIp = bobUser.ips[0].ip;
const ipCheck = await call(admin1, "/api/admin/ip/" + encodeURIComponent(myIp));
ok(ipCheck.accounts_30d >= 3, "IP lookup shows how many accounts share the IP");
const ipBan = await call(admin1, "/api/admin/ip-bans", { ip: ipCheck.ip, days: 1, reason: "test" });
ok(ipBan.ok, "admin bans the IP");
ok((await start()).error === "banned", "nobody can start from a banned IP");
ok((await call(alice.cookie, "/api/me")).restricted?.e === "banned", "existing accounts on that IP are blocked too");
ok((await call(admin1, "/api/admin/live")).ok, "staff are never blocked by IP bans");
ok((await call(admin1, "/api/admin/ip-bans/remove", { ip: ipCheck.ip })).ok, "admin lifts the IP ban");
ok((await call(alice.cookie, "/api/me")).restricted === null, "access is back after the IP ban is lifted");
ok((await call(admin1, "/api/admin/reports/" + rep.report_id + "/refer", { sent_to: "Sexual Harassment Complaint Committee" })).ok, "admin requests university referral");
const ref = (await call(admin1, "/api/admin/referrals")).referrals.find((x) => x.report_id === rep.report_id);
ok((await call(admin1, `/api/admin/referrals/${ref.referral_id}/approve`, {})).error === "second_admin_required", "same admin cannot approve their own referral");
ok((await call(admin2, `/api/admin/referrals/${ref.referral_id}/approve`, {})).ok, "second admin approves");
const ev = await (await fetch(`${BASE}/api/admin/referrals/${ref.referral_id}/evidence`, { headers: { cookie: admin2 } })).text();
ok(ev.includes(bobUser.user.alias) && ev.includes(myIp) && ev.includes("send nudes") && ev.includes("Matches the hash"), "evidence package has alias, IPs, transcript and integrity check");
const log = await call(admin1, "/api/admin/log");
ok(["open_chat", "view_user", "ip_ban", "ip_unban", "export_evidence"].every((a) => log.log.some((l) => l.action === a)), "access log recorded staff actions");

A.ws.close();
console.log(`\nAll ${passed} checks passed.`);
process.exit(0);
