import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

const PUBLIC_PATHS = ["/login", "/signup", "/auth"];

// Refreshes the Supabase session cookie and sends signed-out visitors to
// /login. This is an early redirect only: every page and action checks the
// session again through requireUser().
export async function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  // The MCP server and its OAuth metadata authenticate with bearer tokens,
  // not the session cookie. /MCP in any letter case reaches /mcp.
  if (pathname.toLowerCase() === "/mcp") {
    if (pathname === "/mcp") return NextResponse.next({ request });
    const target = request.nextUrl.clone();
    target.pathname = "/mcp";
    return NextResponse.rewrite(target);
  }
  if (pathname.startsWith("/.well-known/")) return NextResponse.next({ request });

  let response = NextResponse.next({ request });

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return response;

  const supabase = createServerClient(url, key, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        for (const { name, value } of cookiesToSet) request.cookies.set(name, value);
        response = NextResponse.next({ request });
        for (const { name, value, options } of cookiesToSet) response.cookies.set(name, value, options);
      },
    },
  });

  const { data } = await supabase.auth.getUser();
  const path = request.nextUrl.pathname;
  const isPublic = PUBLIC_PATHS.some((p) => path === p || path.startsWith(p + "/"));

  if (!data.user && !isPublic) {
    const login = request.nextUrl.clone();
    login.pathname = "/login";
    login.search = "";
    // An agent's access request survives the login, so the user lands back on it.
    if (path === "/oauth/consent") login.searchParams.set("next", path + request.nextUrl.search);
    return NextResponse.redirect(login);
  }
  if (data.user && (path === "/login" || path === "/signup")) {
    const home = request.nextUrl.clone();
    home.pathname = "/calendar";
    home.search = "";
    return NextResponse.redirect(home);
  }
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|api/health|sample/|.*\\.(?:svg|png|jpg|jpeg|gif|webp|csv)$).*)"],
};
