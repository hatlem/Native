// Inbound GetMailer webhook handling: turns bounce and complaint events into
// OutreachSuppression rows so we never re-send to a dead or hostile address.
//
// Signature (GetMailer src/lib/webhook.ts): header
//   X-GetMailer-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>
// over `${t}.${rawBody}`, keyed with the webhook's secret string as is
// ("whsec_…", not base64-decoded). Each delivery also carries
// X-GetMailer-Delivery-Id, stable across GetMailer's retries of it.
//
// Payload: { type: "BOUNCED" | "COMPLAINED" | "DELIVERED" | …, emailId,
// timestamp, data: { recipientEmail, classification | bounceType, … } }.
// The "email.bounced" spelling of GetMailer's public docs is accepted too.
//
// Whose mail: webhooks belong to a GetMailer account, which can send for more
// than one product, and the payload does not name the sender. So an event
// counts only when its emailId is one GetMailer gave us for a send
// (SentEmail, written by the adapter in getmailer.ts).
//
// Route stays thin (src/app/api/webhooks/getmailer/route.ts); all logic lives
// here so it is unit-testable without spinning up Next.
import crypto from "node:crypto";
import { addSuppression } from "@/lib/outreach/suppression";

const TIMESTAMP_TOLERANCE_S = 300; // reject anything older/newer than 5 min (replay guard)

export const SIGNATURE_HEADER = "x-getmailer-signature";
export const DELIVERY_ID_HEADER = "x-getmailer-delivery-id";
const RECEIPT_PROVIDER = "getmailer";

/**
 * Verify a GetMailer-signed webhook. True only when the v1 signature matches
 * and the timestamp is within tolerance. Constant-time compare; never throws.
 */
export function verifyGetMailerSignature(args: {
  secret: string;
  payload: string;
  signature: string | null;
  nowMs?: number;
}): boolean {
  const { secret, payload, signature } = args;
  if (!secret || !signature) return false;

  let timestamp: string | null = null;
  const provided: string[] = [];
  for (const part of signature.split(",")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t") timestamp = value;
    else if (key === "v1") provided.push(value);
  }
  if (!timestamp || !/^\d+$/.test(timestamp) || provided.length === 0) return false;

  const ts = Number(timestamp);
  const nowS = Math.floor((args.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowS - ts) > TIMESTAMP_TOLERANCE_S) return false;

  const expected = Buffer.from(
    crypto.createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex"),
  );
  return provided.some((sig) => {
    const buf = Buffer.from(sig);
    return buf.length === expected.length && crypto.timingSafeEqual(buf, expected);
  });
}

export type GetMailerEvent = {
  type?: string;
  emailId?: string;
  timestamp?: string;
  data?: {
    emailId?: string;
    recipientEmail?: string;
    to?: string | string[];
    classification?: string;
    bounceType?: string;
  } | null;
};

/** "BOUNCED", "bounced" and "email.bounced" all read as "BOUNCED". */
export function eventType(event: GetMailerEvent): string {
  return (event.type ?? "unknown").replace(/^email\./i, "").toUpperCase();
}

export function eventEmailId(event: GetMailerEvent): string | null {
  const id = event.emailId ?? event.data?.emailId;
  return typeof id === "string" && id ? id : null;
}

function recipients(event: GetMailerEvent): string[] {
  const d = event.data ?? {};
  const raw = d.recipientEmail ? [d.recipientEmail] : Array.isArray(d.to) ? d.to : d.to ? [d.to] : [];
  return raw.filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean);
}

/**
 * Which recipients should be suppressed for this event, and why.
 *  - complaints (spam reports): always suppress.
 *  - bounces: suppress only permanent/hard bounces — a soft bounce (full
 *    mailbox, greylisting) may clear, so we don't burn the address. A bounce
 *    with no classification is treated as hard.
 * Everything else (sent, delivered, opened, …) yields no suppressions.
 */
