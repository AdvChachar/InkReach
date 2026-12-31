import { getServiceSupabase } from "./supabase-admin";

interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  error?: string;
}

const FREE_DAILY_LIMIT = 20;

/**
 * Atomically consumes one generation from the user's daily quota.
 *
 * The counter lives in `profiles`, which regular users can no longer update.
 * The increment happens inside the `consume_generation` Postgres function
 * (service-role only) so concurrent requests cannot bypass it.
 */
export async function checkRateLimit(
  userId: string,
  proMax = 100,
  _existingSupabase?: unknown
): Promise<RateLimitResult> {
  const admin = getServiceSupabase();
  if (!admin) {
    return { allowed: false, remaining: 0, error: "Usage limits are not configured." };
  }

  const { data, error } = await admin.rpc("consume_generation", {
    p_user_id: userId,
    p_pro_max: proMax,
    p_free_max: FREE_DAILY_LIMIT,
  });

  if (error || !data) {
    console.error("consume_generation failed:", error?.message || "no data");
    return { allowed: false, remaining: 0, error: "Unable to verify usage limit. Please try again shortly." };
  }

  if (data.allowed) {
    const { error: logError } = await admin
      .from("usage_logs")
      .insert({ user_id: userId, event_type: "generation", metadata: {} });
    if (logError) console.error("usage_logs insert failed:", logError.message);
  }

  return {
    allowed: Boolean(data.allowed),
    remaining: Number(data.remaining ?? 0),
    error: data.error || undefined,
  };
}
