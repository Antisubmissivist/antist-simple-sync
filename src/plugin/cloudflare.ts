// Makes a cloud of the person's own. Cloudflare lets anybody set one up first and sign in afterwards:
// https://developers.cloudflare.com/workers/platform/claim-deployments/
import { toBase64 } from "../core/crypto.ts";

/** One question to Cloudflare. Throws only if no answer came back. */
export type Ask = (method: "GET" | "POST" | "PUT", url: string, body?: { type: string; data: Uint8Array<ArrayBuffer> }, key?: string) =>
  Promise<{ status: number; text: string }>;

/** What runs in the cloud: `server/`, packed by the build together with its settings. */
export interface Program { code: string; compatibility_date: string; bindings: object[]; migrations: object }

/**
 * Until `by`, a time in milliseconds, the person has to sign in at `url` and confirm. Otherwise Cloudflare
 * deletes the cloud. The address is as good as a key, and is forgotten (empty) once it has been used.
 */
export interface Claim { url: string; by: number }
export interface Place { url: string; token: string; claim?: Claim }

/** Cloudflare said no, or something unexpected. Nothing was set up that would last. */
export class NotMade extends Error {}

export const TERMS = "https://www.cloudflare.com/terms/";
export const PRIVACY = "https://www.cloudflare.com/privacypolicy/";
const NAME = "antist-simple-sync";
const utf8 = new TextEncoder();

export class Cloudflare {
  /** Replaced in tests. */
  api = "https://api.cloudflare.com/client/v4";
  address = (subdomain: string): string => `https://${NAME}.${subdomain}.workers.dev`;
  private readonly ask: Ask;

  constructor(ask: Ask) {
    this.ask = ask;
  }

