import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CircuitBreaker,
  EmailSendError,
  EmailSuppressedError,
  GETMAILER_API_URL,
  MAX_RETRY_WAIT_MS,
  makeGetMailerAdapter,
  notConfiguredAdapter,
  retryDelayMs,
  selectEmailAdapter,
  type GetMailerDeps,
} from "./getmailer";

const ENV = {
  NODE_ENV: "test",
  GETMAILER_API_KEY: "gm_test_key",
  AUTH_EMAIL_FROM: "NativeSpin <noreply@nativespin.com>",
  AUTH_EMAIL_REPLY_TO: "support@nativespin.com",
} as NodeJS.ProcessEnv;

type Call = { url: string; init: RequestInit; body: Record<string, unknown>; headers: Record<string, string> };

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

// A scripted GetMailer: each call takes the next response (or throws it).
function harness(responses: Array<Response | Error>, extra: Partial<GetMailerDeps> = {}) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const recorded: string[] = [];
  const suppressed: string[] = [];
  const deps: GetMailerDeps = {
    fetch: async (url, init) => {
      calls.push({
        url,
        init,
        body: JSON.parse(String(init.body)),
        headers: init.headers as Record<string, string>,
      });
      const next = responses.shift();
      if (!next) throw new Error("unexpected extra call");
      if (next instanceof Error) throw next;
      return next;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    circuit: new CircuitBreaker({ threshold: 5, windowMs: 60_000, openMs: 30_000 }),
    idempotencyKey: () => "idem-1",
    recordSent: async (id) => {
      recorded.push(id);
    },
    onSuppressed: async (email) => {
      suppressed.push(email);
    },
    ...extra,
  };
  return { calls, sleeps, recorded, suppressed, deps };
}

const OK = () => json(200, { id: "gm_email_1", status: "sent" });

test("makeGetMailerAdapter returns null when GETMAILER_API_KEY is absent or blank", () => {
  assert.equal(makeGetMailerAdapter({ NODE_ENV: "test" } as NodeJS.ProcessEnv), null);
  assert.equal(makeGetMailerAdapter({ NODE_ENV: "test", GETMAILER_API_KEY: " " } as NodeJS.ProcessEnv), null);
});

test("request shape: endpoint, bearer key, idempotency key, defaults, tracking and opt-out off", async () => {
  const h = harness([OK()]);
  const adapter = makeGetMailerAdapter(ENV, h.deps);
  assert.ok(adapter);

  await adapter({ to: "buyer@example.com", subject: "Hi", text: "Body", html: "<p>Body</p>" });

  assert.equal(h.calls.length, 1);
  const [call] = h.calls;
  assert.equal(call.url, GETMAILER_API_URL);
  assert.equal(call.init.method, "POST");
  assert.equal(call.headers.Authorization, "Bearer gm_test_key");
  assert.equal(call.headers["Content-Type"], "application/json");
  assert.equal(call.headers["Idempotency-Key"], "idem-1");
  assert.deepEqual(call.body, {
    from: "NativeSpin <noreply@nativespin.com>",
    to: "buyer@example.com",
    subject: "Hi",
    text: "Body",
    html: "<p>Body</p>",
    replyTo: "support@nativespin.com",
    tags: ["nativespin"],
    enableTracking: false,
    listUnsubscribe: false,
  });
  assert.deepEqual(h.recorded, ["gm_email_1"]);
});

