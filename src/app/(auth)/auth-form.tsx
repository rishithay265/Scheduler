"use client";

import Link from "next/link";
import { useActionState, useSyncExternalStore } from "react";
import { Button, Card, Input, Label, Notice } from "@/components/ui";
import type { AuthState } from "./actions";

type Props = {
  mode: "login" | "signup";
  action: (prev: AuthState, formData: FormData) => Promise<AuthState>;
};

export function AuthForm({ mode, action }: Props) {
  const [state, formAction, pending] = useActionState(action, {});
  // The browser's zone, read after hydration. The server renders "UTC".
  const timezone = useSyncExternalStore(
    () => () => {},
    () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    () => "UTC",
  );

  // Where to go after logging in, when an AI agent's access request sent the user here.
  const next = useSyncExternalStore(
    () => () => {},
    () => new URLSearchParams(window.location.search).get("next") ?? "",
    () => "",
  );

  return (
    <Card className="p-6">
      <h1 className="mb-4 text-base font-semibold">{mode === "login" ? "Log in" : "Create your account"}</h1>
      {mode === "login" && next ? (
        <div className="mb-4">
          <Notice tone="info">Log in to answer the access request from your AI agent.</Notice>
        </div>
      ) : null}
      <form action={formAction} className="space-y-4">
        {mode === "login" ? <input type="hidden" name="next" value={next} /> : null}
        <div>
          <Label htmlFor="email">Email</Label>
          <Input id="email" name="email" type="email" autoComplete="email" required />
        </div>
        <div>
          <Label htmlFor="password">Password</Label>
          <Input
            id="password"
            name="password"
            type="password"
            autoComplete={mode === "login" ? "current-password" : "new-password"}
            minLength={mode === "signup" ? 8 : undefined}
            required
          />
        </div>
        {mode === "signup" ? (
          <>
            <input type="hidden" name="timezone" value={timezone} />
            <p className="text-xs text-muted">Times will show in {timezone}. You can change it in Settings.</p>
          </>
        ) : null}
        {state.error ? <Notice tone="error">{state.error}</Notice> : null}
        {state.message ? <Notice tone="success">{state.message}</Notice> : null}
        <Button type="submit" variant="primary" className="w-full" disabled={pending}>
          {pending ? "Working…" : mode === "login" ? "Log in" : "Sign up"}
        </Button>
      </form>
      <p className="mt-4 text-center text-xs text-muted">
        {mode === "login" ? (
          <>
            No account? <Link href="/signup" className="font-medium text-accent hover:underline">Sign up</Link>
          </>
        ) : (
          <>
            Have an account? <Link href="/login" className="font-medium text-accent hover:underline">Log in</Link>
          </>
        )}
      </p>
    </Card>
  );
}