  /**
   * Only to be called after the person has accepted Cloudflare's terms. The new address answers only
   * after some minutes, when Cloudflare has made a certificate for it.
   */
  async make(program: Program): Promise<Place> {
    const challenge = await this.call<Challenge>("POST", "/provisioning/previews/challenge", {});
    const solution = { checkpoints: toBase64(await solve(challenge)) };
    const { account, claim } = await this.call<{ account: { id: string; apiToken: string }; claim: { url: string; expiresAt: string } }>(
      "POST", "/provisioning/previews",
      { termsOfService: TERMS, privacyPolicy: PRIVACY, acceptTermsOfService: "yes", challengeToken: challenge.challengeToken, solution });
    const by = Date.parse(claim.expiresAt);
    if (!/^https:\/\/([\w-]+\.)*cloudflare\.com\//.test(claim.url) || Number.isNaN(by)) throw new NotMade("unexpected answer");

    // The access key is made here and known to nobody else. The one for the account is not kept.
    const token = toBase64(crypto.getRandomValues(new Uint8Array(32))).replace(/[+/=]/g, "");
    const script = `/accounts/${account.id}/workers/scripts/${NAME}`;
    const { code, ...settings } = program;
    await this.call("PUT", script, form({
      ...settings, main_module: "worker.js",
      bindings: [...program.bindings, { type: "secret_text", name: "ACCESS_TOKEN", text: token }],
    }, code), account.apiToken);
    await this.call("POST", `${script}/subdomain`, { enabled: true, previews_enabled: false }, account.apiToken);
    const { subdomain } = await this.call<{ subdomain: string }>("GET", `/accounts/${account.id}/workers/subdomain`, undefined, account.apiToken);
    return { url: this.address(subdomain), token, claim: { url: claim.url, by } };
  }

  /** Whether the internet works, as opposed to the one address of the cloud. */
  online(): Promise<boolean> {
    return this.ask("GET", `${this.api}/ips`).then((r) => r.status === 200, () => false);
  }

  private async call<T>(method: "GET" | "POST" | "PUT", path: string, body?: object, key?: string): Promise<T> {
    const sent = body === undefined || "data" in body ? (body as { type: string; data: Uint8Array<ArrayBuffer> } | undefined)
      : { type: "application/json", data: utf8.encode(JSON.stringify(body)) };
    const { status, text } = await this.ask(method, this.api + path, sent, key);
    let answer: { success?: boolean; result?: T; errors?: { code?: number; message?: string }[] } = {};
    try {
      answer = JSON.parse(text) as typeof answer;
    } catch { /* the status says it */ }
    if (answer.success !== true || !answer.result) throw new NotMade([status, answer.errors?.[0]?.code, answer.errors?.[0]?.message].filter(Boolean).join(" "));
    return answer.result;
  }
}

function form(metadata: object, code: string): { type: string; data: Uint8Array<ArrayBuffer> } {
  const line = `----antist${toBase64(crypto.getRandomValues(new Uint8Array(18))).replace(/[+/=]/g, "")}`;
  const part = (head: string, text: string) => `--${line}\r\nContent-Disposition: form-data; ${head}\r\n\r\n${text}\r\n`;
  return {
    type: `multipart/form-data; boundary=${line}`,
    data: utf8.encode(part('name="metadata"', JSON.stringify(metadata))
      + part('name="worker.js"; filename="worker.js"\r\nContent-Type: application/javascript+module', code) + `--${line}--\r\n`),
  };
}

// -------------------------------------------------------------- the sum Cloudflare asks for

export interface Challenge { challengeToken: string; seed: string; k: number; g: number }

/**
 * Against mass use, Cloudflare wants some computing done first: SHA-256 over and over, with every
 * g-th result written down. That is a second or two; the app stays usable meanwhile.
 */
export async function solve({ seed, k, g }: Challenge): Promise<Uint8Array<ArrayBuffer>> {
  const start = Uint8Array.from(atob(seed.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  // The bounds are Cloudflare's own.
  if (start.length !== 32 || !Number.isInteger(k) || !Number.isInteger(g) || k < 1 || g < 1 || k * g > 64_000_000) throw new NotMade("unknown kind of challenge");
  const hash = new Int32Array(8);
  const view = new DataView(start.buffer);
  for (let i = 0; i < 8; i++) hash[i] = view.getInt32(i * 4);
  const out = new DataView(new ArrayBuffer((k + 1) * 32));
  const note = (row: number) => hash.forEach((word, i) => out.setInt32(row * 32 + i * 4, word));
  sha256(hash);
  note(0);
  let rested = Date.now();
  for (let row = 1; row <= k; row++) {
    for (let i = 0; i < g; i++) sha256(hash);
    note(row);
    if (Date.now() - rested > 30) {
      await new Promise((go) => window.setTimeout(go, 0));
      rested = Date.now();
    }
  }
  return new Uint8Array(out.buffer);
}

/** The first 32 bits behind the point of the roots of the first primes, as SHA-256 defines its constants. */
function roots(power: number, howMany: number): number[] {
  const found: number[] = [];
  for (let n = 2; found.length < howMany; n++) {
    let prime = true;
    for (let i = 2; i * i <= n; i++) if (n % i === 0) prime = false;
    if (prime) found.push(((n ** power) % 1) * 2 ** 32 | 0);
  }
  return found;
}
const K = Int32Array.from(roots(1 / 3, 64));
const START = Int32Array.from(roots(1 / 2, 8));
const W = new Int32Array(64);

/** SHA-256 of exactly 32 bytes, in place. The browser's own one answers too slowly for millions in a row. */
function sha256(hash: Int32Array): void {
  for (let i = 0; i < 8; i++) W[i] = hash[i]!;
  W[8] = 0x80000000;
  for (let i = 9; i < 15; i++) W[i] = 0;
  W[15] = 256;
  for (let i = 16; i < 64; i++) {
    const x = W[i - 15]!;
    const y = W[i - 2]!;
    W[i] = W[i - 16]! + W[i - 7]! + ((x >>> 7 | x << 25) ^ (x >>> 18 | x << 14) ^ x >>> 3) + ((y >>> 17 | y << 15) ^ (y >>> 19 | y << 13) ^ y >>> 10) | 0;
  }
  let a = START[0]!, b = START[1]!, c = START[2]!, d = START[3]!, e = START[4]!, f = START[5]!, g = START[6]!, h = START[7]!;
  for (let i = 0; i < 64; i++) {
    const one = h + ((e >>> 6 | e << 26) ^ (e >>> 11 | e << 21) ^ (e >>> 25 | e << 7)) + (e & f ^ ~e & g) + K[i]! + W[i]! | 0;
    const two = ((a >>> 2 | a << 30) ^ (a >>> 13 | a << 19) ^ (a >>> 22 | a << 10)) + (a & b ^ a & c ^ b & c) | 0;
    h = g;
    g = f;
    f = e;
    e = d + one | 0;
    d = c;
    c = b;
    b = a;
    a = one + two | 0;
  }
  hash[0] = a + START[0]!;
  hash[1] = b + START[1]!;
  hash[2] = c + START[2]!;
  hash[3] = d + START[3]!;
  hash[4] = e + START[4]!;
  hash[5] = f + START[5]!;
  hash[6] = g + START[6]!;
  hash[7] = h + START[7]!;
}
