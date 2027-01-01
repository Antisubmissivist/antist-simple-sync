// Makes the access token for your own server and the connection code for your devices.
// Usage: node server/make-code.mjs https://antist-simple-sync.<your name>.workers.dev
import { randomBytes } from "node:crypto";

const url = process.argv[2]?.replace(/\/+$/, "");
if (!url?.startsWith("https://")) {
  console.error("Usage: node server/make-code.mjs https://antist-simple-sync.<your name>.workers.dev");
  process.exit(1);
}
const token = randomBytes(32).toString("base64url");
console.log(`Access token, to paste when "wrangler secret put ACCESS_TOKEN" asks for it:\n\n${token}\n`);
console.log(`Connection code, to paste into the plugin's settings:\n\n${Buffer.from(JSON.stringify({ url, token })).toString("base64")}\n`);
console.log("Both work like a key to your storage. Keep them to yourself.");
