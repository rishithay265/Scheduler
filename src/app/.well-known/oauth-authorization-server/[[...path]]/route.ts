import { metadataCorsOptionsRequestHandler } from "mcp-handler";
import { publicEnv } from "@/lib/env";

// Older MCP clients look for the authorization server's metadata on the MCP
// server's own host. This passes through the document Supabase Auth
// publishes. It answers 404 until the OAuth 2.1 server is switched on in the
// Supabase dashboard (Authentication > OAuth Server).

export async function GET(): Promise<Response> {
  const cors = { "Access-Control-Allow-Origin": "*" };
  const source = `${publicEnv.supabaseUrl.replace(/\/$/, "")}/.well-known/oauth-authorization-server/auth/v1`;
  try {
    const res = await fetch(source, { signal: AbortSignal.timeout(8000), cache: "no-store" });
    if (!res.ok) {
      return Response.json({ error: "oauth_server_not_enabled" }, { status: 404, headers: cors });
    }
    return Response.json(await res.json(), { headers: { ...cors, "Cache-Control": "public, max-age=300" } });
  } catch {
    return Response.json({ error: "authorization_server_unreachable" }, { status: 502, headers: cors });
  }
}

export const OPTIONS = metadataCorsOptionsRequestHandler();
