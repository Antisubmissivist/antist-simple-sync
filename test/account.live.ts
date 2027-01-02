// Against the real Cloudflare, in a temporary account that belongs to nobody and that Cloudflare deletes after
// an hour: https://developers.cloudflare.com/workers/platform/claim-deployments/
// Whoever runs this accepts Cloudflare's terms. Usage: node test/account.live.ts [an older worker.ts]
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { type Ask, Cloudflare, Refused, Session } from "../src/plugin/cloudflare.ts";
import { Cloud, CloudError, Offline } from "../src/core/cloud.ts";
import { createSetup } from "../src/core/crypto.ts";
// @ts-expect-error no types
import { pack } from "../server/pack.mjs";

const began = performance.now();
const say = (text: string) => console.log(`${String(Math.round((performance.now() - began) / 1000)).padStart(3)}s  ${text}`);
const ask: Ask = async (method, url, body, key) => {
  const r = await fetch(url, { method, body: body?.data, headers: { ...(body && { "content-type": body.type }), ...(key && { authorization: `Bearer ${key}` }) }, signal: AbortSignal.timeout(30_000) });
  const text = await r.text();
  if (process.env.SHOW) console.log(`      ${method} ${url.replace(/^.*client\/v4/, "").replace(/[0-9a-f]{32}/g, "…")} ${r.status} ${key && text.length < 900 ? text.replace(/\s+/g, " ").replace(/[0-9a-f]{32}/g, "…") : ""}`);
  return { status: r.status, text };
};
const api = "https://api.cloudflare.com/client/v4";
const post = async (path: string, body: object) => {
  const { status, text } = await ask("POST", api + path, { type: "application/json", data: new TextEncoder().encode(JSON.stringify(body)) });
  const answer = JSON.parse(text);
  if (!answer.result) throw new Error(`${path}: ${status} ${JSON.stringify(answer.errors)}`); // too many temporary accounts in an hour are refused
  return answer.result;
};
const { challengeToken, seed, k, g } = await post("/provisioning/previews/challenge", {});
assert.ok(k * g <= 64_000_000);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest();
let hash = sha(Buffer.from(seed, "base64url"));
const all = [hash];
for (let i = 0; i < k; i++) {
  for (let j = 0; j < g; j++) hash = sha(hash);
  all.push(hash);
}
const { account: { id, name, apiToken } } = await post("/provisioning/previews", {
  termsOfService: "https://www.cloudflare.com/terms/", privacyPolicy: "https://www.cloudflare.com/privacypolicy/", acceptTermsOfService: "yes",
  challengeToken, solution: { checkpoints: Buffer.concat(all).toString("base64") } });
say("temporary account ready");

