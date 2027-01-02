// A stand-in for Cloudflare on this computer. It takes the uploaded programs and really runs them with
// Cloudflare's own local runtime. Nothing leaves the computer.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { StandIn } from "../account.ts";

const WRANGLER = resolve("node_modules/wrangler/bin/wrangler.js");

/** The interface is at `port`, the vaults below it at `/at/<script>.<subdomain>`; they run on the ports after it. */
export async function fakeCloudflare(port, folder, ...accounts) {
  const account = new StandIn(...accounts);
  const running = new Map();
  let ports = port;
  const stop = (script) => {
    const { pid } = running.get(script).child;
    // Ends only the process started below, with its children.
    spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", timeout: 10_000 });
  };
  account.changed = (script, worker) => {
    const at = running.get(script)?.port ?? ++ports;
    if (running.has(script)) stop(script);
    running.delete(script);
    if (worker === null) return;
    const home = resolve(folder, `cloud-${script}`);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "worker.js"), worker.code);
    writeFileSync(join(home, "wrangler.json"), JSON.stringify({
      name: script, main: "worker.js", no_bundle: true, compatibility_date: "2026-12-01",
      durable_objects: { bindings: [{ name: "VAULT", class_name: "VaultObject" }] }, migrations: [{ tag: "v1", new_sqlite_classes: worker.classes }],
    }));
    writeFileSync(join(home, ".dev.vars"), worker.bindings.filter((b) => b.type === "secret_text").map((b) => `${b.name}=${b.text}\n`).join(""));
    const child = spawn(process.execPath, [WRANGLER, "dev", "--local", "--ip", "127.0.0.1", "--port", String(at), "--inspector-port", String(at + 1000), "--log-level", "warn", "--config", join(home, "wrangler.json")],
      { stdio: "ignore", env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1", CLOUDFLARE_API_TOKEN: "" } });
    running.set(script, { child, port: at });
  };
  const server = createServer(async (q, r) => {
    const parts = [];
    for await (const c of q) parts.push(c);
    const data = new Uint8Array(Buffer.concat(parts));
    const [, script, rest] = /^\/at\/([\w-]+)\.[\w-]+(\/.*)$/.exec(q.url) ?? [];
    try {
      if (script === undefined) {
        const { status, text } = await account.ask(q.method, `http://127.0.0.1:${port}${q.url}`, data.length ? { type: q.headers["content-type"], data } : undefined, q.headers.authorization?.slice(7));
        r.writeHead(status, { "content-type": "application/json" }).end(text);
        return;
      }
      const vault = running.get(script);
      if (!vault) return void r.writeHead(404).end("There is nothing here yet");
      const reply = await fetch(`http://127.0.0.1:${vault.port}${rest}`, { method: q.method, body: data, headers: { authorization: q.headers.authorization ?? "" } });
      const now = reply.headers.get("x-now");
      r.writeHead(reply.status, now === null ? {} : { "x-now": now }).end(Buffer.from(await reply.arrayBuffer()));
    } catch {
      r.writeHead(503).end("not yet");
    }
  });
  await new Promise((ok) => server.listen(port, "127.0.0.1", ok));
  return { account, close: () => { [...running.keys()].forEach(stop); server.close(); server.closeAllConnections(); } };
}
