// The device's memory on an iPhone: the connection dies in the background without a word.
import assert from "node:assert/strict";
import test from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { Cloud } from "../src/core/cloud.ts";
import { MemoryLost, openState } from "../src/core/state.ts";
import { pack } from "../src/core/wire.ts";

/** Lets the test cut every open connection, as iOS does, and refuse new ones. */
function fragile() {
  const real = new IDBFactory();
  const open: IDBDatabase[] = [];
  const control = { refuse: false, cut: () => open.splice(0).forEach((db) => db.close()) };
  const factory = {
    open: (name: string, version: number) => {
      if (control.refuse) throw new DOMException("Connection to Indexed Database server lost. Refresh the page to try again", "UnknownError");
      const request = real.open(name, version);
      request.addEventListener("success", () => open.push(request.result));
      return request;
    },
  } as unknown as IDBFactory;
  return { factory, control };
}

test("reading and saving go on after the connection was cut", async () => {
  const { factory, control } = fragile();
  const state = await openState("x", factory);
  await state.save({ values: { a: 1 } });
  control.cut();
  assert.equal(await state.value("a"), 1);
  control.cut();
  await state.save({ values: { a: 2 } });
  control.cut();
  assert.equal(await state.value("a"), 2);
});

test("if it cannot be opened again, that is said clearly, and it recovers once possible", async () => {
  const { factory, control } = fragile();
  const state = await openState("x", factory);
  control.cut();
  control.refuse = true;
  await assert.rejects(state.save({ values: { a: 1 } }), MemoryLost);
  control.refuse = false;
  await state.save({ values: { a: 1 } });
  assert.equal(await state.value("a"), 1);
});

test("after closing on purpose nothing is opened again", async () => {
  const { factory } = fragile();
  const state = await openState("x", factory);
  state.close();
  await assert.rejects(state.value("a"));
});

test("a phone that slept between question and answer does not get its clock wrong", async () => {
  let clock = 1_000_000;
  let sleep = 40;
  const cloud = new Cloud(async () => {
    const now = clock + 20 + 7_200_000; // the server's clock is two hours ahead
    clock += sleep;
    return { status: 200, body: pack({}), now };
  }, () => clock);
  await cloud.call("hello", { marks: [] });
  assert.equal(cloud.offset, 7_200_000);
  sleep = 3_600_000;
  await cloud.call("hello", { marks: [] });
  assert.equal(cloud.offset, 7_200_000);
});
