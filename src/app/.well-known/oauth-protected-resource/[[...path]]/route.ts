import { generateProtectedResourceMetadata, getPublicOrigin, metadataCorsOptionsRequestHandler } from "mcp-handler";
import { publicEnv } from "@/lib/env";

// RFC 9728 metadata for the MCP server. It tells an agent which
// authorization server issues tokens for /mcp: this project's Supabase Auth.
// Served at /.well-known/oauth-protected-resource and .../mcp.

export function GET(request: Request): Response {
  const metadata = generateProtectedResourceMetadata({
    resourceUrl: `${getPublicOrigin(request)}/mcp`,
    authServerUrls: [`${publicEnv.supabaseUrl.replace(/\/$/, "")}/auth/v1`],
    additionalMetadata: { bearer_methods_supported: ["header"], resource_name: "Scheduler" },
  });
  return Response.json(metadata, {
    headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=3600" },
  });
}

export const OPTIONS = metadataCorsOptionsRequestHandler();
