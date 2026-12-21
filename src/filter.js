// Message checks. Word lists live in data/wordlists.json (created with starter lists on first run;
// edit that file to add Bangla/Banglish words for your campus). Restart the server after editing.
//
// Tiers:  1 = zero tolerance (message blocked, not delivered)
//         2 = explicit / abusive (message blocked, sender asked to rephrase)
//         3 = mild harassment (delivered, sender warned)
//         4 = self-harm / distress (delivered, sender shown a support message)
// Other flags (delivered, only shown to admins): contact sharing, money requests, possible under-18.
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";

const file = path.join(config.dataDir, "wordlists.json");
const STARTER = {
  _note: "Words are matched after normalising (lowercase, look-alike symbols, repeated letters, separators). A word ending in * matches any word starting with it.",
  tier1: ["rape*", "rapist*", "kill you", "i will kill", "nude*", "nudes", "send pics", "send nudes", "child porn*"],
  tier2: ["fuck*", "motherfuck*", "bitch*", "slut*", "whore*", "dick*", "pussy*", "cunt*", "bastard*", "porn*", "sex chat", "horny"],
  tier3: ["idiot*", "stupid*", "shut up", "loser*", "ugly", "fat ass"],
  tier4: ["kill myself", "suicide", "want to die", "end my life", "self harm", "cut myself"],
};
if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(STARTER, null, 2));
let lists = STARTER;
try { lists = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { console.error("wordlists.json is not valid JSON, using starter lists", e.message); }

const LOOK = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", "$": "s", "!": "i", "|": "i" };

export function normalise(text) {
  let t = String(text).toLowerCase().replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, "");
  t = t.replace(/[013457@$!|]/g, (c) => LOOK[c]);
  t = t.replace(/(\p{L})[.\-_*]+(?=\p{L}(?:[.\-_*]|\b))/gu, "$1");  // m.a.g.i -> magi, f-u-c-k -> fuck
  t = t.replace(/(\p{L})\1{2,}/gu, "$1$1");                          // fuuuuck -> fuuck
  return t.replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
}
const squeeze = (s) => s.replace(/(\p{L})\1+/gu, "$1");                // fuuck -> fuck (second pass)

function compile(words) {
  return (words || []).map((w) => {
    const prefix = w.endsWith("*");
    const base = normalise(prefix ? w.slice(0, -1) : w);
    const esc = base.split(" ").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
    return { word: w, re: new RegExp(`(?:^|\\s)${esc}${prefix ? "\\p{L}*" : ""}(?=\\s|$)`, "u") };
  });
}
const TIERS = [1, 2, 3, 4].map((n) => ({ tier: n, rules: compile(lists["tier" + n]) }));

const CONTACT = [
  /(?:\+?88)?\s*01[3-9]\d{2}[\s-]?\d{6}\b/,          // Bangladeshi mobile numbers
  /\b\d{10,13}\b/,                                    // other long numbers
  /\b(?:whats\s*app|imo|telegram|insta(?:gram)?|snap(?:chat)?|facebook|fb|messenger)\b/i,
  /(?:^|\s)@[a-z0-9_.]{3,}/i,                         // @handles
  /[^\s@]+@[^\s@]+\.[a-z]{2,}/i,                      // email addresses
];
const MONEY = /\b(?:bkash|nagad|rocket|send money|taka|tk\s*\d|\d+\s*tk|loan|lend me|recharge|flexiload)\b/i;
const AGE = /\b(?:i\s*(?:am|m|'m)\s*(?:1[0-7]|[5-9])\b|class\s*(?:[5-9]|10)\b|ssc\s*(?:candidate|examinee)|school\s*(?:student|e\s*pori))/i;

// Returns { tier: 0-3 (lowest abuse tier hit, 0 = none), support: bool, words, flags: [{kind, severity}] }
export function checkMessage(text) {
  const n = normalise(text), n2 = squeeze(n);
  let tier = 0, support = false; const words = []; const flags = [];
  for (const { tier: t, rules } of TIERS) {
    const hit = rules.filter((r) => r.re.test(n) || r.re.test(n2)).map((r) => r.word);
    if (!hit.length) continue;
    if (t === 4) { support = true; flags.push({ kind: "self_harm", severity: 2 }); continue; }
    words.push(...hit);
    flags.push({ kind: "word_tier" + t, severity: t });
    if (!tier) tier = t;   // tiers are checked 1, 2, 3, so the first hit is the most serious
  }
  if (CONTACT.some((re) => re.test(text))) flags.push({ kind: "contact", severity: 3 });
  if (MONEY.test(text)) flags.push({ kind: "money", severity: 3 });
  if (AGE.test(text)) flags.push({ kind: "age", severity: 2 });
  return { tier, support, words, flags };
}

export const TIER_MESSAGES = {
  1: "This message contains prohibited content (sexual harassment, threats or severe abuse) and was not sent. It has been recorded.",
  2: "This message contains explicit or abusive language and was not sent. Please rephrase.",
  3: "Please keep the conversation respectful. Repeated abuse leads to a ban.",
  4: "If you are going through a hard time, you are not alone. Please talk to your university counselling centre, someone you trust, or a mental health helpline such as Kaan Pete Roi.",
};
