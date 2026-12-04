import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  handleGetMailerWebhook,
  suppressionsFromEvent,
  verifyGetMailerSignature,
  WebhookError,
  type ReceiptStore,
  type SentEmailLedger,
} from "./getmailer-webhook";

const SECRET = "whsec_" + "a1b2c3".repeat(8);
const NOW_MS = 1_900_000_000_000;
const TS = Math.floor(NOW_MS / 1000);

// Exactly how GetMailer signs (src/lib/webhook.ts signWebhookPayload).
function sign(payload: string, ts: number = TS, secret: string = SECRET): string {
  const sig = crypto.createHmac("sha256", secret).update(`${ts}.${payload}`).digest("hex");
  return `t=${ts},v1=${sig}`;
}

test("verifyGetMailerSignature accepts a correctly signed payload", () => {
  const payload = JSON.stringify({ type: "BOUNCED" });
  assert.equal(verifyGetMailerSignature({ secret: SECRET, payload, signature: sign(payload), nowMs: NOW_MS }), true);
});

test("verifyGetMailerSignature rejects a tampered payload, a wrong secret and a malformed header", () => {
  const payload = JSON.stringify({ type: "BOUNCED" });
  const signature = sign(payload);
  assert.equal(verifyGetMailerSignature({ secret: SECRET, payload: payload + "x", signature, nowMs: NOW_MS }), false);
  assert.equal(
    verifyGetMailerSignature({ secret: SECRET, payload, signature: sign(payload, TS, "whsec_other"), nowMs: NOW_MS }),
    false,
  );
  assert.equal(verifyGetMailerSignature({ secret: SECRET, payload, signature: "v1=deadbeef", nowMs: NOW_MS }), false);
  assert.equal(verifyGetMailerSignature({ secret: SECRET, payload, signature: `t=${TS},v1=short`, nowMs: NOW_MS }), false);
  assert.equal(verifyGetMailerSignature({ secret: SECRET, payload, signature: null, nowMs: NOW_MS }), false);
  assert.equal(verifyGetMailerSignature({ secret: "", payload, signature, nowMs: NOW_MS }), false);
});

test("verifyGetMailerSignature rejects a stale or future timestamp (replay guard)", () => {
  const payload = JSON.stringify({ type: "BOUNCED" });
  const signature = sign(payload);
  assert.equal(verifyGetMailerSignature({ secret: SECRET, payload, signature, nowMs: NOW_MS + 600_000 }), false);
  assert.equal(verifyGetMailerSignature({ secret: SECRET, payload, signature, nowMs: NOW_MS - 600_000 }), false);
  assert.equal(verifyGetMailerSignature({ secret: SECRET, payload, signature, nowMs: NOW_MS + 200_000 }), true);
});

test("suppressionsFromEvent: complaints always; hard bounces yes, soft no; others nothing", () => {
  assert.deepEqual(suppressionsFromEvent({ type: "COMPLAINED", data: { recipientEmail: "a@x.com" } }), [
    { email: "a@x.com", reason: "complaint" },
  ]);
  assert.deepEqual(suppressionsFromEvent({ type: "BOUNCED", data: { recipientEmail: "d@x.com", classification: "hard" } }), [
    { email: "d@x.com", reason: "bounce" },
  ]);
  assert.deepEqual(suppressionsFromEvent({ type: "BOUNCED", data: { recipientEmail: "f@x.com", classification: "soft" } }), []);
  assert.deepEqual(suppressionsFromEvent({ type: "BOUNCED", data: { to: ["p@x.com"], bounceType: "Permanent" } }), [
    { email: "p@x.com", reason: "bounce" },
  ]);
  assert.deepEqual(suppressionsFromEvent({ type: "BOUNCED", data: { to: "t@x.com", bounceType: "Transient" } }), []);
  // No classification: treated as hard.
  assert.deepEqual(suppressionsFromEvent({ type: "email.bounced", data: { to: "b@x.com" } }), [
    { email: "b@x.com", reason: "bounce" },
  ]);
  assert.deepEqual(suppressionsFromEvent({ type: "DELIVERED", data: { recipientEmail: "a@x.com" } }), []);
  assert.deepEqual(suppressionsFromEvent({ type: "OPENED", data: { recipientEmail: "a@x.com" } }), []);
});

function stores(ours: string[] = ["gm_1"]) {
  const seen = new Set<string>();
  const suppressed: { email: string; reason: string }[] = [];
  const receipts: ReceiptStore = {
    seen: async (id) => seen.has(id),
    record: async (id) => {
      seen.add(id);
    },
  };
  const ledger: SentEmailLedger = { has: async (id) => ours.includes(id) };
  const suppress = async (s: { email: string; reason: string }) => {
    suppressed.push(s);
  };
  return { seen, suppressed, receipts, ledger, suppress };
}

