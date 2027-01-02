// Signing in and the vaults in the account, against a stand-in for Cloudflare.
import assert from "node:assert/strict";
import test from "node:test";
import { type Binding, StandIn } from "./account.ts";
import { Cloudflare, type Kept, type Program, Refused, type Session } from "../src/plugin/cloudflare.ts";

const program = (version = "2"): Program => ({
  code: `export default ${version}; // 中文`, compatibility_date: "2026-12-01", migrations: { new_tag: "v1", steps: [{ new_sqlite_classes: ["VaultObject"] }] },
  bindings: [{ type: "durable_object_namespace", name: "VAULT" }, { type: "plain_text", name: "VERSION", text: version }],
});
async function signedIn(...names: string[]) {
  const cf = new StandIn(...names);
  const cloudflare = new Cloudflare(cf.ask);
  const login = await cloudflare.begin();
  return { cf, cloudflare, session: await cloudflare.finish(login, cf.agree(login.url).code) };
}
const secrets = (cf: StandIn, { url }: { url: string }) => cf.at(new URL(url).host)!.keys;
/** As versions up to 1.5.0 left it: one key, no name, no number. */
function addOld(cf: StandIn, account: string, script = "antist-simple-sync") {
  const bindings: Binding[] = [{ type: "durable_object_namespace", name: "VAULT" }, { type: "secret_text", name: "ACCESS_TOKEN", text: "old key" }];
  cf.owned(account).workers.set(script, { created: Date.parse("2027-01-01T00:01:09Z"), code: "old", bindings, classes: ["VaultObject"] });
}

test("signing in: every time with new secrets, of which only the harmless halves are in the address", async () => {
  const cf = new StandIn("Home");
  const cloudflare = new Cloudflare(cf.ask);
  const [a, b] = [await cloudflare.begin(), await cloudflare.begin()];
  assert.notEqual(a.state, b.state);
  assert.notEqual(a.verifier, b.verifier);
  assert.ok(a.verifier.length >= 43 && a.verifier.length <= 128 && !a.url.includes(a.verifier));
  assert.ok(a.url.startsWith("https://dash.cloudflare.com/oauth2/auth?"));
  const { code } = cf.agree(a.url);
  await assert.rejects(cloudflare.finish(b, code), /400 invalid_grant/, "a stolen code is worth nothing on another device");
  const session = await cloudflare.finish(a, cf.agree(a.url).code);
  assert.equal(cf.keys.size, 1);
  await session.end();
  assert.equal(cf.keys.size, 0, "given back");
  await assert.rejects(session.list(), (e) => e instanceof Refused && e.isSignedOut);
});

test("an empty account, then two vaults in it: both are found with their names", async () => {
  const { cf, session } = await signedIn("Home");
  assert.deepEqual((await session.list()).vaults, []);
  const [account] = (await session.list()).accounts;
  const places = [];
  for (const name of ["读书 & “笔记”", "Work"]) places.push(await session.add(account!, name, program()));
  const { vaults } = await session.list();
  assert.deepEqual(vaults.map((v) => [v.name, v.url, v.version]), [["读书 & “笔记”", places[0]!.url, 2], ["Work", places[1]!.url, 2]]);
  assert.match(places[0]!.url, /^https:\/\/antist-simple-sync-[0-9a-f]{8}\.home\.workers\.dev$/);
  for (const p of places) assert.deepEqual(secrets(cf, p), [p.token]);
  for (const p of places) assert.match(p.token, /^[\w-]{43}$/, "all 32 bytes of it");
  assert.notEqual(places[0]!.token, places[1]!.token);
  assert.equal(cf.at(new URL(places[0]!.url).host)!.worker.code, program().code);
});

test("an account that never had a Worker gets an address first", async () => {
  const { cf, session } = await signedIn("New");
  cf.owned("New").subdomain = null;
  const { accounts, vaults } = await session.list();
  assert.deepEqual(vaults, []);
  assert.match((await session.add(accounts[0]!, "a", program())).url, /^https:\/\/antist-simple-sync-\w+\.notes-[0-9a-f]{10}\.workers\.dev$/);
});

test("nothing else in the account is shown, and it is never touched", async () => {
  const { cf, session } = await signedIn("Home");
  const { workers } = cf.owned("Home");
  const others: [string, string[]][] = [["blog", []], ["antist-simple-sync-website", ["VaultObject"]], ["antist-simple-sync-deadbeef", ["Other"]], ["my-antist-simple-sync", ["VaultObject"]]];
  for (const [id, classes] of others) workers.set(id, { created: 1, code: id, bindings: [], classes });
  addOld(cf, "Home");
  const { vaults } = await session.list();
  assert.deepEqual(vaults.map((v) => v.script), ["antist-simple-sync"]);
  await session.enter(vaults[0]!, program(), "Notes");
  await session.remove(vaults[0]!);
  assert.deepEqual([...workers].map(([id, w]) => [id, w.code]), others.map(([id]) => [id, id]));
});

