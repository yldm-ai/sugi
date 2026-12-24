// Error monitoring of the Worker, off unless the operator sets the SENTRY_DSN secret: a request that fails with a server error, an MCP tool that breaks and a cron or email job that fails are reported to Sentry. Only the Worker reports; the pages load no code of Sentry's.
//
// A report says what the code says and nothing of the visitor's: what failed, the error's class and the database's or the bucket's error code, the route's template (never the path, which can hold a file's id or an upload link), and the functions and lines of the stack. The error's own text can quote a file name, a link or an address, so it never goes into a report. Sources (the HMAC of an IP), IPs, tokens, headers, cookies, query strings and bodies are not passed to this module at all.
import { createStackParser, createTransport, type Event, type ExhaustiveDataCollection } from "@sentry/core";
import { nodeStackLineParser, ServerRuntimeClient } from "@sentry/core/server";
import { env as workerEnv, waitUntil } from "cloudflare:workers";
import { version } from "../package.json";
import { EmailQuotaError } from "./auth/email";
import { HttpError } from "./http";

/** What failed: the headline of a report. */
export type Failure = "request failed" | "MCP tool failed" | "cron failed" | "incoming email failed";

/** How long an error stays quiet after it was reported, so one that every request hits is reported now and then rather than each time. */
export const REPEAT_AFTER_MS = 5 * 60_000;
/** Bounds the kinds of errors remembered for that; at the bound they are forgotten. */
const MAX_KINDS = 256;
const reported = new Map<string, number>();

// Every route by its template. A path that matches none is reported as "other", never as itself.
const PUBLIC_ROUTES = [
  "/ /mine /dev /faq /terms /privacy /login /account /donate /f/:id /a/:id",
  "/mcp /install.sh /healthz /sitemap.xml /robots.txt /manifest.webmanifest /favicon.ico /integrations/sharex.sxcu",
  "/upload /api/upload /api/upload/:link /api/uploads /api/uploads/complete /api/uploads/:part /api/files/:id",
  "/api/albums /api/albums/:id /api/reports /api/me /api/me/files /api/me/albums /api/me/claim /api/me/tokens /api/me/tokens/:id /api/me/passkeys/:id",
  "/auth/email /auth/email/verify /auth/logout /auth/passkey/:action/:step /auth/:provider /auth/:provider/callback",
  "/admin/e2e-inbox /admin/purge-by-source /static/:dir/:file /:file",
].flatMap((group) => group.split(" "));
const ADMIN_ROUTES = [
  "/ /login /logout /files /files/takedown /albums /users /users/:id /search /reports /reports/:id /inspect /takedown /source /source/takedown /source/block /source/unblock",
  "/users/:id/sessions/revoke /users/:id/takedown /users/:id/tokens/:token/revoke /users/:id/tokens/:token/role /content/unblock /blocks /log /sessions/end /system /backup /backup/restore",
].flatMap((group) => group.split(" "));

/** The template of a public path, or of a dashboard path when `admin`. */
export function routeTemplate(pathname: string, admin = false): string {
  const path = pathname.split("/");
  const matches = (template: string) => {
    const parts = template.split("/");
    return parts.length === path.length && parts.every((part, i) => part === path[i] || (part.startsWith(":") && path[i] !== ""));
  };
  const template = (admin ? ADMIN_ROUTES : PUBLIC_ROUTES).find(matches) ?? "other";
  return admin ? `admin ${template}` : template;
}

// 5xx answers that are no fault of the server's: a part this deployment has not configured, and a link someone asked to import that did not work out.
const EXPECTED = /\bconfigured\b|\blink\b|^too many redirects$|^the download was interrupted$/;

function isFault(err: unknown): boolean {
  // 507 and EmailQuotaError are quotas used up.
  if (err instanceof HttpError) return err.status >= 500 && err.status !== 507 && !(err instanceof EmailQuotaError) && !EXPECTED.test(err.message);
  // The client went away.
  return !(err instanceof Error && err.name === "AbortError");
}

const SQLITE_CODE = /\bSQLITE_(?:AUTH|BUSY|CONSTRAINT|CORRUPT|ERROR|FULL|INTERRUPT|IOERR|LOCKED|MISMATCH|NOMEM|TOOBIG)\b/;

/** What is known of an error beyond its class: D1's or R2's error code, or that a connection to one of them was lost. Fixed words and digits only, never the error's text. */
function codeOf(message: string): string {
  const sqlite = SQLITE_CODE.exec(message)?.[0];
  if (sqlite) return sqlite;
  if (message.startsWith("D1_")) return "D1";
  // R2 ends its messages with its code, e.g. "(10001)".
  const r2 = /\((10\d{3})\)$/.exec(message)?.[1];
  if (r2) return `R2 ${r2}`;
  return message === "Network connection lost." ? "connection lost" : "";
}

