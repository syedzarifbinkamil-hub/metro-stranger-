// Create (or reset) a staff account for the admin panel.
//   npm run create-staff -- <username> <admin|moderator>   prints a new random password (run again to reset it)
//   npm run create-staff -- <username> --disable            removes their access and signs them out
import crypto from "node:crypto";
import { createStaff, disableStaff } from "./auth.js";

const [username, role = "admin"] = process.argv.slice(2);
if (!username) {
  console.log("Usage: npm run create-staff -- <username> <admin|moderator>\n       npm run create-staff -- <username> --disable");
  process.exit(1);
}
if (role === "--disable") {
  if (!disableStaff(username)) { console.error("No account named " + username); process.exit(1); }
  console.log(username + " can no longer sign in, and all their sessions were ended.");
  process.exit(0);
}
const password = process.env.STAFF_PASSWORD || crypto.randomBytes(9).toString("base64url");
try {
  createStaff(username, role, password);
  if (process.env.STAFF_QUIET) process.exit(0);
  console.log(`\n${role} account ready.\n  Username: ${username.toLowerCase()}\n  Password: ${password}\n\nSign in at /admin. Keep the password somewhere safe.`);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
