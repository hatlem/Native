import { log } from "@/lib/log";
import { NextRequest, NextResponse } from "next/server";
import { handleGetMailerWebhook, WebhookError } from "@/lib/mail/getmailer-webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Inbound GetMailer webhook: bounces/complaints → OutreachSuppression.
// Configure in GetMailer (Webhooks → add endpoint
// https://nativespin.com/api/webhooks/getmailer, events BOUNCED + COMPLAINED)
// and put its signing secret in GETMAILER_WEBHOOK_SECRET.
export async function POST(req: NextRequest): Promise<Response> {
  const rawBody = await req.text();
  try {
    const result = await handleGetMailerWebhook({
      rawBody,
      headers: req.headers,
      secret: process.env.GETMAILER_WEBHOOK_SECRET,
    });
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof WebhookError) {
      // 5xx for our own misconfiguration (missing secret) so GetMailer
      // retries; 4xx for a bad or forged request.
      log.error("getmailer_webhook.rejected", { reason: err.message });
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    log.error("getmailer_webhook.error", { err });
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
