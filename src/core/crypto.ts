// Encryption, with Web Crypto only, so the same code runs on phones.
// The password unlocks a random data key. The data key encrypts everything that leaves the device.
import type { Setup } from "./wire.ts";

type Buf = Uint8Array<ArrayBuffer>;
const ITERATIONS = 600_000;
const enc = (s: string): Buf => new TextEncoder().encode(s);
const own = (b: Uint8Array): Buf => (b.buffer instanceof ArrayBuffer ? (b as Buf) : new Uint8Array(b));

export class WrongPassword extends Error {}

export interface Vault {
  /** `label` ties the ciphertext to its place, so the server cannot swap one item for another. */
  seal(label: string, data: Uint8Array): Promise<Buf>;
  open(label: string, data: Uint8Array): Promise<Buf>;
  sealJson(label: string, value: unknown): Promise<string>;
  openJson<T>(label: string, text: string): Promise<T>;
  /** A stable name for a path that reveals nothing about it. */
  pathKey(path: string): Promise<string>;
}

export async function createSetup(password: string): Promise<{ setup: Setup; dataKey: Uint8Array }> {
  const salt = random(16);
  const dataKey = random(32);
  const wrapper = await passwordKey(password, salt, ITERATIONS);
  return { setup: { salt: toBase64(salt), iterations: ITERATIONS, wrappedKey: toBase64(await seal(wrapper, "key", dataKey)) }, dataKey };
}

/** The data key, or WrongPassword. Nothing else can come out of a wrong password. */
export async function unlock(password: string, setup: Setup): Promise<Uint8Array> {
  if (!(setup.iterations >= ITERATIONS)) throw new Error("the server sent a weakened password setup");
  const wrapper = await passwordKey(password, fromBase64(setup.salt), setup.iterations);
  try {
    return await open(wrapper, "key", fromBase64(setup.wrappedKey));
  } catch {
    throw new WrongPassword("wrong password");
  }
}

export async function openVault(dataKey: Uint8Array): Promise<Vault> {
  const root = await crypto.subtle.importKey("raw", own(dataKey), "HKDF", false, ["deriveKey"]);
  const derive = (info: string) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc(info) });
  const content = await crypto.subtle.deriveKey(derive("content"), root, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const names = await crypto.subtle.deriveKey(derive("names"), root, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]);
  return {
    seal: (label, data) => seal(content, label, data),
    open: (label, data) => open(content, label, data),
    sealJson: async (label, value) => toBase64(await seal(content, label, enc(JSON.stringify(value)))),
    openJson: async <T>(label: string, text: string) => JSON.parse(new TextDecoder().decode(await open(content, label, fromBase64(text)))) as T,
    pathKey: async (path) => toBase64(new Uint8Array(await crypto.subtle.sign("HMAC", names, enc(normalPath(path))))),
  };
}

/** Another password setup than the one this device's key belongs to. */
export class KeyChanged extends Error {}

/** Phones and Windows treat `A.md` and `a.md` as the same file, so they must count as one path. */
export const normalPath = (path: string) => path.normalize("NFC").toLowerCase();

const FULL_WIDTH: Record<string, string> = { "*": "＊", "?": "？", '"': "＂", "<": "＜", ">": "＞", "|": "｜", ":": "：", "\\": "＼" };

/**
 * A name that every device can store. iPhones allow signs that Windows does not; they are replaced by
 * their wide twins, which look nearly the same.
 */
export const portableName = (path: string) => path.split("/").map((part) => part
  .replace(/[*?"<>|:\\]/g, (sign) => FULL_WIDTH[sign]!)
  .replace(/[ .]+$/, (end) => (part === end ? "_" : "．".repeat(end.trimEnd().length)))
  .replace(/^(con|prn|aux|nul|com\d|lpt\d)(?=\.|$)/i, "$1_")).join("/");

export async function hash(data: Uint8Array): Promise<string> {
  return toBase64(new Uint8Array(await crypto.subtle.digest("SHA-256", own(data))));
}

export const newId = () => toBase64(random(16)).replace(/[+/=]/g, (c) => ({ "+": "-", "/": "_", "=": "" })[c]!);

async function passwordKey(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const raw = await crypto.subtle.importKey("raw", enc(password.normalize("NFC")), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: own(salt), iterations }, raw,
    { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
  );
}

async function seal(key: CryptoKey, label: string, data: Uint8Array): Promise<Buf> {
  const iv = random(12);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc(label) }, key, own(data)));
  const out = new Uint8Array(12 + body.length);
  out.set(iv);
  out.set(body, 12);
  return out;
}

async function open(key: CryptoKey, label: string, data: Uint8Array): Promise<Buf> {
  const iv = own(data.slice(0, 12));
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: enc(label) }, key, own(data.slice(12))));
}

const random = (n: number): Buf => crypto.getRandomValues(new Uint8Array(n));

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
}
export const fromBase64 = (text: string): Buf => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
