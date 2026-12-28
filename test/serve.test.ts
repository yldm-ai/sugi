// Reading a file while R2 fails: a failure that lasts a moment is not the visitor's to see, and one that lasts is reported once.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REPEAT_AFTER_MS } from "../src/monitoring";
import { call, failingBucket, png, upload } from "./helpers";

const ON: Partial<Env> = { SENTRY_DSN: "https://publickey@sentry.example.test/42" };
const internal = (op: string) => `${op}: We encountered an internal error. Please try again. (10001)`;

let reports: string[];
let sent: string;
let now: number;

beforeEach(() => {
  reports = [];
  sent = "";
  now = (now ?? Date.now()) + 2 * REPEAT_AFTER_MS;
  vi.useFakeTimers({ toFake: ["Date"], now });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
    const text = await new Response(init?.body).text();
    sent += text;
    for (const line of text.split("\n")) if (line.includes('"exception"')) reports.push(JSON.parse(line).exception.values[0].value);
    return new Response("{}");
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

// The waits between the tries are real, up to about four and a half seconds.
describe("a file that R2 fails to read", () => {
  it.each([
    ["head", internal("head"), "", undefined],
    ["get", internal("get"), "", undefined],
    ["get", "get: Service is temporarily unavailable. (10043)", "", undefined],
    ["get", internal("get"), "", "bytes=10-19"],
    ["head", internal("head"), "?expire=1h", undefined],
  ] as const)("is served by a later try when R2 fails for a moment, and not reported: %s, %s %s %s", async (op, text, query, range) => {
    const bytes = png(3000);
    const { url } = await upload(bytes, query);
    const { bucket, keys } = failingBucket(op, text, 1);
    const res = await call(new Request(url, { headers: range ? { range } : {} }), { ...ON, BUCKET: bucket });
    expect(res.status).toBe(range ? 206 : 200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(range ? bytes.slice(10, 20) : bytes);
    expect(keys).toHaveLength(2);
    await settle();
    expect(reports).toEqual([]);
  });

  it.each(["head", "get"] as const)(
    "is reported once when R2 keeps failing, without its name or the error's text: %s",
    async (op) => {
      const { id, url } = await upload();
      const { bucket, keys } = failingBucket(op, internal(op), Number.POSITIVE_INFINITY);
      await expect(call(new Request(url), { ...ON, BUCKET: bucket })).rejects.toThrow("(10001)");
      expect(keys).toHaveLength(3);
      await settle();
      expect(reports).toEqual(["files host /:name: Error R2 10001"]);
      expect(sent).not.toContain(id);
      expect(sent).not.toContain("internal error");
    },
    20_000,
  );

  it("is not read again when R2 refuses it", async () => {
    const { url } = await upload();
    const { bucket, keys } = failingBucket("get", "get: The requested range is not satisfiable. (10039)", Number.POSITIVE_INFINITY);
    await expect(call(new Request(url), { ...ON, BUCKET: bucket })).rejects.toThrow("(10039)");
    expect(keys).toHaveLength(1);
    await settle();
    expect(reports).toEqual(["files host /:name: Error R2 10039"]);
  });

  it("is not read again when it does not exist", async () => {
    const { url } = await upload();
    const { bucket, keys } = failingBucket("head", "", 0);
    await env.BUCKET.delete(`f/${new URL(url).pathname.slice(1).split(".")[0]}`);
    expect((await call(new Request(url), { ...ON, BUCKET: bucket })).status).toBe(404);
    expect(keys).toHaveLength(1);
  });
});
