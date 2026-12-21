// SQLite database (built into Node 22+). One file: data/campus-chat.db
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import crypto from "node:crypto";
import { config } from "./config.js";

export const db = new DatabaseSync(path.join(config.dataDir, "campus-chat.db"));
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  internal_id   TEXT PRIMARY KEY,            -- hidden id, never sent to students
  alias         TEXT NOT NULL UNIQUE,        -- generated fake name, e.g. "Quiet Falcon 4821" (admin panel only)
  device_id     TEXT,                        -- random id kept in the browser (localStorage)
  fingerprint   TEXT,                        -- hash of browser/screen/timezone details (weak, for linking only)
  user_agent    TEXT,
  first_ip      TEXT,
  last_ip       TEXT,
  role          TEXT NOT NULL DEFAULT 'student',   -- student | moderator | admin
  username      TEXT UNIQUE,                       -- staff accounts only
  password_hash TEXT,                              -- staff accounts only (scrypt)
  status        TEXT NOT NULL DEFAULT 'active',    -- active | suspended | banned
  banned_until  INTEGER,                           -- ms; NULL with status=banned = permanent
  ban_reason    TEXT,
  strikes       INTEGER NOT NULL DEFAULT 0,
  accepted_terms_at INTEGER,
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER
);
CREATE INDEX IF NOT EXISTS users_device ON users(device_id);
CREATE INDEX IF NOT EXISTS users_fp ON users(fingerprint);
-- Every IP address each account has used, with first/last time seen.
CREATE TABLE IF NOT EXISTS ip_log (
  user_id    TEXT NOT NULL REFERENCES users(internal_id),
  ip         TEXT NOT NULL,
  user_agent TEXT,
  first_seen INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL,
  hits       INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (user_id, ip)
);
CREATE INDEX IF NOT EXISTS ip_log_ip ON ip_log(ip, last_seen);
-- Bans on an IP address or a device id (in addition to account bans).
CREATE TABLE IF NOT EXISTS bans (
  kind       TEXT NOT NULL,     -- ip | device
  value      TEXT NOT NULL,
  until      INTEGER,           -- NULL = permanent
  reason     TEXT,
  user_id    TEXT,              -- the account this ban came from, if any
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (kind, value)
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(internal_id), created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chats (
  chat_id    TEXT PRIMARY KEY,
  user_a     TEXT NOT NULL REFERENCES users(internal_id),
  user_b     TEXT NOT NULL REFERENCES users(internal_id),
  shared     TEXT,                    -- JSON list of shared interest ids
  started_at INTEGER NOT NULL,
  ended_at   INTEGER,
  ended_by   TEXT,                    -- internal id, 'system' or 'admin:<id>'
  end_reason TEXT
);
CREATE INDEX IF NOT EXISTS chats_a ON chats(user_a);
CREATE INDEX IF NOT EXISTS chats_b ON chats(user_b);
CREATE INDEX IF NOT EXISTS chats_started ON chats(started_at);
CREATE TABLE IF NOT EXISTS messages (
  msg_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id     TEXT NOT NULL REFERENCES chats(chat_id),
  sender      TEXT NOT NULL REFERENCES users(internal_id),
  client_id   TEXT,
  ip          TEXT,                   -- sender's IP address when the message was sent
  text_enc    TEXT NOT NULL,          -- AES-256-GCM, see crypto.js
  sent_at     INTEGER NOT NULL,
  filter_tier INTEGER NOT NULL DEFAULT 0,  -- 0 clean, 1 blocked, 2 explicit, 3 mild, 4 support
  blocked     INTEGER NOT NULL DEFAULT 0   -- 1 = not delivered to the other person
);
CREATE INDEX IF NOT EXISTS messages_chat ON messages(chat_id, msg_id);
CREATE INDEX IF NOT EXISTS messages_sender ON messages(sender);
CREATE TABLE IF NOT EXISTS flags (
  flag_id  INTEGER PRIMARY KEY AUTOINCREMENT,
  msg_id   INTEGER REFERENCES messages(msg_id),   -- NULL for account-level flags
  chat_id  TEXT,                                  -- NULL for account-level flags
  user_id  TEXT NOT NULL,
  kind     TEXT NOT NULL,     -- word_tier1..3 | contact | money | age | self_harm | ban_evasion
  severity INTEGER NOT NULL,  -- 1 (highest) .. 4
  reviewed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS flags_open ON flags(reviewed, severity, created_at);
CREATE TABLE IF NOT EXISTS blocks (
  blocker TEXT NOT NULL, blocked TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (blocker, blocked)
);
CREATE TABLE IF NOT EXISTS reports (
  report_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id       TEXT NOT NULL REFERENCES chats(chat_id),
  reporter      TEXT NOT NULL,
  reported      TEXT NOT NULL,
  reason        TEXT NOT NULL,
  note          TEXT,
  snapshot_enc  TEXT NOT NULL,      -- frozen copy of the chat at report time (encrypted JSON)
  snapshot_hash TEXT NOT NULL,      -- SHA-256 of the plain snapshot JSON
  status        TEXT NOT NULL DEFAULT 'open',   -- open | dismissed | actioned
  created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS actions (
  action_id   INTEGER PRIMARY KEY AUTOINCREMENT,
  report_id   INTEGER,
  user_id     TEXT NOT NULL,
  staff_id    TEXT NOT NULL,
  decision    TEXT NOT NULL,   -- dismiss | warn | temp_ban | perm_ban | unban | suspend | end_chat | refer_university
  detail      TEXT,
  created_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS referrals (
  referral_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  report_id       INTEGER NOT NULL REFERENCES reports(report_id),
  user_id         TEXT NOT NULL,
  requested_by    TEXT NOT NULL,
  approved_by     TEXT,            -- must be a different admin
  sent_to         TEXT,
  status          TEXT NOT NULL DEFAULT 'pending',   -- pending | approved | rejected
  evidence_hash   TEXT,
  created_at      INTEGER NOT NULL,
  approved_at     INTEGER
);
CREATE TABLE IF NOT EXISTS access_log (
  log_id   INTEGER PRIMARY KEY AUTOINCREMENT,
  staff_id TEXT NOT NULL,
  action   TEXT NOT NULL,   -- open_chat | watch_chat | search | view_user | reveal_identity | ban | refer | ...
  target   TEXT,
  detail   TEXT,
  at       INTEGER NOT NULL
);
`);

export const now = () => Date.now();
export const randomId = (prefix, bytes = 6) => prefix + crypto.randomBytes(bytes).toString("hex");
export const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

export function logAccess(staffId, action, target = null, detail = null) {
  db.prepare("INSERT INTO access_log (staff_id, action, target, detail, at) VALUES (?, ?, ?, ?, ?)")
    .run(staffId, action, target, detail == null ? null : (typeof detail === "string" ? detail : JSON.stringify(detail)), now());
}
