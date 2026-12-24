import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { agentContext, verifyBearer } from "@/lib/mcp/context";
import { registerTools, SERVER_INSTRUCTIONS } from "@/lib/mcp/tools";

// The MCP server for AI agents, at /mcp (Streamable HTTP, stateless).
// Agents sign in with OAuth through this project's Supabase Auth and send the
// resulting access token as a bearer token. A request without a valid token
// gets a 401 that points at /.well-known/oauth-protected-resource/mcp.

export const maxDuration = 120;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};

const mcp = createMcpHandler((server) => registerTools(server, agentContext), {
  serverInfo: { name: "scheduler", version: "1.0.0" },
  instructions: SERVER_INSTRUCTIONS,
});

const authed = withMcpAuth(mcp, verifyBearer, {
  required: true,
  resourceMetadataPath: "/.well-known/oauth-protected-resource/mcp",
});

async function handler(request: Request): Promise<Response> {
  const response = await authed(request);
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(cors)) headers.set(k, v);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export { handler as GET, handler as POST, handler as DELETE };

export function OPTIONS(): Response {
  return new Response(null, { status: 204, headers: cors });
}
