// The person's own Cloudflare account: signing in, and the vaults that are kept there. Every vault is a
// Worker of its own, so that one can be added or deleted without touching the others.
// https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/
import { toBase64 } from "../core/crypto.ts";

type Method = "GET" | "POST" | "PUT" | "DELETE";
/** One question to Cloudflare. Throws only if no answer came back. */
export type Ask = (method: Method, url: string, body?: Body, key?: string) => Promise<{ status: number; text: string }>;
interface Body { type: string; data: Uint8Array<ArrayBuffer> }

interface Binding { type: string; name: string; text?: string }
/** What runs in the cloud: `server/`, packed by the build together with its settings. */
export interface Program { code: string; compatibility_date: string; bindings: Binding[]; migrations: object }

export interface Account { id: string; name: string }
/**
 * A vault in the account. `name` is null if it was made before vaults had names. `into` is the address of the
 * vault that its notes were put into, or null.
 */
export interface Kept { account: Account; script: string; url: string; name: string | null; into: string | null; created: number; version: number }
/** `unread` are accounts whose vaults could not be looked up. That must be said, or a vault seems to be missing. */
export interface Found { vaults: Kept[]; accounts: Account[]; unread: Account[] }
/** What a device needs in order to sync, besides the password. */
export interface Place { url: string; token: string }

/** Cloudflare said no, or something unexpected. */
export class Refused extends Error {
  readonly status: number;
  readonly code: number | undefined;
  constructor(status: number, code?: number, message = "") {
    super([status, code, message].filter(Boolean).join(" "));
    this.status = status;
    this.code = code;
  }
  /** Signing in again helps. */
  get isSignedOut(): boolean {
    return this.status === 401 || this.code === 9109 || this.code === 10000;
  }
}

/** Registered at Cloudflare. Not a secret: what protects a sign-in is its `verifier`, which only this device knows. */
const CLIENT = "d5d834e90b8ea55546f7982f6b863f0b";
/** Cloudflare only returns to addresses with http or https, so this page does nothing but open Obsidian. */
const BACK = "https://antist.ai/simple-sync";
/** To find the accounts, and to read, add and delete Workers. Cloudflare has nothing narrower that can delete one. */
const SCOPES = ["account-settings.read", "workers-scripts.admin"];
/** So long, in milliseconds, a sign-in may take. */
const PATIENCE = 30 * 60_000;

/** How Cloudflare calls a Worker or an address that does not exist. */
const MISSING = 10007;
const NAME = "antist-simple-sync";
const utf8 = new TextEncoder();
const random = (bytes: number) => crypto.getRandomValues(new Uint8Array(bytes));
const hex = (bytes: number) => [...random(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const forUrl = (bytes: Uint8Array) => toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
const secret = () => forUrl(random(32));

/** A sign-in under way. Survives a restart of the app, because a phone may end it while the browser is open. */
export interface SigningIn { url: string; state: string; verifier: string; until: number }

export class Cloudflare {
  /** Replaced in tests. */
  api = "https://api.cloudflare.com/client/v4";
  dash = "https://dash.cloudflare.com";
  client = CLIENT;
  address = (script: string, subdomain: string): string => `https://${script}.${subdomain}.workers.dev`;
  private readonly ask: Ask;

  constructor(ask: Ask) {
    this.ask = ask;
  }

  /** `url` is the page on which the person signs in and agrees. */
  async begin(): Promise<SigningIn> {
    const [state, verifier] = [forUrl(random(24)), forUrl(random(48))];
    const challenge = forUrl(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(verifier))));
    const query = new URLSearchParams({
      response_type: "code", client_id: this.client, redirect_uri: BACK, scope: SCOPES.join(" "), state,
      code_challenge: challenge, code_challenge_method: "S256",
    });
    return { url: `${this.dash}/oauth2/auth?${query}`, state, verifier, until: Date.now() + PATIENCE };
  }

  /** With the code that came back from that page. */
  async finish({ verifier }: SigningIn, code: string): Promise<Session> {
    const { status, text } = await this.post("token", { grant_type: "authorization_code", code, redirect_uri: BACK, code_verifier: verifier });
    let answer: { access_token?: string; scope?: string; error?: string } = {};
    try {
      answer = JSON.parse(text) as typeof answer;
    } catch { /* the status says it */ }
    if (status !== 200 || !answer.access_token) throw new Refused(status, undefined, answer.error);
    const key = answer.access_token;
    return new Session(this, this.ask, key, () => this.post("revoke", { token: key }));
  }

  /** Whether the internet works, as opposed to the one address of the cloud. */
  online(): Promise<boolean> {
    return this.ask("GET", `${this.api}/ips`).then((r) => r.status === 200, () => false);
  }

  private post(what: string, fields: Record<string, string>): Promise<{ status: number; text: string }> {
    const data = utf8.encode(String(new URLSearchParams({ ...fields, client_id: this.client })));
    return this.ask("POST", `${this.dash}/oauth2/${what}`, { type: "application/x-www-form-urlencoded", data });
  }
}

