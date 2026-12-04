// Outgoing email through GetMailer (POST https://getmailer.co/api/emails).
//
// One adapter for every email NativeSpin sends: auth mail, notices, outreach,
// price requests, the newsletter. Callers go through lib/notify.ts
// (`emailAdapter` / `sendEmailNow`); this module only decides how one message
// reaches GetMailer.
//
// Delivery rules:
//   - 429 ("later") and 5xx (GetMailer unwell) are retried, at most
//     SEND_RETRIES times, waiting what GetMailer asks for (`Retry-After`
//     header or the body's `retryAfter`), capped at MAX_RETRY_WAIT_MS.
//   - Every other 4xx is a decision retrying cannot change (suppressed
//     address, invalid address, unverified sender domain): thrown at once as
//     a non-retryable EmailSendError. A suppressed recipient is an
//     EmailSuppressedError and is added to the outreach suppression list, so
//     campaigns stop picking the address.
//   - Every attempt has a 10 s deadline. A timeout or connection error is not
//     retried here (GetMailer may have sent the mail); the caller's own retry
//     (the email.send job) decides.
//   - All attempts for one message share one Idempotency-Key, so a retry after
//     a lost answer never sends the mail twice.
//   - A circuit breaker stops hammering GetMailer while it is down: after
//     CIRCUIT_FAILURE_THRESHOLD failures (timeouts, connection errors, 5xx)
//     within CIRCUIT_WINDOW_MS, sends fail at once for CIRCUIT_OPEN_MS, then
//     one trial goes through. 4xx answers never open it.
//
// What GetMailer is told:
//   - enableTracking: false — GetMailer would otherwise rewrite every link
//     through its own redirect, and our emails carry credentials (sign-in
//     links, invitations, offer links). Nothing in NativeSpin reads opens or
//     clicks.
//   - listUnsubscribe: false — GetMailer adds its own one-click opt-out to
//     single-recipient mail unless told not to. A sign-in email must not carry
//     one (it would suppress the address for all future sign-in mail). Mail
//     that should have an opt-out (outreach, price requests, newsletter)
//     sets its own List-Unsubscribe header, which GetMailer keeps.
//
// Every accepted email's GetMailer id is written to SentEmail, so the
// webhook (getmailer-webhook.ts) acts only on events about our own mail.
import { randomUUID } from "node:crypto";
import { log } from "@/lib/log";
import { fetchWithTimeout } from "@/lib/fetch-timeout";
import type { EmailAdapter, EmailMessage } from "@/lib/notify";

export const GETMAILER_API_URL = "https://getmailer.co/api/emails";
export const GETMAILER_TIMEOUT_MS = 10_000;
export const DEFAULT_FROM = "NativeSpin <noreply@nativespin.com>";
/** Shown in GetMailer's dashboard, so NativeSpin's mail can be told apart. */
export const GETMAILER_TAG = "nativespin";

/** Attempts after the first, for answers that say "later", not "no". */
export const SEND_RETRIES = 2;
/** Never hold a caller longer than this per wait, whatever the server asks. */
export const MAX_RETRY_WAIT_MS = 30_000;
/** Wait when a 429/5xx names no delay. */
export const DEFAULT_RETRY_WAIT_MS = 5_000;

export const CIRCUIT_FAILURE_THRESHOLD = 5;
export const CIRCUIT_WINDOW_MS = 60_000;
export const CIRCUIT_OPEN_MS = 30_000;

export class EmailSendError extends Error {
  constructor(
    readonly code: string,
    readonly statusCode: number | null,
    message: string,
    /** False when trying again cannot help (any 4xx but 429). */
    readonly retryable: boolean,
  ) {
    super(`GetMailer rejected email (${code}${statusCode ? ` ${statusCode}` : ""}): ${message}`);
    this.name = "EmailSendError";
  }
}

/** GetMailer refused because the recipient is on its suppression list. */
export class EmailSuppressedError extends EmailSendError {
  constructor(message: string) {
    super("suppressed", 400, message, false);
    this.name = "EmailSuppressedError";
  }
}

/**
 * Minimal in-process circuit breaker. `now` is injectable for tests.
 */
export class CircuitBreaker {
  private failures: number[] = [];
  private openedAt: number | null = null;
  private trialInFlight = false;

