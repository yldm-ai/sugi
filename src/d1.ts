// Failures of the database itself, as opposed to those of a statement: naming them without quoting them, and trying again. D1 repeats a read that fails this way on its own, but never a write (https://developers.cloudflare.com/d1/observability/debug-d1/).

// D1's documented failures. `lasting`: trying again within seconds does not help.
const FAILURES: { text: RegExp; reason: string; lasting?: true }[] = [
  { text: /^Network connection lost\.?$/, reason: "connection lost" },
  { text: /^D1 DB reset because its code was updated/, reason: "restarted" },
  { text: /^Internal error while starting up D1 DB storage/, reason: "storage start failed" },
  { text: /^Internal error in D1 DB storage/, reason: "storage reset" },
  { text: /^Replica disconnected from primary/, reason: "replica disconnected" },
  { text: /^Cannot resolve D1 DB/, reason: "unreachable" },
  { text: /^D1 DB storage operation exceeded timeout/, reason: "timeout" },
  { text: /^D1 DB is overloaded/, reason: "overloaded" },
  { text: /^D1 DB's isolate exceeded its memory limit/, reason: "memory limit" },
  { text: /^D1 DB exceeded its CPU time limit/, reason: "CPU limit" },
  { text: /^D1 query result exceeded the maximum response size/, reason: "result too large", lasting: true },
  { text: /^Exceeded maximum DB size/, reason: "database full", lasting: true },
  { text: /^Your account has exceeded D1's maximum account storage/, reason: "account storage full", lasting: true },
  { text: /^Your account has exceeded D1's free tier daily row/, reason: "daily limit", lasting: true },
];

const PREFIX = /^D1_ERROR: /;
const failureOf = (message: string) => FAILURES.find((f) => f.text.test(message.replace(PREFIX, "")));

/** The documented D1 failure a message stands for, in fixed words, or "" when it is none of them. */
export function d1Reason(message: string): string {
  return failureOf(message)?.reason ?? "";
}

/** Whether the same statement may work a moment later. A D1 failure that is not documented counts too; one of SQLite's (a wrong statement, a constraint) does not. */
function mayPass(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const known = failureOf(err.message);
  if (known) return !known.lasting;
  return PREFIX.test(err.message) && !/\bSQLITE_[A-Z]+/.test(err.message);
}

/** The waits before the second and the third try; up to half as long again is added at random. */
const WAITS_MS = [500, 2000];

/** Runs database work and repeats it when D1 fails for a moment; the last error is thrown. A failed write may have been stored all the same, so only for work that can be repeated. */
export async function retryD1<T>(work: () => Promise<T>): Promise<T> {
  for (const wait of WAITS_MS) {
    try {
      return await work();
    } catch (err) {
      if (!mayPass(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, wait * (1 + Math.random() / 2)));
    }
  }
  return work();
}