interface Script { id: string; created_on: string; named_handlers?: { name: string }[] | null }

/** Signed in. The key is only kept in memory, and given back with `end`. */
export class Session {
  private readonly at: Cloudflare;
  private readonly ask: Ask;
  private readonly key: string;
  private readonly revoke: () => Promise<unknown>;

  constructor(at: Cloudflare, ask: Ask, key: string, revoke: () => Promise<unknown>) {
    this.at = at;
    this.ask = ask;
    this.key = key;
    this.revoke = revoke;
  }

  async end(): Promise<void> {
    await this.revoke().catch(() => {}); // it also ends by itself after a while
  }

  /** All vaults in all accounts that the person allowed, the oldest first. */
  async list(): Promise<Found> {
    const accounts: Account[] = [];
    for (let page = 1; ; page++) {
      const some = await this.call<Account[]>("GET", `/accounts?per_page=50&page=${page}`);
      accounts.push(...some.map(({ id, name }) => ({ id, name })));
      if (some.length < 50) break;
    }
    const unread: Account[] = [];
    const vaults = await Promise.all(accounts.map((account) => this.in(account).catch((e: unknown) => {
      if (!(e instanceof Refused) || e.isSignedOut && accounts.length === 1) throw e;
      unread.push(account);
      return [];
    })));
    return { vaults: vaults.flat().sort((a, b) => a.created - b.created), accounts, unread };
  }

  private async in(account: Account): Promise<Kept[]> {
    const scripts = (await this.call<Script[]>("GET", `/accounts/${account.id}/workers/scripts`)).filter(isOurs);
    if (scripts.length === 0) return [];
    const subdomain = await this.subdomain(account);
    const vaults = await Promise.all(scripts.map(async ({ id, created_on }) => {
      const settings = await this.call<{ bindings: Binding[] }>("GET", `${path(account, id)}/settings`).catch((e: unknown) => {
        // The list still shows one that was deleted a moment ago.
        if (e instanceof Refused && e.code === MISSING) return null;
        throw e;
      });
      if (settings === null) return [];
      const text = (name: string) => settings.bindings.find((b) => b.name === name && b.type === "plain_text")?.text;
      return [{ account, script: id, url: this.at.address(id, subdomain), name: text("VAULT_NAME") ?? null, into: text("MERGED_INTO") ?? null, created: Date.parse(created_on), version: Number(text("VERSION") ?? 1) }];
    }));
    return vaults.flat();
  }

  /** A new, empty vault. Its address answers only after some minutes, when Cloudflare has made a certificate for it. */
  async add(account: Account, name: string, program: Program): Promise<Place> {
    const subdomain = await this.subdomain(account);
    const script = `${NAME}-${hex(4)}`;
    const token = secret();
    await this.upload(account, script, { ...program, bindings: [...program.bindings, named(name), key("ACCESS_TOKEN", token)] });
    try {
      await this.open(account, script);
    } catch (e) {
      await this.call("DELETE", path(account, script)).catch(() => {}); // half a vault is of no use
      throw e;
    }
    return { url: this.at.address(script, subdomain), token };
  }

  /**
   * A key of its own for this device; those of the others keep working. A cloud that still runs an older
   * program gets the one of this version with it, and the name, if it has none. Never an older program.
   */
  async enter(kept: Kept, program: Program, newName: string | null): Promise<Place> {
    const { account, script, url, name, version } = kept;
    const before = this.places.get(url);
    if (before !== undefined && (newName === null || name !== null)) return before;
    const token = secret();
    const mine = key(`ACCESS_TOKEN_${hex(4)}`, token);
    const current = versionOf(program);
    if (version < current || (version === current && name === null && newName !== null)) await this.renew({ ...kept, name: name ?? newName }, program, mine);
    else await this.call("PUT", `${path(account, script)}/secrets`, mine);
    await this.open(account, script);
    const place = { url, token };
    this.places.set(url, place);
    return place;
  }
  /** One key for each vault is enough for one sign-in, however often it is looked into. */
  private readonly places = new Map<string, Place>();

