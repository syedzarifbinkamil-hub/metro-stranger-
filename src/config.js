// All settings come from environment variables (see .env.example). Defaults are for local development.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Load .env if present (simple KEY=VALUE lines).
const envFile = path.join(root, ".env");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^"(.*)"$/, "$1");
  }
}


// The key that encrypts stored messages. Generated once for development and kept in data/secret.key.
// In production set MESSAGE_KEY (64 hex characters) and keep it out of the code repository.
// DATA_DIR moves the database, key and word lists elsewhere (e.g. a throwaway folder for tests).
const dataDir = path.resolve(root, process.env.DATA_DIR || "data");
fs.mkdirSync(dataDir, { recursive: true });
let key = process.env.MESSAGE_KEY;
if (!key) {
  const kf = path.join(dataDir, "secret.key");
  if (!fs.existsSync(kf)) fs.writeFileSync(kf, crypto.randomBytes(32).toString("hex"));
  key = fs.readFileSync(kf, "utf8").trim();
}

export const config = {
  root,
  dataDir,
  port: Number(process.env.PORT || 3000),
  appName: process.env.APP_NAME || "Campus Chat",
  baseUrl: (process.env.BASE_URL || "http://localhost:3000").replace(/\/+$/, ""),
  messageKey: Buffer.from(key, "hex"),
  retentionDays: Number(process.env.RETENTION_DAYS || 90),
  // Behind Nginx/Caddy/Cloudflare set TRUST_PROXY=true, so the real visitor IP is read from
  // X-Forwarded-For. Leave it false when Node faces the internet directly (the header could be faked).
  trustProxy: process.env.TRUST_PROXY === "true",
  // New anonymous accounts allowed per IP address per hour (slows down ban evasion).
  // Campus Wi-Fi often puts many students behind one IP, so keep this generous.
  newAccountsPerIpPerHour: Number(process.env.NEW_ACCOUNTS_PER_IP_PER_HOUR || 50),
  dev: process.env.NODE_ENV !== "production",
};

if (config.messageKey.length !== 32) throw new Error("MESSAGE_KEY must be 64 hex characters (32 bytes).");
