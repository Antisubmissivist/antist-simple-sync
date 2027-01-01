// Talks to the server: one message out, one message back.
import { type Bytes, type Message, type Op, pack, type Requests, unpack } from "./wire.ts";

export interface Reply { status: number; body: Uint8Array; now: number | null }
export type Transport = (op: Op, body: Uint8Array<ArrayBuffer>) => Promise<Reply>;

/** Longest round trip, in milliseconds, that is used to compare the clocks. */
const QUICK = 5000;

/** Nothing arrived, or the answer never came back. Safe to try again later. */
export class Offline extends Error {}
/** The server answered, but refused. */
export class CloudError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** What a refusal says. Cloudflare's own error pages begin with a lot of markup: of those, the number and the title. */
function saying(body: Uint8Array): string {
  const text = new TextDecoder().decode(body.subarray(0, 50_000));
  if (!/^\s*<(!doctype|html)/i.test(text)) return text.slice(0, 200);
  const number = /\berror(?:\s|:|code|<[^>]*>)*(1\d{3})\b/i.exec(text)?.[1] ?? "";
  return `${number} ${/<title>([^<]*)/i.exec(text)?.[1]?.trim() ?? ""}`.trim().slice(0, 200);
}

export class Cloud {
  /**
   * Server clock minus this device's clock, in milliseconds. Zero until a quick answer was seen:
   * without one, the device's own clock is the better guess.
   */
  offset = 0;
  private readonly transport: Transport;
  private readonly clock: () => number;

  constructor(transport: Transport, clock: () => number = Date.now) {
    this.transport = transport;
    this.clock = clock;
  }

  async call<K extends Op>(op: K, header: Requests[K][0], blobs: Bytes[] = []): Promise<Message<Requests[K][1]>> {
    const asked = this.clock();
    const reply = await this.transport(op, pack(header, blobs));
    const answered = this.clock();
    // A phone may sleep for an hour between question and answer, so slow answers say nothing about time.
    if (reply.now !== null && answered - asked < QUICK) this.offset = Math.round(reply.now - (asked + answered) / 2);
    if (reply.status !== 200) throw new CloudError(reply.status, saying(reply.body));
    try {
      return unpack(reply.body);
    } catch {
      throw new Offline("the answer was cut off");
    }
  }
}