  /** Notes down for the list what a vault is called, or where its notes were put. */
  async label(kept: Kept, about: Partial<Pick<Kept, "name" | "into">>, program: Program): Promise<void> {
    await this.renew({ ...kept, ...about }, program);
  }

  /** The store and the keys stay as they are. A newer program than this one is left alone, without the label. */
  private async renew({ account, script, name, into, version }: Kept, program: Program, ...more: Binding[]): Promise<void> {
    if (version > versionOf(program)) return;
    const { migrations: _, ...rest } = program;
    const about = [...(name === null ? [] : [named(name)]), ...(into === null ? [] : [{ type: "plain_text", name: "MERGED_INTO", text: into }])];
    await this.upload(account, script, { ...rest, bindings: [...program.bindings, ...about, ...more], keep_bindings: ["secret_text"] });
  }

  /** With all notes and their history. Nobody can bring it back. */
  async remove({ account, script }: Kept): Promise<void> {
    await this.call("DELETE", `${path(account, script)}?force=true`);
  }

  private async upload(account: Account, script: string, { code, ...settings }: { code: string; [setting: string]: unknown }): Promise<void> {
    await this.call("PUT", path(account, script), form({ ...settings, main_module: "worker.js" }, code));
  }

  private async open(account: Account, script: string): Promise<void> {
    await this.call("POST", `${path(account, script)}/subdomain`, { enabled: true, previews_enabled: false });
  }

  /** The part of the address that belongs to the account. One that never had a Worker gets it now. */
  private async subdomain(account: Account): Promise<string> {
    const at = `/accounts/${account.id}/workers/subdomain`;
    try {
      return (await this.call<{ subdomain: string }>("GET", at)).subdomain;
    } catch (e) {
      if (!(e instanceof Refused) || e.code !== MISSING) throw e;
      return (await this.call<{ subdomain: string }>("PUT", at, { subdomain: `notes-${hex(5)}` })).subdomain;
    }
  }

  private async call<T>(method: Method, where: string, body?: object): Promise<T> {
    const sent = body === undefined || "data" in body ? (body as Body | undefined) : { type: "application/json", data: utf8.encode(JSON.stringify(body)) };
    const { status, text } = await this.ask(method, this.at.api + where, sent, this.key);
    let answer: { success?: boolean; result?: T; errors?: { code?: number; message?: string }[] } = {};
    try {
      answer = JSON.parse(text) as typeof answer;
    } catch { /* the status says it */ }
    const done = method === "DELETE" ? status === 200 || status === 204 : answer.success === true && Boolean(answer.result);
    if (!done || answer.success === false) throw new Refused(status, answer.errors?.[0]?.code, answer.errors?.[0]?.message);
    return answer.result as T;
  }
}

const path = (account: Account, script: string) => `/accounts/${account.id}/workers/scripts/${script}`;
const named = (text: string): Binding => ({ type: "plain_text", name: "VAULT_NAME", text });
const key = (name: string, text: string): Binding => ({ type: "secret_text", name, text });
const versionOf = ({ bindings }: Program) => Number(bindings.find((b) => b.name === "VERSION")?.text ?? 1);

/** By name and by what is inside, so that nothing else in the account is ever shown, changed or deleted. */
const isOurs = ({ id, named_handlers }: Script) =>
  new RegExp(`^${NAME}(-[0-9a-f]{8})?$`).test(id) && (named_handlers ?? []).some(({ name }) => name === "VaultObject");

function form(metadata: object, code: string): Body {
  const line = `----antist${secret()}`;
  const part = (head: string, text: string) => `--${line}\r\nContent-Disposition: form-data; ${head}\r\n\r\n${text}\r\n`;
  return {
    type: `multipart/form-data; boundary=${line}`,
    data: utf8.encode(part('name="metadata"', JSON.stringify(metadata))
      + part('name="worker.js"; filename="worker.js"\r\nContent-Type: application/javascript+module', code) + `--${line}--\r\n`),
  };
}
