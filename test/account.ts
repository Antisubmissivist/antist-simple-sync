// A stand-in for a person's Cloudflare login, which answers like the real one did: see account.live.ts.
import { createHash, randomBytes } from "node:crypto";
import type { Ask } from "../src/plugin/cloudflare.ts";

export interface Binding { type: string; name: string; text?: string; [more: string]: unknown }
export interface Worker { created: number; code: string; bindings: Binding[]; classes: string[] }
export interface Owned { name: string; subdomain: string | null; workers: Map<string, Worker> }

const BACK = "https://antist.ai/simple-sync";

export class StandIn {
  readonly accounts = new Map<string, Owned>();
  /** Everything that was asked, as "METHOD /path". */
  readonly asked: string[] = [];
  /** Answers given instead, by the same text. */
  readonly instead = new Map<string, { status: number; text: string }>();
  /** Sign-ins that are still good. */
  readonly keys = new Set<string>();
  /** Told after a Worker was made, changed or deleted. */
  changed: (script: string, worker: Worker | null) => void = () => {};
  client = "d5d834e90b8ea55546f7982f6b863f0b";
  private readonly codes = new Map<string, string>();

  constructor(...names: string[]) {
    for (const name of names) this.accounts.set(createHash("md5").update(name).digest("hex"), { name, subdomain: name.toLowerCase().replace(/\W+/g, "-"), workers: new Map() });
  }

  owned(name: string): Owned {
    return [...this.accounts.values()].find((a) => a.name === name)!;
  }
  /** The Worker at an address, with the keys it accepts. */
  at(host: string): { worker: Worker; keys: string[] } | null {
    const [script, subdomain] = host.split(".");
    const worker = [...this.accounts.values()].find((a) => a.subdomain === subdomain)?.workers.get(script!);
    return worker === undefined ? null : { worker, keys: worker.bindings.filter((b) => b.type === "secret_text").map((b) => b.text!) };
  }

  /** What the person does in the browser: agrees, and is sent back with this. */
  agree(page: string): { code: string; state: string } {
    const q = new URL(page).searchParams;
    for (const [k, v] of Object.entries({ response_type: "code", client_id: this.client, redirect_uri: BACK, code_challenge_method: "S256", scope: "account-settings.read workers-scripts.admin" })) {
      if (q.get(k) !== v) throw new Error(`${k} is ${q.get(k)}`);
    }
    const code = randomBytes(8).toString("hex");
    this.codes.set(code, q.get("code_challenge")!);
    return { code, state: q.get("state")! };
  }

  readonly ask: Ask = async (method, url, body, key) => {
    const { host, pathname, search } = new URL(url);
    const where = pathname.replace("/client/v4", "");
    const what = `${method} ${where}`;
    this.asked.push(what);
    const other = this.instead.get(what);
    if (other) return other;
    const ok = (result: unknown, status = 200) => ({ status, text: JSON.stringify({ success: true, errors: [], result }) });
    const no = (status: number, code: number, message: string) => ({ status, text: JSON.stringify({ success: false, errors: [{ code, message }], result: null }) });
    const text = new TextDecoder().decode(body?.data);

    if (where.startsWith("/oauth2/")) {
      const f = new URLSearchParams(text);
      if (body?.type !== "application/x-www-form-urlencoded" || f.get("client_id") !== this.client) return { status: 401, text: '{"error":"invalid_client"}' };
      if (where === "/oauth2/revoke") return { status: this.keys.delete(f.get("token")!) ? 200 : 400, text: "" };
      const challenge = this.codes.get(f.get("code") ?? "");
      this.codes.delete(f.get("code") ?? "");
      if (challenge === undefined || f.get("redirect_uri") !== BACK || createHash("sha256").update(f.get("code_verifier") ?? "").digest("base64url") !== challenge) return { status: 400, text: '{"error":"invalid_grant"}' };
      const fresh = randomBytes(8).toString("hex");
      this.keys.add(fresh);
      return { status: 200, text: JSON.stringify({ access_token: fresh, expires_in: 3600, token_type: "bearer" }) };
    }
    if (where === "/ips") return ok({});
    if (key === undefined || !this.keys.has(key)) return no(401, 10000, "Authentication error");
    if (where === "/accounts") {
      const page = Number(new URLSearchParams(search).get("page"));
      return ok([...this.accounts].slice((page - 1) * 50, page * 50).map(([id, { name }]) => ({ id, name, type: "standard" })));
    }
    const [, id, rest] = /^\/accounts\/(\w+)\/workers\/(.*)$/.exec(where) ?? [];
    const account = this.accounts.get(id ?? "");
    if (!account) return no(403, 9109, "Unauthorized to access requested resource");
    if (rest === "subdomain") {
      if (method === "PUT") account.subdomain = (JSON.parse(text) as { subdomain: string }).subdomain;
      return account.subdomain === null ? no(404, 10007, "You do not have a workers.dev subdomain.") : ok({ subdomain: account.subdomain });
    }
    if (rest === "scripts") {
      return ok([...account.workers].map(([script, w]) => ({ id: script, created_on: new Date(w.created).toISOString(), handlers: ["fetch"], named_handlers: w.classes.map((name) => ({ name, handlers: ["class"] })) })));
    }
    const [, script, part] = /^scripts\/([\w-]+)(?:\/(\w+))?$/.exec(rest ?? "") ?? [];
    if (script === undefined) return no(404, 7003, `unexpected: ${what}`);
    const old = account.workers.get(script);
    if (method === "PUT" && part === undefined) {
      const sent = await new Response(body!.data, { headers: { "Content-Type": body!.type } }).formData();
      const meta = JSON.parse(sent.get("metadata") as string) as { bindings: Binding[]; keep_bindings?: string[]; migrations?: { steps: { new_sqlite_classes: string[] }[] } };
      if (old && meta.migrations) return no(400, 10074, "Cannot apply new-sqlite-class migration to class 'VaultObject' that is already depended on by existing Durable Objects");
      if (!old && !meta.migrations) return no(400, 10061, "Cannot create binding for class 'VaultObject' that is not currently configured to implement Durable Objects.");
      const kept = (old?.bindings ?? []).filter((b) => meta.keep_bindings?.includes(b.type) && !meta.bindings.some((n) => n.name === b.name));
      const worker: Worker = {
        created: old?.created ?? Date.now(), bindings: [...meta.bindings, ...kept], code: await (sent.get("worker.js") as File).text(),
        classes: old?.classes ?? meta.migrations!.steps.flatMap((s) => s.new_sqlite_classes),
      };
      account.workers.set(script, worker);
      this.changed(script, worker);
      return ok({ id: script });
    }
    if (!old) return no(404, 10007, "This Worker does not exist on your account.");
    if (method === "DELETE" && part === undefined) {
      account.workers.delete(script);
      this.changed(script, null);
      return ok({ id: "x" });
    }
    if (method === "GET" && part === "settings") return ok({ bindings: old.bindings.map(({ type, name, text }) => (type === "plain_text" ? { type, name, text } : { type, name })) });
    if (method === "PUT" && part === "secrets") {
      const one = JSON.parse(text) as Binding;
      old.bindings = [...old.bindings.filter((b) => b.name !== one.name), one];
      this.changed(script, old);
      return ok({ name: one.name, type: one.type }, 201);
    }
    if (method === "POST" && part === "subdomain") return ok(JSON.parse(text));
    return no(405, 10405, `unexpected: ${what}`);
  };
}