test("per-message from, replyTo and List-Unsubscribe headers override the defaults", async () => {
  const h = harness([OK()]);
  const adapter = makeGetMailerAdapter(ENV, h.deps);
  assert.ok(adapter);

  await adapter({
    to: "editor@example.no",
    subject: "Rate card",
    text: "Body",
    from: "Elias <partnerships@nativespin.com>",
    replyTo: "partnerships@nativespin.com",
    headers: {
      "List-Unsubscribe": "<https://nativespin.com/u/x>",
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  });

  const { body } = h.calls[0];
  assert.equal(body.from, "Elias <partnerships@nativespin.com>");
  assert.equal(body.replyTo, "partnerships@nativespin.com");
  assert.deepEqual(body.headers, {
    "List-Unsubscribe": "<https://nativespin.com/u/x>",
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  });
});

test("omits replyTo, html and headers when nothing sets them; falls back to the default sender", async () => {
  const h = harness([OK()]);
  const adapter = makeGetMailerAdapter({ NODE_ENV: "test", GETMAILER_API_KEY: "k" } as NodeJS.ProcessEnv, h.deps);
  assert.ok(adapter);

  await adapter({ to: "a@example.com", subject: "s", text: "t", headers: {} });

  const { body } = h.calls[0];
  assert.equal(body.from, "NativeSpin <noreply@nativespin.com>");
  assert.equal("replyTo" in body, false);
  assert.equal("html" in body, false);
  assert.equal("headers" in body, false);
});

test("429 is retried after Retry-After, with the same idempotency key", async () => {
  const h = harness([json(429, { error: "Rate limit" }, { "Retry-After": "7" }), OK()]);
  const adapter = makeGetMailerAdapter(ENV, h.deps);
  assert.ok(adapter);

  await adapter({ to: "a@example.com", subject: "s", text: "t" });

  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.sleeps, [7_000]);
  assert.equal(h.calls[0].headers["Idempotency-Key"], h.calls[1].headers["Idempotency-Key"]);
  assert.deepEqual(h.recorded, ["gm_email_1"]);
});

test("429 without a header honours the body's retryAfter, capped", async () => {
  const h = harness([json(429, { error: "slow down", retryAfter: 600 }), OK()]);
  const adapter = makeGetMailerAdapter(ENV, h.deps);
  assert.ok(adapter);

  await adapter({ to: "a@example.com", subject: "s", text: "t" });
  assert.deepEqual(h.sleeps, [MAX_RETRY_WAIT_MS]);
});

test("5xx is retried, then gives up after two retries with a retryable error", async () => {
  const h = harness([json(503, { error: "down" }), json(502, {}), json(500, { error: "still down" })]);
  const adapter = makeGetMailerAdapter(ENV, h.deps);
  assert.ok(adapter);

  await assert.rejects(adapter({ to: "a@example.com", subject: "s", text: "t" }), (err: unknown) => {
    assert.ok(err instanceof EmailSendError);
    assert.equal(err.statusCode, 500);
    assert.equal(err.retryable, true);
    assert.match(err.message, /still down/);
    return true;
  });
  assert.equal(h.calls.length, 3);
  assert.equal(h.sleeps.length, 2);
  assert.deepEqual(h.recorded, []);
});

test("other 4xx are final: no retry, non-retryable error with GetMailer's code", async () => {
  const h = harness([json(403, { error: "Sender domain is not verified on this account", code: "SENDER_DOMAIN_NOT_OWNED" })]);
  const adapter = makeGetMailerAdapter(ENV, h.deps);
  assert.ok(adapter);

  await assert.rejects(adapter({ to: "a@example.com", subject: "s", text: "t" }), (err: unknown) => {
    assert.ok(err instanceof EmailSendError);
    assert.ok(!(err instanceof EmailSuppressedError));
    assert.equal(err.code, "SENDER_DOMAIN_NOT_OWNED");
    assert.equal(err.statusCode, 403);
    assert.equal(err.retryable, false);
    return true;
  });
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.sleeps, []);
  assert.deepEqual(h.suppressed, []);
});

test("a suppressed recipient: no retry, EmailSuppressedError, address added to the suppression list", async () => {
  const h = harness([
    json(400, { error: "All recipients are on the suppression list", suppressed: ["dead@example.com"] }),
  ]);
  const adapter = makeGetMailerAdapter(ENV, h.deps);
  assert.ok(adapter);

  await assert.rejects(adapter({ to: "dead@example.com", subject: "s", text: "t" }), (err: unknown) => {
    assert.ok(err instanceof EmailSuppressedError);
    assert.equal(err.retryable, false);
    // GetMailer's sentence, not its body: the address list stays out of logs.
    assert.doesNotMatch(err.message, /dead@example\.com/);
    return true;
  });
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.suppressed, ["dead@example.com"]);
});

