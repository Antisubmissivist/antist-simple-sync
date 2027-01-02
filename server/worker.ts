import { DurableObject } from "cloudflare:workers";
import { type Message, pack, unpack } from "../src/core/wire.ts";
import { Moved, type Sql, Store } from "./store.ts";

/** Besides `ACCESS_TOKEN`, every device that joined by signing in has a key of its own, `ACCESS_TOKEN_...`. */
interface Env { VAULT: DurableObjectNamespace<VaultObject>; ACCESS_TOKEN: string }

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const op = /^\/v1\/(\w+)$/.exec(url.pathname)?.[1];
    if (op === undefined || request.method !== "POST") return new Response("not found", { status: 404 });
    if (!(await allowed(request.headers.get("authorization") ?? "", env))) {
      return new Response("not allowed", { status: 401 });
    }
    try {
      return await env.VAULT.get(env.VAULT.idFromName("main")).fetch(request);
    } catch (e) {
      // With the free quota used up the object does not even start. Uncaught, this would reach the
      // device as an error page that does not say why.
      console.error("start", e);
      return new Response(e instanceof Error ? e.message : "failed", { status: 503 });
    }
  },
};

async function allowed(header: string, env: Env): Promise<boolean> {
  const digest = (s: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  const given = await digest(header);
  let isKnown = false;
  for (const [name, token] of Object.entries(env) as [string, unknown][]) {
    if (!/^ACCESS_TOKEN(_|$)/.test(name) || typeof token !== "string" || token === "") continue;
    if (crypto.subtle.timingSafeEqual(given, await digest(`Bearer ${token}`))) isKnown = true;
  }
  return isKnown;
}

export class VaultObject extends DurableObject<Env> {
  private readonly store: Store;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const toBytes = (v: unknown) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v);
    const sql: Sql = {
      run: <T>(query: string, ...params: (string | number | null | Uint8Array)[]) =>
        ctx.storage.sql.exec(query, ...params).toArray()
          .map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, toBytes(v)])) as T),
      transaction: (work) => ctx.storage.transactionSync(work),
    };
    this.store = new Store(sql);
  }

  override async fetch(request: Request): Promise<Response> {
    const op = new URL(request.url).pathname.split("/").pop()!;
    let message: Message<unknown>;
    try {
      message = unpack(new Uint8Array(await request.arrayBuffer()));
    } catch {
      return new Response("bad message", { status: 400 });
    }
    try {
      const { header, blobs } = this.store.handle(op, message);
      return new Response(pack(header, blobs), {
        headers: { "content-type": "application/octet-stream", "x-now": String(Date.now()) },
      });
    } catch (e) {
      if (e instanceof Moved) return new Response(e.message, { status: 409 });
      console.error(op, e);
      return new Response(e instanceof Error ? e.message : "failed", { status: 500 });
    }
  }
}
