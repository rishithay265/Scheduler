import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";

// Records the user's answer on the consent page and sends the browser back
// to the app that asked. A plain form post and a 303, so the browser follows
// the redirect itself, whatever scheme the app's callback uses.

export async function POST(request: NextRequest): Promise<Response> {
  const back = (id: string) => NextResponse.redirect(new URL(`/oauth/consent?authorization_id=${encodeURIComponent(id)}&error=1`, request.url), 303);

  // Only this site's own consent form may post here.
  const origin = request.headers.get("origin");
  if (origin && origin !== request.nextUrl.origin) return new Response("Forbidden", { status: 403 });

  const form = await request.formData();
  const id = String(form.get("authorization_id") ?? "");
  const decision = String(form.get("decision") ?? "");
  if (!id || id.length > 200 || (decision !== "approve" && decision !== "deny")) return new Response("Bad request", { status: 400 });

  const supabase = await createClient();
  const { data: auth } = await supabase.auth.getUser();
  if (!auth.user) {
    return NextResponse.redirect(new URL(`/login?next=${encodeURIComponent(`/oauth/consent?authorization_id=${id}`)}`, request.url), 303);
  }

  const { data, error } =
    decision === "approve"
      ? await supabase.auth.oauth.approveAuthorization(id, { skipBrowserRedirect: true })
      : await supabase.auth.oauth.denyAuthorization(id, { skipBrowserRedirect: true });
  if (error || !data?.redirect_url) return back(id);
  return new Response(null, { status: 303, headers: { Location: data.redirect_url } });
}
