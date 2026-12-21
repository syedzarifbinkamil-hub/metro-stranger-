# Campus Chat

Anonymous one-to-one text chat for students. There is no signup: a student accepts the rules and
gets an anonymous account automatically. Students see each other only as "Stranger".

Behind the scenes, every account has a hidden internal ID and a generated fake name (e.g.
"Quiet Falcon 4821"). Every message is stored together with the sender's IP address. Admins can
monitor chats, ban accounts, devices and IP addresses, and refer misconduct to the university.

## Run it locally

Needs Node.js 22 or newer (it uses the SQLite built into Node).

```powershell
npm install
copy .env.example .env      # then edit .env
npm run create-staff -- yourname admin    # prints a password for the admin panel
npm start                   # http://localhost:3000
```

- Student page: `http://localhost:3000`
- Admin panel: `http://localhost:3000/admin`
- Reset a staff password: run `npm run create-staff -- yourname admin` again
- Add a moderator: `npm run create-staff -- theirname moderator`
- Remove a staff member's access: `npm run create-staff -- theirname --disable`
- End-to-end test (with a local dev server running): `node test/e2e.mjs`. It only runs against localhost, and its test staff accounts are disabled when it finishes

To be two students at once in one browser, open the second one at `http://127.0.0.1:3000`: it has
its own cookies.

## How identity and bans work

| What | How |
|---|---|
| Account | Created when the student accepts the rules. Kept in a cookie for 1 year. Hidden internal ID (`u_…`) and fake name, both never sent to the student's browser |
| Device | A random device ID is kept in the browser (localStorage), plus a browser fingerprint hash (screen, timezone, language, browser) |
| IP address | Recorded for every connection (`ip_log`: first/last seen, count) and on every message |
| Account ban | Temporary or permanent. **Also bans the device ID**, so a new account from the same browser is refused |
| IP ban | Admin only. Temporary or permanent. Blocks new accounts **and** existing accounts on that IP. Staff are never IP-blocked |
| Ban evasion | A new account with the same browser fingerprint **and** IP as a banned account is flagged (not blocked) in the Flagged queue |
| Linked accounts | Each user's admin page lists other accounts with the same device, fingerprint or a shared IP |

**Be careful with IP bans:**
- Campus Wi-Fi and Bangladeshi mobile networks put many people behind one IP address, and mobile
  IPs change often. Banning a campus Wi-Fi IP blocks every student on it.
- The admin panel shows how many accounts used an IP in the last 30 days before you ban it. Prefer
  account and device bans, and keep IP bans short unless it's clearly one person's home connection.

**What anonymity means for evidence:** the university evidence package contains the fake name, the
IP addresses with exact times, the device and browser, and the frozen chat. To identify the actual
student, the university's IT department can match the IP and time against their Wi-Fi login
records. Outside the campus network, only the internet provider can, through a legal request.

## What gets recorded

- **Messages:** every message is stored with the sender's IP, encrypted with AES-256-GCM (key in
  `MESSAGE_KEY` or `data/secret.key`), and kept `RETENTION_DAYS` days. Chats with an open report are
  kept until the case is closed.
- **Filter tiers:** tier 1 (sexual harassment, threats) is blocked and counts as a strike, and 3
  strikes suspend the account automatically. Tier 2 (explicit) is blocked. Tier 3 (mild) is
  delivered with a warning. Self-harm words show a support message.
- **Flags for admins:** contact sharing, money requests and possible under-18 messages are delivered
  but flagged.
- **Reporting:** the report freezes a copy of the chat with a SHA-256 hash. For sexual harassment,
  threats or hate, the reported account is **suspended at once** until an admin decides.

## Admin panel

| Tab | What's there |
|---|---|
| Live | Every active chat, updating in real time. End chats, suspend users |
| Flagged | Chats the filter marked, and possible ban evasion |
| Reports | Frozen transcripts, history, decisions (dismiss, warn, temporary or permanent ban) |
| Search | Every message, by words, fake name, ID, IP, flag or date |
| All chats | Chat history |
| Users | Profiles: IPs, device, linked accounts, chats, reports, actions |
| IP bans | Look up an IP, see who used it, ban or unban it |
| Referrals | Referral to the university: requested by one admin, approved by a **second admin**, then a printable evidence package |
| Access log | Every chat opened, search, ban and export by staff |

Moderators can't see IP addresses, device details, the IP bans tab, referrals or the access log, and
can't ban permanently.

## Before going live

1. **University approval** for monitoring, IP logging and referrals, and the name of the office that
   receives referrals. Ask university IT whether they keep Wi-Fi login logs that can be matched to an
   IP and time.
2. **HTTPS:** run behind Nginx or Caddy with TLS, forwarding WebSocket upgrades for `/ws`. Set
   `TRUST_PROXY=true` (otherwise every visitor shows the proxy's IP) and `BASE_URL=https://…`.
3. **Message key:** set `MESSAGE_KEY` and back it up separately from the database.
4. **Backups:** back up `data/campus-chat.db` regularly.
5. **At least two admins**, because referrals need a second approver.
6. **Word lists:** add Bangla and Banglish words to `data/wordlists.json`, then restart.

## Limits to know about

- A determined person can get round device and IP bans: a new browser, incognito mode, or switching
  between Wi-Fi and mobile data. Bans stop most people. Evasion flags and linked accounts help catch
  the rest.
- Search decrypts messages to match text, so it scans up to the newest 20,000 matches per query.
- Matching state lives in memory, so it's one server process. That's enough for a few thousand people
  online at once.
- Not built yet: two-factor sign-in for staff, an appeal form, friends and reactions.
