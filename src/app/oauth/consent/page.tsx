import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { Button, Card, Notice } from "@/components/ui";
import { createClient } from "@/lib/supabase/server";

export const metadata: Metadata = { title: "Allow access" };

// Where Supabase Auth sends the user when an AI agent (an OAuth client) asks
// for access to their Scheduler account. Set as the authorization path in
// Supabase: Authentication > OAuth Server.

type Search = Promise<{ authorization_id?: string; error?: string }>;

function Problem({ children }: { children: React.ReactNode }) {
  return (
    <Card className="p-6">
      <h1 className="mb-3 text-base font-semibold">Access request</h1>
      <Notice tone="error">{children}</Notice>
    </Card>
  );
}

async function Consent({ searchParams }: { searchParams: Search }) {
  const { authorization_id: id, error: failed } = await searchParams;
  if (!id || id.length > 200) return <Problem>This link is missing its request. Start again from the app you were connecting.</Problem>;

  const supabase = await createClient();
  const { data: auth } = await supabase.auth.getUser();
  if (!auth.user) redirect(`/login?next=${encodeURIComponent(`/oauth/consent?authorization_id=${id}`)}`);

  const { data, error } = await supabase.auth.oauth.getAuthorizationDetails(id);
  if (error || !data) {
    return <Problem>This request has expired or was already answered. Start again from the app you were connecting.</Problem>;
  }
  // Already approved earlier: Supabase hands back the redirect straight away.
  if (!("authorization_id" in data)) redirect(data.redirect_url);

  let redirectHost = data.redirect_uri;
  try {
    redirectHost = new URL(data.redirect_uri).host || data.redirect_uri;
  } catch {
    // Keep the raw value.
  }

  return (
    <Card className="p-6">
      <h1 className="mb-1 text-base font-semibold">Allow {data.client.name || "this app"} to use Scheduler?</h1>
      <p className="mb-4 text-sm text-muted">
        Signed in as {auth.user.email}. After you allow it, you return to <span className="font-medium text-zinc-700">{redirectHost}</span>.
      </p>
      <ul className="mb-4 list-disc space-y-1 pl-5 text-sm text-zinc-700">
        <li>See your connected accounts, media, posts and their results</li>
        <li>Create, edit, schedule and delete posts for you</li>
        <li>Add media to your library from a URL</li>
      </ul>
      <p className="mb-4 text-xs text-muted">It never sees your Instagram or X tokens or your password. Posts still go out through Scheduler at the times set.</p>
      {failed ? <div className="mb-4"><Notice tone="error">That did not go through. Try again.</Notice></div> : null}
      <form action="/oauth/consent/decide" method="post" className="flex gap-2">
        <input type="hidden" name="authorization_id" value={id} />
        <Button type="submit" name="decision" value="approve" variant="primary" className="flex-1">Allow</Button>
        <Button type="submit" name="decision" value="deny" className="flex-1">Deny</Button>
      </form>
    </Card>
  );
}

export default function ConsentPage({ searchParams }: { searchParams: Search }) {
  return (
    <main className="flex min-h-screen items-center justify-center px-4 py-12">
      <div className="w-full max-w-md">
        <p className="mb-6 text-center text-lg font-semibold tracking-tight">Scheduler</p>
        <Suspense fallback={<Card className="p-6 text-sm text-muted">Loading…</Card>}>
          <Consent searchParams={searchParams} />
        </Suspense>
      </div>
    </main>
  );
}