  constructor(
    private readonly opts: { threshold: number; windowMs: number; openMs: number },
    private readonly now: () => number = Date.now,
  ) {}

  /** Throws when open; otherwise lets the call through (one trial when half-open). */
  enter(): void {
    if (this.openedAt === null) return;
    if (this.now() - this.openedAt < this.opts.openMs || this.trialInFlight) {
      throw new EmailSendError("circuit_open", null, "GetMailer is failing; sends are paused briefly", true);
    }
    this.trialInFlight = true;
  }

  success(): void {
    this.failures = [];
    this.openedAt = null;
    this.trialInFlight = false;
  }

  failure(): void {
    const t = this.now();
    if (this.trialInFlight) {
      // The half-open trial failed: stay open for another period.
      this.trialInFlight = false;
      this.openedAt = t;
      return;
    }
    this.failures = this.failures.filter((f) => t - f < this.opts.windowMs);
    this.failures.push(t);
    if (this.failures.length >= this.opts.threshold) this.openedAt = t;
  }

  /** Neither success nor failure (a 4xx): releases a half-open trial. */
  neutral(): void {
    this.trialInFlight = false;
  }

  get isOpen(): boolean {
    return this.openedAt !== null;
  }
}

const sharedCircuit = new CircuitBreaker({
  threshold: CIRCUIT_FAILURE_THRESHOLD,
  windowMs: CIRCUIT_WINDOW_MS,
  openMs: CIRCUIT_OPEN_MS,
});

/**
 * How long to wait before trying again, or null when the answer is final.
 * 429 and 5xx may be retried; every other status is a decision.
 */
export function retryDelayMs(status: number, retryAfterHeader: string | null, body: unknown): number | null {
  if (status !== 429 && status < 500) return null;
  const fromHeader = Number(retryAfterHeader);
  const fromBody = Number((body as { retryAfter?: unknown } | null)?.retryAfter);
  const seconds = [fromHeader, fromBody].find((v) => Number.isFinite(v) && v > 0);
  return Math.min(seconds ? seconds * 1000 : DEFAULT_RETRY_WAIT_MS, MAX_RETRY_WAIT_MS);
}

function isSuppressionRefusal(status: number, body: unknown): boolean {
  if (status !== 400) return false;
  const error = (body as { error?: unknown } | null)?.error;
  return typeof error === "string" && /suppression list/i.test(error);
}

// GetMailer's own words, never the full body: a refusal body can list the
// recipient addresses, and this message ends up in logs and on /desk/jobs.
function errorText(status: number, body: unknown): { code: string; message: string } {
  const b = (body ?? {}) as { error?: unknown; code?: unknown };
  const code = typeof b.code === "string" && b.code ? b.code : `http_${status}`;
  const message = typeof b.error === "string" && b.error ? b.error.slice(0, 300) : "no error message";
  return { code, message };
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => "");
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export type GetMailerDeps = {
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  circuit?: CircuitBreaker;
  idempotencyKey?: () => string;
  /** Remembers an accepted email's GetMailer id for the webhook. */
  recordSent?: (providerId: string) => Promise<void>;
  /** Called when GetMailer refuses a suppressed recipient. */
  onSuppressed?: (email: string) => Promise<void>;
};

async function dbRecordSent(providerId: string): Promise<void> {
  const { prisma } = await import("@/lib/prisma");
  await prisma.sentEmail.createMany({ data: [{ providerId }], skipDuplicates: true });
}

async function dbOnSuppressed(email: string): Promise<void> {
  const { addSuppression } = await import("@/lib/outreach/suppression");
  await addSuppression({ email, reason: "provider_suppressed" });
}

