import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";

export function isActivePro(profile: { subscription_status?: string | null; pro_expires_at?: string | null } | null | undefined) {
  if (profile?.subscription_status !== "pro") return false;
  if (!profile.pro_expires_at) return true;
  return new Date(profile.pro_expires_at).getTime() > Date.now();
}

export async function requireSubscription() {
  const cookieStore = await cookies();
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value, options }) => cookieStore.set(name, value, options));
        },
      },
    }
  );

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return { allowed: false, error: "Unauthorized. Please sign in.", status: 401 };
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("subscription_status, pro_expires_at")
    .eq("id", user.id)
    .single();

  if (!isActivePro(profile)) {
    return { allowed: false, error: "Pro subscription required. Visit /pricing to upgrade.", status: 403 };
  }

  return { allowed: true, user, profile, supabase };
}
