// A stand-in for Cloudflare on this computer. It checks the sum, takes the uploaded program and really runs
// it with Cloudflare's own local runtime. Nothing leaves the computer.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";

const WRANGLER = resolve("node_modules/wrangler/bin/wrangler.js");
const sha = (b) => createHash("sha256").update(b).digest();
const [K, G] = [1000, 2000]; // what the real one asked for on 2027-01-01

/** The clouds run on the ports after `port`. */
export async function fakeCloudflare(port, folder) {
  const asked = [];
  const running = new Map();
  const challenges = new Map();
  const accounts = new Map();
  const answer = (r, status, result, message) => {
    r.statusCode = status;
    r.setHeader("content-type", "application/json");
    r.end(JSON.stringify({ success: status === 200, errors: message ? [{ code: status, message }] : [], result }));
  };
  const server = createServer(async (q, r) => {
    const parts = [];
    for await (const c of q) parts.push(c);
    const body = Buffer.concat(parts);
    const what = `${q.method} ${q.url}`;
    asked.push(what);
    try {
      if (what === "GET /ips") return answer(r, 200, {});
      if (what === "POST /provisioning/previews/challenge") {
        const token = randomBytes(8).toString("hex");
        challenges.set(token, randomBytes(32));
        return answer(r, 200, { challengeToken: token, seed: challenges.get(token).toString("base64url"), k: K, g: G, s: 16 });
      }
      if (what === "POST /provisioning/previews") {
        const o = JSON.parse(body);
        if (o.acceptTermsOfService !== "yes" || !o.termsOfService || !o.privacyPolicy) return answer(r, 400, null, "terms");
        const sums = Buffer.from(o.solution.checkpoints, "base64");
        let good = sums.length === (K + 1) * 32 && sha(challenges.get(o.challengeToken)).equals(sums.subarray(0, 32));
        for (const i of [0, 1, 499, K - 1]) {
          let hash = sums.subarray(i * 32, i * 32 + 32);
          for (let j = 0; j < G; j++) hash = sha(hash);
          good &&= hash.equals(sums.subarray(i * 32 + 32, i * 32 + 64));
        }
        if (!good) return answer(r, 400, null, "wrong solution");
        const id = randomBytes(16).toString("hex");
        const apiToken = randomBytes(8).toString("hex");
        accounts.set(id, { apiToken, port: port + accounts.size + 1 });
        return answer(r, 200, { account: { id, apiToken }, claim: { url: "https://dash.cloudflare.com/claim-preview?claimToken=test", expiresAt: new Date(Date.now() + 3600_000).toISOString() } });
      }
      const [, id, rest] = /^\/accounts\/(\w+)\/(.*)$/.exec(q.url) ?? [];
      const account = accounts.get(id);
      if (q.headers.authorization !== `Bearer ${account?.apiToken}`) return answer(r, 403, null, "no access");
      if (q.method === "GET" && rest === "workers/subdomain") return answer(r, 200, { subdomain: String(account.port) });
      if (q.method === "POST" && rest === "workers/scripts/antist-simple-sync/subdomain") return answer(r, 200, JSON.parse(body));
      if (q.method === "PUT" && rest === "workers/scripts/antist-simple-sync") {
        const form = await new Response(body, { headers: { "Content-Type": q.headers["content-type"] } }).formData();
        const { main_module, compatibility_date, bindings, migrations } = JSON.parse(form.get("metadata"));
        const home = resolve(folder, `cloud-${account.port}`);
        mkdirSync(home, { recursive: true });
        writeFileSync(join(home, main_module), await form.get(main_module).text());
        writeFileSync(join(home, "wrangler.json"), JSON.stringify({
          name: "antist-simple-sync", main: main_module, no_bundle: true, compatibility_date,
          durable_objects: { bindings: bindings.filter((b) => b.type === "durable_object_namespace").map(({ name, class_name }) => ({ name, class_name })) },
          migrations: migrations.steps.map((step) => ({ tag: migrations.new_tag, ...step })),
        }));
        writeFileSync(join(home, ".dev.vars"), bindings.filter((b) => b.type === "secret_text").map((b) => `${b.name}=${b.text}\n`).join(""));
        running.set(account.port, spawn(process.execPath, [WRANGLER, "dev", "--local", "--ip", "127.0.0.1", "--port", String(account.port), "--inspector-port", String(account.port + 1000), "--log-level", "warn", "--config", join(home, "wrangler.json")],
          { stdio: "ignore", env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1", CLOUDFLARE_API_TOKEN: "" } }));
        return answer(r, 200, { id: "antist-simple-sync" });
      }
      answer(r, 404, null, `unexpected: ${what}`);
    } catch (e) {
      answer(r, 500, null, String(e));
    }
  });
  await new Promise((ok) => server.listen(port, "127.0.0.1", ok));
  /** As when nobody has confirmed in time. Ends only the process started above, with its children. */
  const remove = (cloud) => {
    spawnSync("taskkill", ["/T", "/F", "/PID", String(running.get(cloud).pid)], { stdio: "ignore", timeout: 10_000 });
    running.delete(cloud);
  };
  return { asked, accounts, remove, close: () => { [...running.keys()].forEach(remove); server.close(); server.closeAllConnections(); } };
}