/** The classes of an error and its causes, with their codes. */
function kindOf(err: unknown): string {
  const kinds: string[] = [];
  let e = err;
  while (e instanceof Error && kinds.length < 8) {
    const name = e instanceof HttpError ? `HttpError ${e.status}` : e.constructor.name;
    const code = codeOf(e.message);
    kinds.push(code ? `${name} ${code}` : name);
    e = e.cause;
  }
  return kinds.join(": ") || typeof err;
}

const parseStack = createStackParser(nodeStackLineParser());

/** The frames of an error's stack. The text starts with the error's message, whose lines could pass for frames, so that is cut off first; a stack that does not hold the message as it is now is left out. */
function framesOf(err: unknown) {
  if (!(err instanceof Error) || !err.stack) return undefined;
  const at = err.stack.indexOf(err.message);
  if (at < 0) return undefined;
  const frames = parseStack(err.stack.slice(at + err.message.length));
  return frames.length > 0 ? { frames } : undefined;
}

// Everything the SDK can collect by itself is off. ExhaustiveDataCollection makes an update of it that adds a kind of data fail the type check rather than turn it on.
const dataCollection = {
  userInfo: false,
  cookies: false,
  httpHeaders: { request: false, response: false },
  httpBodies: [],
  urlQueryParams: false,
  genAI: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  graphQL: { document: false, variables: false },
  mcp: { inputs: false, outputs: false },
  stackFrameVariables: false,
  frameContextLines: 0,
} satisfies ExhaustiveDataCollection;

/** The last look at an event before it is sent. reportError puts none of this in one; should a later change or a new version of the SDK, it still does not leave the Worker. */
export function scrub<E extends Event>(event: E): E {
  delete event.user;
  delete event.request;
  delete event.breadcrumbs;
  delete event.contexts;
  delete event.extra;
  delete event.message;
  return event;
}

// A client lives for one report: invocations of a Worker may not share a request in flight, and a report is rare.
function sentryClient(dsn: string, environment: string): ServerRuntimeClient {
  return new ServerRuntimeClient({
    dsn,
    environment,
    release: `sugi@${version}`,
    platform: "javascript",
    serverName: "sugi",
    sampleRate: 1,
    tracesSampleRate: 0,
    maxBreadcrumbs: 0,
    sendClientReports: false,
    dataCollection,
    integrations: [],
    stackParser: parseStack,
    beforeSend: scrub,
    transport: (options) =>
      createTransport(options, async (request) => {
        const res = await fetch(options.url, { method: "POST", headers: options.headers, body: request.body as BodyInit });
        await res.body?.cancel();
        return { statusCode: res.status };
      }),
  });
}

const DSN = /^https?:\/\/\w+(?::\w+)?@[\w.-]+(?::\d+)?\/(?:[\w.-]+\/)*\d+$/;
let warned = false;

/** The DSN, or null when reporting is off. A malformed one leaves it off and says so once, without quoting it. */
function sentryDsn(env: Env): string | null {
  const dsn = (env.SENTRY_DSN ?? "").trim();
  if (!dsn) return null;
  if (DSN.test(dsn)) return dsn;
  if (!warned) console.error("SENTRY_DSN is not a valid DSN; error reporting is off");
  warned = true;
  return null;
}

/** Reports a server fault in the background; `where` is a route's template or a job's name. Does nothing without SENTRY_DSN, for an expected error, or within five minutes of the same kind of error. */
export function reportError(failure: Failure, where: string, err: unknown, env: Env = workerEnv): void {
  const dsn = sentryDsn(env);
  if (!dsn || !isFault(err)) return;
  const fingerprint = [failure, where, kindOf(err)];
  const key = fingerprint.join("|");
  const now = Date.now();
  if (now - (reported.get(key) ?? Number.NEGATIVE_INFINITY) < REPEAT_AFTER_MS) return;
  if (reported.size >= MAX_KINDS) reported.clear();
  reported.set(key, now);
  const client = sentryClient(dsn, (env.SENTRY_ENVIRONMENT ?? "").trim() || "production");
  client.captureEvent({
    level: "error",
    transaction: where,
    exception: { values: [{ type: failure, value: `${where}: ${kindOf(err)}`, stacktrace: framesOf(err) }] },
    tags: { route: where },
    fingerprint,
  });
  waitUntil(Promise.resolve(client.flush(5000)).finally(() => client.dispose()));
}
