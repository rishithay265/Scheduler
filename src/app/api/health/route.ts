import { NextResponse } from "next/server";

// For uptime checks. Says nothing about configuration or data.
export function GET() {
  return NextResponse.json({ ok: true });
}