test("the cloud of an older version: gets the new program and a name, and its first key keeps working", async () => {
  const { cf, session } = await signedIn("Home", "Quiet Otter");
  addOld(cf, "Quiet Otter");
  const [kept] = (await session.list()).vaults as [Kept];
  assert.deepEqual([kept.account.name, kept.name, kept.version], ["Quiet Otter", null, 1]);
  const place = await session.enter(kept, program(), "Notes");
  assert.equal(place.url, kept.url);
  assert.deepEqual(new Set(secrets(cf, kept)), new Set(["old key", place.token]));
  assert.equal(cf.at(new URL(kept.url).host)!.worker.code, program().code);
  const [now] = (await session.list()).vaults as [Kept];
  assert.deepEqual([now.name, now.version, now.created], ["Notes", 2, kept.created]);
  // The next device only adds its key.
  const before = cf.asked.length;
  const third = await session.enter(now, program(), "Something else");
  assert.deepEqual(new Set(secrets(cf, kept)), new Set(["old key", place.token, third.token]));
  assert.ok(!cf.asked.slice(before).some((a) => /^PUT .*antist-simple-sync$/.test(a)));
  assert.equal((await session.list()).vaults[0]!.name, "Notes");
});

test("a newer program in the cloud is never replaced by an older one", async () => {
  const { cf, session } = await signedIn("Home");
  const [account] = (await session.list()).accounts;
  const { url } = await session.add(account!, "a", program("3"));
  const [kept] = (await session.list()).vaults as [Kept];
  await session.enter({ ...kept, name: null }, program("2"), "b");
  const { worker, keys } = cf.at(new URL(url).host)!;
  assert.equal(worker.code, program("3").code);
  assert.equal(keys.length, 2);
});

test("only looking at an old cloud gives it no name", async () => {
  const { cf, session } = await signedIn("Home");
  addOld(cf, "Home");
  await session.enter((await session.list()).vaults[0]!, program(), null);
  assert.deepEqual((await session.list()).vaults.map((v) => [v.name, v.version]), [[null, 2]]);
  await session.enter((await session.list()).vaults[0]!, program(), "Notes");
  assert.equal((await session.list()).vaults[0]!.name, "Notes");
});

test("deleting: only that one, and one that is just gone is not listed", async () => {
  const { cf, session } = await signedIn("Home");
  const [account] = (await session.list()).accounts;
  for (const name of ["a", "b"]) await session.add(account!, name, program());
  const [a, b] = (await session.list()).vaults as [Kept, Kept];
  await session.remove(a);
  assert.deepEqual((await session.list()).vaults, [b]);
  await assert.rejects(session.remove(a), /404 10007/);
  // The real list goes on showing it for a moment.
  cf.instead.set(`GET /accounts/${account!.id}/workers/scripts/${b.script}/settings`, { status: 404, text: '{"success":false,"errors":[{"code":10007,"message":"gone"}]}' });
  assert.deepEqual((await session.list()).vaults, []);
});

test("an account that cannot be read is named, and the others are still shown", async () => {
  const { cf, session } = await signedIn("Home", "Shared");
  addOld(cf, "Home");
  const [id] = [...cf.accounts].find(([, a]) => a.name === "Shared")!;
  cf.instead.set(`GET /accounts/${id}/workers/scripts`, { status: 403, text: '{"success":false,"errors":[{"code":10000,"message":"no"}]}' });
  const { vaults, unread } = await session.list();
  assert.deepEqual([vaults.length, unread.map((a) => a.name)], [1, ["Shared"]]);
});

test("when Cloudflare refuses, its reason is passed on, and no half vault is left", async () => {
  const { cf, session } = await signedIn("Home");
  const [account] = (await session.list()).accounts;
  const real = cf.ask;
  const failing = (pattern: RegExp, text: string): Session => {
    const s = Object.create(session) as Session & { ask: unknown };
    Object.defineProperty(s, "ask", { value: async (...a: Parameters<typeof real>) => (pattern.test(`${a[0]} ${a[1]}`) ? { status: 400, text } : real(...a)) });
    return s;
  };
  await assert.rejects(failing(/PUT .*scripts/, '{"success":false,"errors":[{"code":10021,"message":"bad"}]}').add(account!, "a", program()), /^Error: 400 10021 bad$/);
  await assert.rejects(failing(/POST .*subdomain/, "<html>").add(account!, "a", program()), /^Error: 400$/);
  assert.equal(cf.owned("Home").workers.size, 0);
});