export function suppressionsFromEvent(event: GetMailerEvent): { email: string; reason: string }[] {
  const type = eventType(event);
  if (type === "COMPLAINED") return recipients(event).map((email) => ({ email, reason: "complaint" }));
  if (type === "BOUNCED") {
    const kind = (event.data?.classification ?? event.data?.bounceType ?? "").toLowerCase();
    if (kind === "soft" || kind === "transient") return [];
    return recipients(event).map((email) => ({ email, reason: "bounce" }));
  }
  return [];
}

export type ReceiptStore = {
  seen(eventId: string): Promise<boolean>;
  record(eventId: string): Promise<void>;
};

export type SentEmailLedger = {
  /** Whether GetMailer gave us this email id for one of our sends. */
  has(providerId: string): Promise<boolean>;
};

export type WebhookResult = {
  ok: true;
  suppressed: number;
  type: string;
  ignored?: "not_relevant" | "foreign_email" | "duplicate";
};

/**
 * Full handler: verify, parse, check ownership, dedupe, suppress. Throws a
 * WebhookError the route turns into a 4xx/5xx.
 */
export async function handleGetMailerWebhook(args: {
  rawBody: string;
  headers: Headers;
  secret: string | undefined;
  nowMs?: number;
  // Injectable for tests; default to the database.
  receipts?: ReceiptStore;
  ledger?: SentEmailLedger;
  suppress?: (s: { email: string; reason: string }) => Promise<void>;
}): Promise<WebhookResult> {
  if (!args.secret) throw new WebhookError("missing_secret", 500);

  const signature = args.headers.get(SIGNATURE_HEADER);
  if (!verifyGetMailerSignature({ secret: args.secret, payload: args.rawBody, signature, nowMs: args.nowMs })) {
    throw new WebhookError("invalid_signature", 401);
  }

  let event: GetMailerEvent;
  try {
    event = JSON.parse(args.rawBody);
  } catch {
    throw new WebhookError("invalid_json", 400);
  }
  if (!event || typeof event !== "object") throw new WebhookError("invalid_json", 400);

  const type = eventType(event);
  const suppressions = suppressionsFromEvent(event);
  // Delivered, opened, a soft bounce: nothing to do, acknowledged so GetMailer
  // does not retry.
  if (suppressions.length === 0) return { ok: true, suppressed: 0, type, ignored: "not_relevant" };

  const emailId = eventEmailId(event);
  const ledger = args.ledger ?? dbLedger;
  if (!emailId || !(await ledger.has(emailId))) {
    // Another product's mail on the same GetMailer account. Valid, not ours.
    return { ok: true, suppressed: 0, type, ignored: "foreign_email" };
  }

  // GetMailer redelivers a failed delivery under the same delivery id.
  const receiptId = args.headers.get(DELIVERY_ID_HEADER) || `${type}:${emailId}`;
  const receipts = args.receipts ?? dbReceiptStore;
  if (await receipts.seen(receiptId)) return { ok: true, suppressed: 0, type, ignored: "duplicate" };

  const suppress = args.suppress ?? addSuppression;
  for (const s of suppressions) await suppress(s);
  // Recorded only after the work succeeded, so a failed delivery is retried.
  // (Suppressions are upserts, so a lost race here is harmless.)
  await receipts.record(receiptId);
  return { ok: true, suppressed: suppressions.length, type };
}

const dbReceiptStore: ReceiptStore = {
  async seen(eventId) {
    const { prisma } = await import("@/lib/prisma");
    const row = await prisma.webhookReceipt.findUnique({
      where: { provider_eventId: { provider: RECEIPT_PROVIDER, eventId } },
      select: { id: true },
    });
    return row !== null;
  },
  async record(eventId) {
    const { prisma } = await import("@/lib/prisma");
    await prisma.webhookReceipt.createMany({
      data: [{ provider: RECEIPT_PROVIDER, eventId }],
      skipDuplicates: true,
    });
  },
};

const dbLedger: SentEmailLedger = {
  async has(providerId) {
    const { prisma } = await import("@/lib/prisma");
    const row = await prisma.sentEmail.findUnique({ where: { providerId }, select: { providerId: true } });
    return row !== null;
  },
};

export class WebhookError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}