const at = new Cloudflare(ask);
const session = new Session(at, ask, apiToken, async () => {});
const account = { id, name };
const inside = () => (session as any).in(account) as ReturnType<Session["list"]> extends Promise<infer F> ? Promise<F extends { vaults: infer V } ? V : never> : never;
await session.list().then((f) => say(`listing accounts works here too: ${f.accounts.length}`), (e) => say(`listing accounts is not allowed in a temporary account: ${e.message}`));
const cloud = ({ url, token }: { url: string; token: string }) => new Cloud(async (op, body) => {
  try {
    const r = await fetch(`${url}/v1/${op}`, { method: "POST", body: body as Uint8Array<ArrayBuffer>, headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
    return { status: r.status, body: new Uint8Array(await r.arrayBuffer()), now: null };
  } catch (e) {
    throw new Offline(String(e));
  }
});
const hello = (p: { url: string; token: string }) => cloud(p).call("hello", { marks: [] }).then((r) => r.header, (e: Error) => (e instanceof CloudError ? e.status : "no answer"));
/** What is answered meanwhile, until `good`. */
async function until(what: string, p: { url: string; token: string }, good: (r: unknown) => boolean, seconds: number) {
  const from = performance.now();
  const seen: string[] = [];
  for (;;) {
    const r = await hello(p);
    if (good(r)) return say(`${what} after ${Math.round((performance.now() - from) / 1000)}s${seen.length ? `, before that: ${[...new Set(seen)].join(", ")}` : ""}`);
    seen.push(typeof r === "object" ? "ok" : String(r));
    if (performance.now() - from > seconds * 1000) throw new Error(`${what}: not after ${seconds}s, but ${[...new Set(seen)].join(", ")}`);
    await new Promise((go) => setTimeout(go, 1000));
  }
}
const isGood = (r: unknown) => typeof r === "object";
/** A new key may be refused again after it was accepted, by another one of Cloudflare's servers. */
async function sure(p: { url: string; token: string }): Promise<any> {
  for (let i = 0; i < 60; i++) {
    const r = await hello(p);
    if (isGood(r)) return r;
    say(`  refused again: ${String(r)}`);
    await new Promise((go) => setTimeout(go, 1000));
  }
  throw new Error("refused for a minute");
}
const program = await pack();

// A cloud as versions up to 1.5.0 made it, with one key and without a name.
const old = await pack(process.argv[2] ?? "server/worker.ts");
const first = { url: "", token: "the-first-key-of-the-first-device" };
await (session as any).subdomain(account);
await (session as any).upload(account, "antist-simple-sync", { ...old, bindings: [...old.bindings.filter((b: any) => b.type !== "plain_text"), { type: "secret_text", name: "ACCESS_TOKEN", text: first.token }] });
await (session as any).open(account, "antist-simple-sync");
const added = await session.add(account, "读书笔记 & “二”", program);
say("one old cloud and one new vault uploaded");
let vaults = await inside();
for (let i = 0; i < 30 && vaults.length < 2; i++) { // the list needs some seconds to show a new one
  await new Promise((go) => setTimeout(go, 1000));
  vaults = await inside();
}
assert.deepEqual(vaults.map((v) => [v.script === "antist-simple-sync", v.name, v.version]).sort(), [[false, "读书笔记 & “二”", 3], [true, null, 1]]);
const kept = vaults.find((v) => v.name === null)!;
const other = vaults.find((v) => v.name !== null)!;
assert.equal(other.url, added.url);
assert.ok(Date.now() - other.created < 120_000);
first.url = kept.url;
say("both are found, with their names");
await until("the new addresses work", first, isGood, 400);
await until("... of the other one too", added, isGood, 400);
const { setup } = await createSetup("一样的密码123");
await cloud(first).call("setup", { setup });
const before = (await sure(first)) as { vaultId: string };

const second = await session.enter(kept, program, "我的笔记");
await until("the key of the second device works", second, isGood, 120);
await until("the key of the first device still works", first, isGood, 30);
assert.deepEqual([(await sure(second)).vaultId, (await sure(first)).setup.salt], [before.vaultId, setup.salt], "the same notes as before");
vaults = await inside();
assert.deepEqual(vaults.map((v) => [v.name, v.version]).sort(), [["我的笔记", 3], ["读书笔记 & “二”", 3]].sort());
say("the old cloud has the new program and a name, and nothing was lost");
const third = await session.enter(vaults.find((v) => v.name === "我的笔记")!, program, "something else");
await until("the key of a third device works", third, isGood, 120);
for (const p of [first, second]) await until("and an earlier one", p, isGood, 30);
assert.equal((await inside()).find((v) => v.url === kept.url)!.name, "我的笔记", "the name stays");

// Its notes were put into the other one: a label for the list, and a signpost for its devices.
const before2 = (await inside()).find((v) => v.url === kept.url)!;
assert.deepEqual((await cloud(first).call("move", { to: "sealed", seq: 7 })).header, { ok: false });
assert.deepEqual((await cloud(first).call("move", { to: "sealed", seq: 0 })).header, { ok: true });
assert.equal((await sure(second)).moved, "sealed");
await session.label(before2, { into: other.url }, program);
assert.deepEqual((await inside()).map((v) => [v.name, v.into]).sort(), [["我的笔记", other.url], ["读书笔记 & “二”", null]].sort());
for (const p of [first, second, third]) await until("with the label, a key still works", p, isGood, 60);
assert.equal((await sure(third)).moved, "sealed");
say("labelled, and the signpost is there");

await session.remove(kept);
assert.deepEqual((await inside()).map((v) => v.name), ["读书笔记 & “二”"]);
await until("the deleted one is gone", first, (r) => r === 404, 120);
assert.ok(isGood(await hello(added)), "the other one is untouched");
await session.remove(other);
assert.deepEqual(await inside(), []);
await assert.rejects(session.remove(other), (e) => { say(`deleting it again: ${(e as Error).message}`); return e instanceof Refused; });
say("all is well");
