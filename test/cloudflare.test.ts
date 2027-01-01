// Setting up a cloud of one's own, against a stand-in for Cloudflare.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { type Ask, Cloudflare, NotMade, type Program, solve } from "../src/plugin/cloudflare.ts";

(globalThis as any).window = globalThis;

/** As printed in Cloudflare's documentation. */
function documented(seed: string, k: number, g: number): string {
  const sha = (b: Uint8Array) => createHash("sha256").update(b).digest();
  let hash = sha(Buffer.from(seed, "base64url"));
  const all = [hash];
  for (let i = 0; i < k; i++) {
    for (let j = 0; j < g; j++) hash = sha(hash);
    all.push(hash);
  }
  return Buffer.concat(all).toString("base64");
}
const program: Program = { code: "export default {}; // 中文", compatibility_date: "2026-12-01", bindings: [{ name: "VAULT" }], migrations: { new_tag: "v1" } };

function standIn(change: Record<string, { status: number; text: string }> = {}) {
  const seed = randomBytes(32).toString("base64url");
  const asked: { what: string; type?: string; text: string; key?: string }[] = [];
  const ok = (result: object) => ({ status: 200, text: JSON.stringify({ success: true, result }) });
  const ask: Ask = async (method, url, body, key) => {
    const what = `${method} ${url.replace("https://api.cloudflare.com/client/v4", "")}`;
    asked.push({ what, type: body?.type, text: new TextDecoder().decode(body?.data), key });
    if (change[what]) return change[what];
    switch (what) {
      case "POST /provisioning/previews/challenge": return ok({ challengeToken: "c", seed, k: 5, g: 7, s: 16 });
      case "POST /provisioning/previews": {
        const { solution, challengeToken } = JSON.parse(asked.at(-1)!.text);
        if (challengeToken !== "c" || solution.checkpoints !== documented(seed, 5, 7)) return { status: 400, text: "{}" };
        return ok({ account: { id: "acc", apiToken: "secret" }, claim: { url: "https://dash.cloudflare.com/claim-preview?claimToken=x", expiresAt: "2027-01-01T12:00:00Z" } });
      }
      case "PUT /accounts/acc/workers/scripts/antist-simple-sync": return ok({ id: "x" });
      case "POST /accounts/acc/workers/scripts/antist-simple-sync/subdomain": return ok({ enabled: true });
      case "GET /accounts/acc/workers/subdomain": return ok({ subdomain: "quiet-sea" });
      default: throw new Error(`unexpected: ${what}`);
    }
  };
  return { cloudflare: new Cloudflare(ask), asked };
}

test("the sum is the one from Cloudflare's documentation", async () => {
  for (const [k, g] of [[1, 1], [3, 50], [40, 25]] as const) {
    for (let i = 0; i < 20; i++) {
      const seed = randomBytes(32).toString("base64url");
      assert.equal(Buffer.from(await solve({ challengeToken: "", seed, k, g })).toString("base64"), documented(seed, k, g));
    }
  }
});

test("with the size Cloudflare really asks for, the app gets its turn again and again", async () => {
  let turns = 0;
  const beat = setInterval(() => turns++, 1);
  const began = performance.now();
  await solve({ challengeToken: "", seed: randomBytes(32).toString("base64url"), k: 1000, g: 2000 });
  clearInterval(beat);
  const took = performance.now() - began;
  console.log(`    ${Math.round(took)} ms, ${turns} turns`);
  // On average, because on a busy computer a single pause says nothing about this code.
  assert.ok(turns >= 5 && took / turns < 200, `${turns} turns in ${took} ms`);
});

test("a challenge beyond Cloudflare's own bounds is refused", async () => {
  const seed = randomBytes(32).toString("base64url");
  await assert.rejects(solve({ challengeToken: "", seed, k: 8001, g: 8000 }), NotMade);
  await assert.rejects(solve({ challengeToken: "", seed: "AAAA", k: 1, g: 1 }), NotMade);
  await assert.rejects(solve({ challengeToken: "", seed, k: 0, g: 1 }), NotMade);
});

test("sets everything up and returns where it is", async () => {
  const { cloudflare, asked } = standIn();
  const place = await cloudflare.make(program);
  assert.equal(place.url, "https://antist-simple-sync.quiet-sea.workers.dev");
  assert.ok(place.token.length >= 40);
  assert.deepEqual(place.claim, { url: "https://dash.cloudflare.com/claim-preview?claimToken=x", by: Date.parse("2027-01-01T12:00:00Z") });
  const upload = asked.find((a) => a.what.startsWith("PUT"))!;
  const form = await new Response(upload.text, { headers: { "Content-Type": upload.type! } }).formData();
  assert.deepEqual(JSON.parse(form.get("metadata") as string), {
    compatibility_date: "2026-12-01", migrations: { new_tag: "v1" }, main_module: "worker.js",
    bindings: [{ name: "VAULT" }, { type: "secret_text", name: "ACCESS_TOKEN", text: place.token }],
  });
  const file = form.get("worker.js") as File;
  assert.equal(await file.text(), program.code);
  assert.equal(file.type, "application/javascript+module");
  assert.ok(asked.every((a) => (a.key === "secret") === a.what.includes("/accounts/")), "the key goes only where it belongs");
  assert.notEqual((await standIn().cloudflare.make(program)).token, place.token);
});

test("when Cloudflare refuses, its reason is passed on", async () => {
  for (const [what, status, text, expected] of [
    ["POST /provisioning/previews/challenge", 429, "slow down", /^429$/],
    ["POST /provisioning/previews", 403, '{"success":false,"errors":[{"code":1,"message":"not here"}]}', /^403 1 not here$/],
    ["PUT /accounts/acc/workers/scripts/antist-simple-sync", 400, '{"success":false,"errors":[{"code":10021,"message":"bad"}]}', /10021 bad/],
  ] as const) {
    await assert.rejects(standIn({ [what]: { status, text } }).cloudflare.make(program), (e: Error) => e instanceof NotMade && expected.test(e.message));
  }
});

test("only a page of Cloudflare itself is ever opened", async () => {
  for (const url of ["https://evil.example/claim", "https://cloudflare.com.evil.example/", "javascript:alert(1)", "https://notcloudflare.com/"]) {
    const answer = { status: 200, text: JSON.stringify({ success: true, result: { account: { id: "acc", apiToken: "secret" }, claim: { url, expiresAt: "2027-01-01T12:00:00Z" } } }) };
    await assert.rejects(standIn({ "POST /provisioning/previews": answer }).cloudflare.make(program), NotMade);
  }
});