function request(event: unknown, opts: { deliveryId?: string; signature?: string } = {}) {
  const rawBody = JSON.stringify(event);
  const headers = new Headers({ "X-GetMailer-Signature": opts.signature ?? sign(rawBody) });
  if (opts.deliveryId) headers.set("X-GetMailer-Delivery-Id", opts.deliveryId);
  return { rawBody, headers };
}

const BOUNCE = {
  type: "BOUNCED",
  emailId: "gm_1",
  timestamp: "2030-03-17T17:46:40.000Z",
  data: { recipientEmail: "dead@x.com", classification: "hard", status: "5.1.1" },
};

test("handleGetMailerWebhook: a signed hard bounce for our email suppresses the recipient once", async () => {
  const s = stores();
  const req = request(BOUNCE, { deliveryId: "del_1" });
  const result = await handleGetMailerWebhook({ ...req, secret: SECRET, nowMs: NOW_MS, ...s });
  assert.deepEqual(result, { ok: true, suppressed: 1, type: "BOUNCED" });
  assert.deepEqual(s.suppressed, [{ email: "dead@x.com", reason: "bounce" }]);

  // GetMailer redelivers the same delivery: acknowledged, nothing written again.
  const again = await handleGetMailerWebhook({ ...request(BOUNCE, { deliveryId: "del_1" }), secret: SECRET, nowMs: NOW_MS, ...s });
  assert.equal(again.ignored, "duplicate");
  assert.equal(s.suppressed.length, 1);
});

test("handleGetMailerWebhook: an event about another product's email is acknowledged and ignored", async () => {
  const s = stores(["gm_other"]);
  const result = await handleGetMailerWebhook({ ...request(BOUNCE), secret: SECRET, nowMs: NOW_MS, ...s });
  assert.equal(result.ignored, "foreign_email");
  assert.deepEqual(s.suppressed, []);
});

test("handleGetMailerWebhook: delivered and soft bounces need no work", async () => {
  const s = stores();
  const delivered = await handleGetMailerWebhook({
    ...request({ type: "DELIVERED", emailId: "gm_1", data: { recipientEmail: "a@x.com" } }),
    secret: SECRET,
    nowMs: NOW_MS,
    ...s,
  });
  assert.equal(delivered.ignored, "not_relevant");
  const soft = await handleGetMailerWebhook({
    ...request({ ...BOUNCE, data: { recipientEmail: "a@x.com", classification: "soft" } }),
    secret: SECRET,
    nowMs: NOW_MS,
    ...s,
  });
  assert.equal(soft.ignored, "not_relevant");
  assert.deepEqual(s.suppressed, []);
});

test("handleGetMailerWebhook: rejects a bad signature (401), bad JSON (400) and a missing secret (500)", async () => {
  const s = stores();
  const forged = request(BOUNCE, { signature: sign(JSON.stringify(BOUNCE), TS, "whsec_attacker") });
  await assert.rejects(
    handleGetMailerWebhook({ ...forged, secret: SECRET, nowMs: NOW_MS, ...s }),
    (e: unknown) => e instanceof WebhookError && e.status === 401 && e.message === "invalid_signature",
  );

  const rawBody = "not json";
  await assert.rejects(
    handleGetMailerWebhook({
      rawBody,
      headers: new Headers({ "X-GetMailer-Signature": sign(rawBody) }),
      secret: SECRET,
      nowMs: NOW_MS,
      ...s,
    }),
    (e: unknown) => e instanceof WebhookError && e.status === 400,
  );

  await assert.rejects(
    handleGetMailerWebhook({ ...request(BOUNCE), secret: undefined, nowMs: NOW_MS, ...s }),
    (e: unknown) => e instanceof WebhookError && e.status === 500,
  );
  assert.deepEqual(s.suppressed, []);
});

test("handleGetMailerWebhook: a failed suppression write leaves no receipt, so the retry runs again", async () => {
  const s = stores();
  let fail = true;
  const suppress = async (x: { email: string; reason: string }) => {
    if (fail) throw new Error("db down");
    s.suppressed.push(x);
  };
  await assert.rejects(
    handleGetMailerWebhook({ ...request(BOUNCE, { deliveryId: "del_9" }), secret: SECRET, nowMs: NOW_MS, ...s, suppress }),
  );
  fail = false;
  const retry = await handleGetMailerWebhook({
    ...request(BOUNCE, { deliveryId: "del_9" }),
    secret: SECRET,
    nowMs: NOW_MS,
    ...s,
    suppress,
  });
  assert.equal(retry.suppressed, 1);
});
