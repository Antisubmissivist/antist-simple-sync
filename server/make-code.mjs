// Makes the access token for your own server and the link for your devices.
// Usage: node server/make-code.mjs https://antist-simple-sync.<your name>.workers.dev
import { randomBytes } from "node:crypto";

const url = process.argv[2]?.replace(/\/+$/, "");
if (!url?.startsWith("https://")) {
  console.error("Usage: node server/make-code.mjs https://antist-simple-sync.<your name>.workers.dev");
  process.exit(1);
}
const token = randomBytes(32).toString("base64url");
console.log(`Access token, to paste when "wrangler secret put ACCESS_TOKEN" asks for it:\n\n${token}\n`);
const code = Buffer.from(JSON.stringify({ url, token })).toString("base64");
console.log(`Link, to open on your first device once the plugin is installed:\n\nobsidian://antist-simple-sync?code=${encodeURIComponent(code)}\n`);
console.log("Both work like a key to your storage. Keep them to yourself.");
