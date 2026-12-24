import "server-only";
import { cache } from "react";
import { redirect } from "next/navigation";
import { createClient } from "./supabase/server";
import type { UserRow } from "./types";

/**
 * The signed-in user and a client that acts as them. Redirects to /login
 * when there is no valid session. Every page, action and route handler that
 * touches user data starts here.
 */
export const requireUser = cache(async () => {
  const supabase = await createClient();
  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user) redirect("/login");

  const { data: profile } = await supabase
    .from("users")
    .select("id, email, timezone, email_alerts, alert_email")
    .eq("id", data.user.id)
    .maybeSingle<UserRow>();

  const user: UserRow = profile ?? {
    id: data.user.id,
    email: data.user.email ?? "",
    timezone: "UTC",
    email_alerts: true,
    alert_email: null,
  };
  return { supabase, user };
});
