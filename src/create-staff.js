// Create (or reset) a staff account for the admin panel.
//   npm run create-staff -- <username> <admin|moderator>
// Prints a new random password. Run it again to reset the password.
import crypto from "node:crypto";
import { createStaff } from "./auth.js";

const [username, role = "admin"] = process.argv.slice(2);
if (!username) {
  console.log("Usage: npm run create-staff -- <username> <admin|moderator>");
  process.exit(1);
}
const password = process.env.STAFF_PASSWORD || crypto.randomBytes(9).toString("base64url");
try {
  createStaff(username, role, password);
  console.log(`\n${role} account ready.\n  Username: ${username.toLowerCase()}\n  Password: ${password}\n\nSign in at /admin. Keep the password somewhere safe.`);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