export function buildRequestBody(msg: EmailMessage, defaults: { from: string; replyTo?: string }) {
  const replyTo = msg.replyTo ?? defaults.replyTo;
  return {
    from: msg.from ?? defaults.from,
    to: msg.to,
    subject: msg.subject,
    text: msg.text,
    ...(msg.html ? { html: msg.html } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(msg.headers && Object.keys(msg.headers).length > 0 ? { headers: msg.headers } : {}),
    tags: [GETMAILER_TAG],
    enableTracking: false,
    listUnsubscribe: false,
  };
}

/**
 * The GetMailer adapter, or null when GETMAILER_API_KEY is unset (see
 * selectEmailAdapter for what happens then).
 */
export function makeGetMailerAdapter(
  env: NodeJS.ProcessEnv = process.env,
  deps: GetMailerDeps = {},
): EmailAdapter | null {
  const apiKey = env.GETMAILER_API_KEY?.trim();
  if (!apiKey) return null;

  const doFetch = deps.fetch ?? ((url: string, init: RequestInit) => fetchWithTimeout(url, init, GETMAILER_TIMEOUT_MS));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const circuit = deps.circuit ?? sharedCircuit;
  const newKey = deps.idempotencyKey ?? randomUUID;
  const recordSent = deps.recordSent ?? dbRecordSent;
  const onSuppressed = deps.onSuppressed ?? dbOnSuppressed;
  const defaults = {
    from: env.AUTH_EMAIL_FROM?.trim() || DEFAULT_FROM,
    replyTo: env.AUTH_EMAIL_REPLY_TO?.trim() || undefined,
  };

  return async (msg) => {
    const body = JSON.stringify(buildRequestBody(msg, defaults));
    const idempotencyKey = newKey();

    for (let attempt = 0; ; attempt++) {
      circuit.enter();
      let res: Response;
      try {
        res = await doFetch(GETMAILER_API_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "Idempotency-Key": idempotencyKey,
          },
          body,
        });
      } catch (err) {
        circuit.failure();
        const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
        throw new EmailSendError(
          timedOut ? "timeout" : "network_error",
          null,
          err instanceof Error ? err.message : String(err),
          true,
        );
      }

      if (res.ok) {
        circuit.success();
        const data = (await readJson(res)) as { id?: unknown; status?: unknown } | null;
        const id = typeof data?.id === "string" ? data.id : null;
        if (!id) {
          // Accepted, so it is not retried (that could send it twice); without
          // an id its bounces cannot be matched by the webhook.
          log.error("mail.getmailer_missing_id", { status: res.status });
          return;
        }
        try {
          await recordSent(id);
        } catch (err) {
          log.warn("mail.sent_email_record_failed", { providerId: id, err });
        }
        if (data?.status === "queued") log.warn("mail.getmailer_queued", { providerId: id });
        return;
      }

      if (res.status >= 500) circuit.failure();
      else circuit.neutral();

      const errBody = await readJson(res);
      const delay = attempt < SEND_RETRIES ? retryDelayMs(res.status, res.headers.get("retry-after"), errBody) : null;
      if (delay !== null) {
        log.warn("mail.getmailer_retry", { status: res.status, attempt: attempt + 1, delayMs: delay });
        await sleep(delay);
        continue;
      }

      const { code, message } = errorText(res.status, errBody);
      if (isSuppressionRefusal(res.status, errBody)) {
        try {
          await onSuppressed(msg.to);
        } catch (err) {
          log.warn("mail.suppression_record_failed", { err });
        }
        throw new EmailSuppressedError(message);
      }
      const retryable = res.status === 429 || res.status >= 500;
      throw new EmailSendError(code, res.status, message, retryable);
    }
  };
}

/** Production without a key: every send fails loudly instead of vanishing. */
export const notConfiguredAdapter: EmailAdapter = async () => {
  throw new EmailSendError("not_configured", null, "GETMAILER_API_KEY is not set", false);
};

/**
 * Which adapter the server installs at boot (lib/mail/index.ts):
 *   - EMAIL_LOG_ONLY=1: none, the console adapter prints instead of sending
 *     (CI's browser suite and local runs read links from the log).
 *   - GETMAILER_API_KEY set: GetMailer.
 *   - production without a key: an adapter that throws (boot also refuses to
 *     start; lib/env.ts).
 *   - otherwise (dev, test): none, the console adapter.
 */
export function selectEmailAdapter(
  env: NodeJS.ProcessEnv = process.env,
  deps: GetMailerDeps = {},
): EmailAdapter | null {
  if (env.EMAIL_LOG_ONLY === "1") return null;
  const adapter = makeGetMailerAdapter(env, deps);
  if (adapter) return adapter;
  if (env.NODE_ENV === "production") return notConfiguredAdapter;
  return null;
}
