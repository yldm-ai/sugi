import { env } from "cloudflare:test";
import { withEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmailQuotaError } from "../src/auth/email";
import { HttpError } from "../src/http";
import worker from "../src/index";
import { REPEAT_AFTER_MS, reportError, routeTemplate, scrub } from "../src/monitoring";
import { LAST_UPDATED } from "../src/site/pages/privacy";
import { call, d1Error, failingDb, MAIN, png, put, testCtx } from "./helpers";

const DSN = "https://publickey@sentry.example.test/42";
const ON: Partial<Env> = { SENTRY_DSN: DSN };

interface Report {
  environment: string;
  release: string;
  transaction: string;
  tags: Record<string, string>;
  exception: { values: { type: string; value: string; stacktrace?: { frames: { function?: string }[] } }[] };
}

/** Everything sent to the project: the events, and the raw text on the wire. Nothing leaves the sandbox. */
let sent: { text: string; events: Report[] };
let now: number;

beforeEach(() => {
  sent = { text: "", events: [] };
  // Every test starts past the quiet time of the reports of the one before.
  now = (now ?? Date.now()) + 2 * REPEAT_AFTER_MS;
  vi.useFakeTimers({ toFake: ["Date"], now });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(String(input)).toMatch(/^https:\/\/sentry\.example\.test\/api\/42\/envelope\//);
    const text = await new Response(init?.body).text();
    sent.text += `${String(input)}\n${JSON.stringify(init?.headers ?? {})}\n${text}\n`;
    for (const line of text.split("\n")) if (line.includes('"exception"')) sent.events.push(JSON.parse(line));
    return new Response("{}");
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

// What must never be in a report, planted in the request and in the text of the error.
const PLANTED = ["holiday-in-kyoto", "mika@example.com", "203.0.113.9", "secrettoken", "mikalnk7", "MikaBrowser", "cookievalue", "queryvalue"];
const leaky = () =>
  new Error(
    "D1_ERROR: UNIQUE constraint failed: holiday-in-kyoto.png of mika@example.com, 203.0.113.9: SQLITE_CONSTRAINT\n    at mikalnk7 (https://files.sugi.moe/holiday-in-kyoto.png:1:2)",
  );

/** A database every statement of which fails with an error that quotes personal data. */
const brokenDb = {
  prepare: () => {
    throw leaky();
  },
  batch: async () => {
    throw leaky();
  },
} as unknown as D1Database;

const leakyRequest = (path = "/api/albums/mikalnk7?q=queryvalue") =>
  new Request(`${MAIN}${path}`, {
    headers: {
      authorization: "Bearer secrettoken",
      "cf-connecting-ip": "203.0.113.9",
      cookie: "sugi_session=cookievalue",
      "user-agent": "MikaBrowser",
      referer: "https://sugi.moe/f/mikalnk7",
    },
  });

function expectNothingPlanted() {
  for (const secret of PLANTED) expect(sent.text).not.toContain(secret);
}

describe("error monitoring", () => {
  it("reports a failed request by its route, error class and stack, with nothing of the visitor's", async () => {
    await expect(call(leakyRequest(), { ...ON, DB: brokenDb })).rejects.toThrow("UNIQUE");
    await settle();
    expect(sent.events).toHaveLength(1);
    const [event] = sent.events;
    expect(event.exception.values).toHaveLength(1);
    expect(event.exception.values[0]).toMatchObject({ type: "request failed", value: "GET /api/albums/:id: Error SQLITE_CONSTRAINT" });
    expect(event.exception.values[0].stacktrace?.frames.length).toBeGreaterThan(0);
    expect(event.tags).toEqual({ route: "GET /api/albums/:id" });
    expect(event.environment).toBe("production");
    expect(event.release).toMatch(/^sugi@\d/);
    for (const key of ["user", "request", "breadcrumbs", "contexts", "extra", "message"]) expect(event).not.toHaveProperty(key);
    expectNothingPlanted();
  });

  it("keeps an upload's file name, source and token out of the report", async () => {
    const request = put("/api/upload?name=holiday-in-kyoto.png", png(), { "x-filename": "holiday-in-kyoto.png", "cf-connecting-ip": "203.0.113.9" });
    const res = await call(request, { ...ON, SENTRY_ENVIRONMENT: "staging", DB: brokenDb });
    expect([res.status, await res.text()]).toEqual([503, "the upload could not be stored right now; please try again in a moment\n"]);
    await settle();
    expect(sent.events.map((e) => [e.transaction, e.environment])).toEqual([["PUT /api/upload", "staging"]]);
    expectNothingPlanted();
    // The HMAC a source is recorded as.
    expect(sent.text).not.toMatch(/\b[0-9a-f]{64}\b/);
  });

  it("sends nothing without a DSN", async () => {
    for (const SENTRY_DSN of [undefined, "", "  "]) await expect(call(leakyRequest(), { SENTRY_DSN, DB: brokenDb })).rejects.toThrow();
    await settle();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("stays off with a malformed DSN, without quoting it in the log", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(call(leakyRequest(), { SENTRY_DSN: "not-a-dsn", DB: brokenDb })).rejects.toThrow("UNIQUE");
    await settle();
    expect(fetch).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledExactlyOnceWith("SENTRY_DSN is not a valid DSN; error reporting is off");
  });

  it("reports the same kind of error once per five minutes, and another kind at once", async () => {
    const report = (err: unknown) => reportError("request failed", "GET /", err, { ...env, ...ON } as Env);
    for (let i = 0; i < 3; i++) report(new Error(`failure ${i}`));
    report(new TypeError("another kind"));
    await settle();
    expect(sent.events.map((e) => e.exception.values[0].value).sort()).toEqual(["GET /: Error", "GET /: TypeError"]);
    vi.setSystemTime(now + REPEAT_AFTER_MS);
    report(new Error("failure 4"));
    await settle();
    expect(sent.events).toHaveLength(3);
  });

  it("reports no expected answer", async () => {
    expect((await call(new Request(`${MAIN}/api/files/missing1`), ON)).status).toBe(404);
    expect((await call(put("/api/upload", png()), { ...ON, IP_HASH_SECRET: undefined })).status).toBe(503);
    for (const err of [
      new HttpError(502, "the link answered with HTTP 500"),
      new HttpError(502, "could not fetch that link"),
      new HttpError(502, "too many redirects"),
      new HttpError(502, "the download was interrupted"),
      new HttpError(503, "no backup bucket is configured (BACKUP binding)"),
      new HttpError(507, "the site has reached today's upload limit; please try again tomorrow"),
      new EmailQuotaError(),
      new DOMException("the client went away", "AbortError"),
    ])
      reportError("request failed", "POST /api/upload", err, { ...env, ...ON } as Env);
    await settle();
    expect(fetch).not.toHaveBeenCalled();
    reportError("request failed", "POST /auth/email", new HttpError(502, "could not send the email"), { ...env, ...ON } as Env);
    await settle();
    expect(sent.events[0].exception.values[0].value).toBe("POST /auth/email: HttpError 502");
  });

  it("tells a storage failure from a lost connection by fixed words and the error code", async () => {
    const report = (err: unknown) => reportError("request failed", "PUT /upload", err, { ...env, ...ON } as Env);
    report(new Error("put: We encountered an internal error with holiday-in-kyoto. Please try again. (10001)"));
    report(new Error("Network connection lost."));
    report(new Error("holiday-in-kyoto (203.0.113.9)"));
    await settle();
    expect(sent.events.map((e) => e.exception.values[0].value).sort()).toEqual([
      "PUT /upload: Error",
      "PUT /upload: Error R2 10001",
      "PUT /upload: Error connection lost",
    ]);
    expectNothingPlanted();
  });

  it("reports a broken MCP tool, whose caller gets an answer all the same", async () => {
    const request = new Request(`${MAIN}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "cf-connecting-ip": "203.0.113.9" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "delete_file", arguments: { id: "mikalnk7", delete_token: "secrettoken" } },
      }),
    });
    const BUCKET = {
      get: async () => {
        throw leaky();
      },
      head: async () => {
        throw leaky();
      },
    } as unknown as R2Bucket;
    const res = (await withEnv({ ...env, ...ON }, () => call(request, { ...ON, FEATURE_CLI: "1", BUCKET }))) as Response;
    expect(await res.text()).toContain("internal error");
    await settle();
    expect(sent.events.map((e) => e.exception.values[0].type)).toEqual(["MCP tool failed"]);
    expectNothingPlanted();
  });

  it("reports failed cron jobs and incoming email", async () => {
    const pending: Promise<unknown>[] = [];
    const ctx = { ...testCtx(), waitUntil: (p: Promise<unknown>) => void pending.push(p) } as unknown as ExecutionContext;
    const broken = { ...env, ...ON, OPS_EMAIL: "ops@example.org", RESEND_API_KEY: "re_test", DB: brokenDb } as Env;
    for (const cron of ["*/10 * * * *", "5 0 * * *"])
      await worker.scheduled({ cron, scheduledTime: now, noRetry: () => undefined } as ScheduledController, broken, ctx);
    expect((await Promise.allSettled(pending)).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    const message = { from: "mika@example.com", to: "e2e-testinbox@sugi.moe", headers: new Headers(), raw: new Response("secrettoken").body, rawSize: 11 };
    await expect(worker.email(message as unknown as ForwardableEmailMessage, broken)).rejects.toThrow();
    await settle();
    expect(sent.events.map((e) => [e.exception.values[0].type, e.transaction]).sort()).toEqual([
      ["cron failed", "daily report"],
      // Whichever step uses the database first: the schema is checked once per isolate.
      ["cron failed", expect.stringMatching(/^maintenance: \w/)],
      ["incoming email failed", "email"],
    ]);
    expectNothingPlanted();
  });

  it("names D1's documented failures in fixed words, and no other text of D1's", async () => {
    const texts: [string, string][] = [
      ["Network connection lost.", "connection lost"],
      ["D1 DB reset because its code was updated.", "restarted"],
      ["Internal error while starting up D1 DB storage caused object to be reset.", "storage start failed"],
      ["Internal error in D1 DB storage caused object to be reset.", "storage reset"],
      ["Replica disconnected from primary.", "replica disconnected"],
      ["Cannot resolve D1 DB due to transient issue on remote node.", "unreachable"],
      ["D1 DB storage operation exceeded timeout which caused object to be reset.", "timeout"],
      ["D1 DB is overloaded. Requests queued for too long.", "overloaded"],
      ["D1 DB's isolate exceeded its memory limit and was reset.", "memory limit"],
      ["D1 DB exceeded its CPU time limit and was reset.", "CPU limit"],
      ["D1 query result exceeded the maximum response size limit of 50 MB", "result too large"],
      ["Exceeded maximum DB size.", "database full"],
      ["Your account has exceeded D1's maximum account storage limit, please contact Cloudflare to raise your limit", "account storage full"],
      ["Your account has exceeded D1's free tier daily row write limit. Upgrade to a paid plan or wait until tomorrow", "daily limit"],
    ];
    for (const [text] of texts) reportError("cron failed", "job", d1Error(text), { ...env, ...ON } as Env);
    reportError("cron failed", "job", d1Error("holiday-in-kyoto.png of mika@example.com"), { ...env, ...ON } as Env);
    await settle();
    expect(sent.events.map((e) => e.exception.values[0].value).sort()).toEqual(
      ["job: Error D1: Error", ...texts.map(([, reason]) => `job: Error D1: Error ${reason}`)].sort(),
    );
    expectNothingPlanted();
  });

  // The waits between the tries are real, up to about four seconds.
  it("reports a maintenance step only when D1 keeps failing, with the step and the reason", async () => {
    const maintain = async (times: number) => {
      const pending: Promise<unknown>[] = [];
      const ctx = { ...testCtx(), waitUntil: (p: Promise<unknown>) => void pending.push(p) } as unknown as ExecutionContext;
      const { db } = failingDb("INSERT INTO ops_state", "Internal error in D1 DB storage caused object to be reset.", times);
      await worker.scheduled(
        { cron: "*/10 * * * *", scheduledTime: now, noRetry: () => undefined } as ScheduledController,
        { ...env, ...ON, DB: db } as Env,
        ctx,
      );
      const results = await Promise.allSettled(pending);
      await settle();
      return results.map((r) => r.status);
    };
    expect(await maintain(1)).toEqual(["fulfilled"]);
    expect(sent.events).toEqual([]);
    expect(await maintain(Number.POSITIVE_INFINITY)).toEqual(["rejected"]);
    expect(sent.events.map((e) => [e.transaction, e.exception.values[0].value])).toEqual([
      ["maintenance: backup", "maintenance: backup: Error D1: Error storage reset"],
    ]);
  }, 20_000);

  it("strips whatever else an event might hold", () => {
    const event = scrub({
      user: { ip_address: "203.0.113.9" },
      request: { url: "https://sugi.moe/f/mikalnk7" },
      breadcrumbs: [{ message: "holiday-in-kyoto" }],
      contexts: { a: { b: "secrettoken" } },
      extra: { c: "queryvalue" },
      message: "mika@example.com",
      level: "error",
    });
    expect(event).toEqual({ level: "error" });
  });

  it("names a route by its template, never by the path", () => {
    expect(routeTemplate("/f/mikalnk7")).toBe("/f/:id");
    expect(routeTemplate("/api/uploads/complete")).toBe("/api/uploads/complete");
    expect(routeTemplate("/api/uploads/12")).toBe("/api/uploads/:part");
    expect(routeTemplate("/api/upload/mikalnk7")).toBe("/api/upload/:link");
    expect(routeTemplate("/0123456789abcdef.png")).toBe("/:file");
    expect(routeTemplate("/admin/info/f/mikalnk7")).toBe("other");
    expect(routeTemplate("/reports/7", true)).toBe("admin /reports/:id");
    expect(routeTemplate("/users/mikalnk7/tokens/x/role", true)).toBe("admin /users/:id/tokens/:token/role");
  });

  it("is in the privacy policy, in both languages, only where it is on, and never in the pages", async () => {
    const page = async (path: string, overrides: Partial<Env>) => (await call(new Request(`${MAIN}${path}`), overrides)).text();
    for (const [lang, sentence, abroad] of [
      ["en", "sends an error report to Sentry (Functional Software, Inc.)", "Cloudflare, Resend and Sentry operate"],
      ["zh", "向 Sentry（Functional Software, Inc.）发送一份错误报告", "Cloudflare、Resend 和 Sentry 在多个国家"],
    ]) {
      const on = await page(`/privacy?lang=${lang}`, ON);
      expect(on).toContain(sentence);
      expect(on).toContain(abroad);
      expect(on).toContain(LAST_UPDATED);
      expect(await page(`/privacy?lang=${lang}`, {})).not.toContain("Sentry");
    }
    for (const path of ["/", "/privacy"]) expect(await page(path, ON)).not.toContain(DSN);
  });
});
