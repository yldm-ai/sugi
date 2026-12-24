// Uploads that fail half way: whose fault it was decides the answer, whether clients try again, and whether an error report is sent.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REPEAT_AFTER_MS } from "../src/monitoring";
import { call, freshIp, MAIN, png, put, TRUSTED } from "./helpers";

const MiB = 1024 * 1024;
const ON: Partial<Env> = { SENTRY_DSN: "https://publickey@sentry.example.test/42", FEATURE_CLI: "1" };

let reports: string[];
let now: number;

beforeEach(() => {
  reports = [];
  now = (now ?? Date.now()) + 2 * REPEAT_AFTER_MS;
  vi.useFakeTimers({ toFake: ["Date"], now });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
    for (const line of (await new Response(init?.body).text()).split("\n"))
      if (line.includes('"exception"')) reports.push(JSON.parse(line).exception.values[0].value);
    return new Response("{}");
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** A request whose connection is lost after `sent`, as the runtime signals it. */
function cutOff(method: string, path: string, sent: Uint8Array, declared: number, headers: Record<string, string> = {}): Request {
  let first = true;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (first) c.enqueue(sent);
      else c.error(new Error("Network connection lost."));
      first = false;
    },
  });
  return new Request(`${MAIN}${path}`, {
    method,
    body,
    headers: { "cf-connecting-ip": freshIp(), ...TRUSTED, "content-length": String(declared), "x-test-raw": "1", ...headers },
    duplex: "half",
  } as RequestInit);
}

const part = new TextEncoder().encode('--b\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\n\r\n');
const multipart = { "content-type": "multipart/form-data; boundary=b" };

describe("an upload whose connection is lost", () => {
  it.each([
    ["PUT /upload", () => cutOff("PUT", "/upload", png(100), 5000)],
    ["POST /upload", () => cutOff("POST", "/upload", part, 5000, multipart)],
    ["PUT /api/upload, before the type is known", () => cutOff("PUT", "/api/upload", png().subarray(0, 10), 50_000)],
    ["PUT /api/upload, later", () => cutOff("PUT", "/api/upload", png(20_000), 50_000)],
    ["POST /api/upload", () => cutOff("POST", "/api/upload", part, 5000, multipart)],
    ["POST /api/uploads", () => cutOff("POST", `/api/uploads?size=${5 * MiB}`, png().subarray(0, 10), 5 * MiB)],
  ])("is a client error and not reported: %s", async (_name, request) => {
    const before = (await env.BUCKET.list()).objects.length;
    const res = await call(request(), ON);
    expect([res.status, await res.text()]).toEqual([400, "the upload was interrupted before all of it arrived; please try again\n"]);
    await settle();
    expect(reports).toEqual([]);
    expect((await env.BUCKET.list()).objects).toHaveLength(before);
  });
});

describe("an upload that R2 fails to store", () => {
  const down = (op: string) => async () => {
    throw new Error(`${op}: We encountered an internal error. Please try again. (10001)`);
  };
  const upload = { uploadId: "u", uploadPart: down("uploadPart"), complete: down("completeMultipartUpload"), abort: async () => undefined };
  /** The test bucket with writes that fail. */
  const BUCKET = {
    head: (key: string) => env.BUCKET.head(key),
    delete: down("delete"),
    put: down("put"),
    createMultipartUpload: async () => upload,
    resumeMultipartUpload: () => upload,
  } as unknown as R2Bucket;

  async function expectReported(request: Request, route: string) {
    const res = await call(request, { ...ON, BUCKET });
    expect([res.status, res.headers.get("retry-after"), await res.json()]).toEqual([
      503,
      "5",
      { error: "the upload could not be stored right now; please try again in a moment" },
    ]);
    await settle();
    expect(reports).toEqual([`${route}: Error R2 10001`]);
  }
  const json = { accept: "application/json" };

  it("is a server error that clients retry, and reported with R2's code: PUT /upload", () => expectReported(put("/upload", png(), json), "PUT /upload"));
  it("PUT /api/upload", () => expectReported(put("/api/upload", png(), json), "PUT /api/upload"));

  it("a chunked upload, whose session stays usable", async () => {
    const request = new Request(`${MAIN}/api/uploads?size=${6 * MiB}`, {
      method: "POST",
      body: png(5 * MiB),
      headers: { ...TRUSTED, "cf-connecting-ip": freshIp() },
    });
    const session = await (await call(request)).json<{ upload: string; etag: string }>();
    const headers = { ...json, "sugi-upload": session.upload };
    await expectReported(put("/api/uploads/2", png(MiB), headers), "PUT /api/uploads/:part");
    reports = [];
    const body = JSON.stringify({ etags: [session.etag, "x"] });
    await expectReported(new Request(`${MAIN}/api/uploads/complete`, { method: "POST", body, headers }), "POST /api/uploads/complete");
    // Once R2 is back the same session finishes.
    const second = await (await call(put("/api/uploads/2", png(MiB), headers))).json<{ etag: string }>();
    const done = await call(
      new Request(`${MAIN}/api/uploads/complete`, { method: "POST", body: JSON.stringify({ etags: [session.etag, second.etag] }), headers }),
    );
    expect(done.status).toBe(201);
  });

  it("while a body that does not match its declared length stays a client error", async () => {
    const res = await call(put("/api/upload", png(20_000), { "content-length": "30000" }), ON);
    expect([res.status, await res.text()]).toEqual([400, "upload body did not match its declared length\n"]);
    expect((await call(put("/upload", new Uint8Array(20 * MiB + 1)), ON)).status).toBe(413);
    expect((await call(put("/upload", "<svg/>"), ON)).status).toBe(415);
    await settle();
    expect(reports).toEqual([]);
  });
});
