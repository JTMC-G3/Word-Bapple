// Sets the Word Quackle owner password.
//   npm run set-password            (asks for the password, hidden)
//   npm run set-password -- --remove
// Writes owner.json with a salted scrypt hash. The password itself is never saved,
// so owner.json is safe to commit even though the repo is public.
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const readline = require("readline");

const FILE = path.join(__dirname, "owner.json");
const N = 32768, r = 8, p = 1, KEYLEN = 32;

if (process.argv.includes("--remove")) {
  fs.writeFileSync(FILE, JSON.stringify({ password: null }, null, 2) + "\n");
  console.log("Owner password removed. Commit owner.json and restart the server.");
  process.exit(0);
}

let piped = null; // when input is piped in (not typed), read the lines from it
function ask(question) {
  if (!process.stdin.isTTY) {
    piped = piped || new Promise(res => { let d = ""; process.stdin.on("data", c => d += c); process.stdin.on("end", () => res(d.split(/\r?\n/))); });
    return piped.then(lines => lines.shift() || "");
  }
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = s => { if (s.includes(question)) rl.output.write(s); else rl.output.write("*".repeat(s.length ? 1 : 0)); };
    rl.question(question, answer => { rl.close(); process.stdout.write("\n"); resolve(answer); });
  });
}

(async () => {
  const pw = await ask("New owner password: ");
  if (pw.length < 8) { console.error("Use at least 8 characters (12+ is much safer, since the repo is public)."); process.exit(1); }
  const again = await ask("Type it again: ");
  if (pw !== again) { console.error("Those didn't match. Nothing was changed."); process.exit(1); }
  if (pw.length < 12) console.warn("Tip: a longer password (12+ characters) is much harder to guess.");
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, KEYLEN, { N, r, p, maxmem: 256 * N * r });
  const value = `scrypt:${N}:${r}:${p}:${salt.toString("base64")}:${hash.toString("base64")}`;
  fs.writeFileSync(FILE, JSON.stringify({ password: value }, null, 2) + "\n");
  console.log("Saved to owner.json (only a scrambled hash, not your password).");
  console.log("Next: commit and push owner.json, then restart the server.");
})();
