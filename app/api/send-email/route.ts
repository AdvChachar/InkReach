import { Resend } from "resend";
import { createServerSupabase } from "@/lib/supabase-server";
import { isActivePro } from "@/lib/check-subscription";
import { getServiceSupabase } from "@/lib/supabase-admin";

const MAX_RECIPIENTS_PER_REQUEST = 10;
const DAILY_EMAIL_LIMIT = 100;
const MAX_SUBJECT_LENGTH = 300;
const MAX_HTML_LENGTH = 200_000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function sanitizeTagValue(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 256);
}

export async function POST(req: Request) {
  const supabase = await createServerSupabase(req);
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return Response.json({ error: "Unauthorized. Please sign in." }, { status: 401 });
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("subscription_status, pro_expires_at")
    .eq("id", user.id)
    .single();

  if (!isActivePro(profile)) {
    return Response.json({ error: "Pro subscription required. Upgrade to send emails." }, { status: 403 });
  }

  const resendKey = process.env.RESEND_API_KEY;
  if (!resendKey) {
    return Response.json({ error: "Email service is not configured." }, { status: 503 });
  }

  const admin = getServiceSupabase();
  if (!admin) {
    return Response.json({ error: "Email service is not configured." }, { status: 503 });
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: "Invalid request" }, { status: 400 });
  }

  const { to, subject, html, campaign } = body || {};

  if (typeof subject !== "string" || !subject.trim() || subject.length > MAX_SUBJECT_LENGTH) {
    return Response.json({ error: "Invalid subject" }, { status: 400 });
  }
  if (typeof html !== "string" || !html.trim() || html.length > MAX_HTML_LENGTH) {
    return Response.json({ error: "Invalid email body" }, { status: 400 });
  }
  if (campaign !== undefined && campaign !== null && (typeof campaign !== "string" || campaign.length > 100)) {
    return Response.json({ error: "Invalid campaign" }, { status: 400 });
  }

  const recipients = (Array.isArray(to) ? to : [to])
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);

  if (
    recipients.length === 0 ||
    recipients.length > MAX_RECIPIENTS_PER_REQUEST ||
    recipients.some((value) => !EMAIL_RE.test(value))
  ) {
    return Response.json({ error: "Invalid recipient" }, { status: 400 });
  }

  // Per-user daily cap, enforced server-side and logged for auditing.
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { count, error: countError } = await admin
    .from("usage_logs")
    .select("id", { count: "exact", head: true })
    .eq("user_id", user.id)
    .eq("event_type", "email_send")
    .gte("created_at", since);

  if (countError) {
    console.error("email quota check failed:", countError.message);
    return Response.json({ error: "Unable to verify email quota. Try again shortly." }, { status: 503 });
  }
  if ((count || 0) + recipients.length > DAILY_EMAIL_LIMIT) {
    return Response.json({ error: `Daily email limit reached (${DAILY_EMAIL_LIMIT}/day).` }, { status: 429 });
  }

  const resend = new Resend(resendKey);
  // The sender is chosen server-side only; client-supplied "from" is ignored.
  const from = process.env.EMAIL_FROM || "InkReach <onboarding@resend.dev>";

  const { data, error } = await resend.emails.send({
    from,
    to: recipients,
    subject: subject.trim(),
    html,
    tags: typeof campaign === "string" && campaign ? [{ name: "campaign", value: sanitizeTagValue(campaign) }] : undefined,
  });

  const { error: logError } = await admin.from("usage_logs").insert({
    user_id: user.id,
    event_type: "email_send",
    metadata: {
      ok: !error,
      recipients: recipients.length,
      campaign: typeof campaign === "string" ? campaign.slice(0, 100) : null,
      resend_id: data?.id ?? null,
      error: error ? String(error.message || "send failed").slice(0, 200) : null,
    },
  });
  if (logError) console.error("email log insert failed:", logError.message);

  if (error) {
    console.error("resend send failed:", error.message);
    return Response.json({ error: "Email could not be sent." }, { status: 500 });
  }

  return Response.json({ success: true, id: data?.id });
}