test("a timeout is not retried in-process and surfaces as a retryable error", async () => {
  const timeout = new DOMException("The operation timed out", "TimeoutError");
  const h = harness([timeout]);
  const adapter = makeGetMailerAdapter(ENV, h.deps);
  assert.ok(adapter);

  await assert.rejects(adapter({ to: "a@example.com", subject: "s", text: "t" }), (err: unknown) => {
    assert.ok(err instanceof EmailSendError);
    assert.equal(err.code, "timeout");
    assert.equal(err.retryable, true);
    return true;
  });
  assert.equal(h.calls.length, 1);
});

test("a failure to record the sent id does not fail the send", async () => {
  const h = harness([OK()], {
    recordSent: async () => {
      throw new Error("db down");
    },
  });
  const adapter = makeGetMailerAdapter(ENV, h.deps);
  assert.ok(adapter);
  await adapter({ to: "a@example.com", subject: "s", text: "t" });
});

test("circuit breaker opens after repeated failures and fails fast, then lets a trial through", async () => {
  let now = 0;
  const circuit = new CircuitBreaker({ threshold: 2, windowMs: 60_000, openMs: 30_000 }, () => now);
  const h = harness([new TypeError("fetch failed"), new TypeError("fetch failed"), OK()], { circuit });
  const adapter = makeGetMailerAdapter(ENV, h.deps);
  assert.ok(adapter);
  const send = () => adapter({ to: "a@example.com", subject: "s", text: "t" });

  await assert.rejects(send(), (e: unknown) => e instanceof EmailSendError && e.code === "network_error");
  await assert.rejects(send(), (e: unknown) => e instanceof EmailSendError && e.code === "network_error");
  assert.equal(circuit.isOpen, true);

  // Open: no request reaches GetMailer.
  await assert.rejects(send(), (e: unknown) => e instanceof EmailSendError && e.code === "circuit_open");
  assert.equal(h.calls.length, 2);

  // After the open period one trial goes through and closes it.
  now = 31_000;
  await send();
  assert.equal(h.calls.length, 3);
  assert.equal(circuit.isOpen, false);
});

test("4xx answers never open the circuit", async () => {
  const circuit = new CircuitBreaker({ threshold: 1, windowMs: 60_000, openMs: 30_000 });
  const h = harness([json(422, { error: "Content rejected" })], { circuit });
  const adapter = makeGetMailerAdapter(ENV, h.deps);
  assert.ok(adapter);
  await assert.rejects(adapter({ to: "a@example.com", subject: "s", text: "t" }), EmailSendError);
  assert.equal(circuit.isOpen, false);
});

test("retryDelayMs: only 429 and 5xx, header before body, capped, default otherwise", () => {
  assert.equal(retryDelayMs(400, "10", null), null);
  assert.equal(retryDelayMs(404, null, { retryAfter: 5 }), null);
  assert.equal(retryDelayMs(429, "3", { retryAfter: 9 }), 3_000);
  assert.equal(retryDelayMs(429, null, { retryAfter: 9 }), 9_000);
  assert.equal(retryDelayMs(503, null, null), 5_000);
  assert.equal(retryDelayMs(429, "3600", null), MAX_RETRY_WAIT_MS);
});

test("selectEmailAdapter: log-only, GetMailer, refusing in production, console otherwise", async () => {
  assert.equal(selectEmailAdapter({ NODE_ENV: "production", GETMAILER_API_KEY: "k", EMAIL_LOG_ONLY: "1" } as NodeJS.ProcessEnv), null);
  assert.equal(typeof selectEmailAdapter({ NODE_ENV: "production", GETMAILER_API_KEY: "k" } as NodeJS.ProcessEnv), "function");
  assert.equal(selectEmailAdapter({ NODE_ENV: "production" } as NodeJS.ProcessEnv), notConfiguredAdapter);
  assert.equal(selectEmailAdapter({ NODE_ENV: "development" } as NodeJS.ProcessEnv), null);

  await assert.rejects(notConfiguredAdapter({ to: "a@example.com", subject: "s", text: "t" }), (err: unknown) => {
    assert.ok(err instanceof EmailSendError);
    assert.equal(err.code, "not_configured");
    assert.match(err.message, /GETMAILER_API_KEY/);
    return true;
  });
});
