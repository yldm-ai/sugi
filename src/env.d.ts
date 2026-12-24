// Secrets are not declared in wrangler.jsonc, so `wrangler types` cannot see them; they are optional because each one switches a feature on or off.
interface SugiSecrets {
  IP_HASH_SECRET?: string;
  ADMIN_TOKEN?: string;
  UPLOAD_TOKEN?: string;
  TRUSTED_TOKEN?: string;
  CF_PURGE_TOKEN?: string;
  RESEND_API_KEY?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** The one test address (e2e-…@sugi.moe) whose mail the Worker keeps for end-to-end tests of email login. */
  E2E_INBOX?: string;
  /** Where the daily ops report and alert emails go. */
  OPS_EMAIL?: string;
  /** The Sentry project server errors are reported to (src/monitoring.ts); unset: nothing is reported. */
  SENTRY_DSN?: string;
  /** The environment on those reports; unset: "production". */
  SENTRY_ENVIRONMENT?: string;
  /** Optional second R2 bucket the cron backs permanent files up to (src/backup.ts); not in the template config. */
  BACKUP?: R2Bucket;
}

interface Env extends SugiSecrets {}

declare namespace Cloudflare {
  interface Env extends SugiSecrets {}
}
