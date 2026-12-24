import Link from "next/link";
import { Suspense } from "react";
import { Nav, NavLinks } from "@/components/nav";
import { buttonClass } from "@/components/ui";
import { requireUser } from "@/lib/auth";

async function UserBox() {
  const { user } = await requireUser();
  return (
    <div className="min-w-0">
      <p className="truncate text-xs text-zinc-700" title={user.email}>{user.email}</p>
      <p className="truncate text-xs text-muted">{user.timezone}</p>
    </div>
  );
}

export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col md:flex-row">
      <aside className="flex shrink-0 flex-col gap-4 border-b border-line bg-white px-3 py-3 md:sticky md:top-0 md:h-screen md:w-56 md:border-r md:border-b-0 md:py-5">
        <div className="flex items-center justify-between px-2.5">
          <Link href="/calendar" className="text-base font-semibold tracking-tight">Scheduler</Link>
          <Link href="/posts/new" className={buttonClass("primary", "sm")}>New post</Link>
        </div>
        <Suspense fallback={<NavLinks pathname="" />}>
          <Nav />
        </Suspense>
        <div className="mt-auto hidden items-center justify-between gap-2 border-t border-line px-2.5 pt-3 md:flex">
          <Suspense fallback={<div className="h-8" />}>
            <UserBox />
          </Suspense>
          <form action="/auth/signout" method="post">
            <button type="submit" className={buttonClass("ghost", "sm")}>Log out</button>
          </form>
        </div>
      </aside>
      <main className="min-w-0 flex-1 px-4 py-6 md:px-8 md:py-8">
        <Suspense fallback={<p className="text-sm text-muted">Loading…</p>}>{children}</Suspense>
      </main>
    </div>
  );
}
