import { auth } from "@/auth";
import { isPublicPath } from "@/lib/route-access";
import { safeCallbackUrl } from "@/lib/safe-callback-url";
import { NextResponse } from "next/server";
import {
  LAN_CSRF_COOKIE,
  LAN_CSRF_MAX_AGE_SECONDS,
  LAN_CSRF_REQUEST_HEADER,
  isLanSigninEnabled,
  isWellFormedLanCsrfToken,
  newLanCsrfToken,
  readCookie,
} from "@/lib/lan-signin";
import { isSameSiteCookieWrite } from "@/lib/same-site-write-guard";
import { parseTicketPath, previewHost, ticketPrefixFromReferer } from "@/lib/v0-preview-proxy";


// Next.js 16: proxy.ts runs in Node.js (not Edge), so we can use the full
// auth export (with PrismaAdapter). No need for the stripped-down authConfig.
export const proxy = auth((req) => {
  const isLoggedIn = !!req.auth
  const { pathname, search } = req.nextUrl

  // The v0 preview host serves nothing but /p/<ticket>/…: no Compass pages, no
  // Compass APIs. The ticket is the credential (see lib/v0-preview-proxy.ts).
  const previewOnlyHost = previewHost()
  if (previewOnlyHost && req.headers.get("host")?.toLowerCase() === previewOnlyHost) {
    const parsed = parseTicketPath(pathname)
    if (parsed) {
      const target = req.nextUrl.clone()
      target.pathname = `/api/v0-preview/${parsed.ticket}${parsed.rest === "/" ? "" : parsed.rest}`
      return NextResponse.rewrite(target)
    }
    // A root-relative request from inside a framed preview (/_next/static/…) lost its
    // prefix; the Referer still names the framed document, so send it back through it.
    const prefix = ticketPrefixFromReferer(req.headers.get("referer"), previewOnlyHost)
    if (prefix && !pathname.startsWith("//")) {
      const redirect = NextResponse.redirect(new URL(`${prefix}${pathname}${search}`, req.nextUrl), 307)
      redirect.headers.set("cache-control", "private, no-store")
      return redirect
    }
    return new NextResponse("Not found", { status: 404, headers: { "cache-control": "private, no-store" } })
  }

  // A browser marks every request with where it came from (Sec-Fetch-Site) and page script cannot change it. Compass is only ever written
  // to from its own origin ("same-origin"). A write from a sibling host on the same registrable domain ("same-site", e.g. a host that
  // serves untrusted agent-written or third-party app content) would otherwise carry the user's SameSite=Lax session cookie. Non-browser
  // clients (MCP, API keys, curl, cron) send no such header and are unaffected; cross-site writes never receive Lax cookies; reads are
  // untouched. This sits after the preview-host branch above: that host's own requests are same-origin to it and never reach Compass APIs.
  // Only a request that carries cookies can ride the session, so cookieless same-site writes (a widget on a sibling host calling the bearer-token
  // /api/embed, /api/oauth, /api/mcp or /api/v1 routes with the default fetch credentials) are not a CSRF vector and must keep working.
  if (isSameSiteCookieWrite(req.method, req.headers)) {
    return new NextResponse("Forbidden", { status: 403, headers: { "cache-control": "private, no-store" } })
  }

  // Self-hosted LAN sign-in: issue the double-submit CSRF cookie for the /login form (lib/lan-signin.ts). The token is also forwarded to
  // the render in a request header because the page cannot see a cookie set by this same response. Any client-sent copy is overwritten.
  if (pathname === "/login" && isLanSigninEnabled()) {
    const existing = readCookie(req.headers.get("cookie"), LAN_CSRF_COOKIE)
    const token = isWellFormedLanCsrfToken(existing) ? existing : newLanCsrfToken()
    const headers = new Headers(req.headers)
    headers.set(LAN_CSRF_REQUEST_HEADER, token)
    const response = NextResponse.next({ request: { headers } })
    const proto = (req.headers.get("x-forwarded-proto") ?? req.nextUrl.protocol).split(",")[0].trim().replace(/:$/, "")
    response.cookies.set(LAN_CSRF_COOKIE, token, {
      httpOnly: true,
      secure: proto === "https",
      sameSite: "lax",
      path: "/",
      maxAge: LAN_CSRF_MAX_AGE_SECONDS,
    })
    response.headers.set("Cache-Control", "private, no-store")
    return response
  }

  if (!isLoggedIn && !isPublicPath(pathname)) {
    const loginUrl = new URL("/login", req.nextUrl)
    // Preserve where the visitor was actually going. /oauth/authorize carries
    // client_id, redirect_uri, state, code_challenge, resource and scope in its
    // query string; redirecting to a bare /login discards all of it and breaks
    // the OAuth flow for anyone not already signed in — which is the common
    // case, since MCP clients open a fresh browser. safeCallbackUrl re-validates
    // on the /login side, so this is one of two independent checks.
    loginUrl.searchParams.set("callbackUrl", safeCallbackUrl(`${pathname}${search}`))
    return Response.redirect(loginUrl)
  }
})


export const config = {
  matcher: [
    // Workspace import accepts multipart ZIP bundles up to 512 MB on self-hosted
    // deployments (where direct-to-Blob upload is unavailable). Next.js buffers
    // matched proxy requests in RAM and silently truncates them at 10 MB by
    // default (experimental.proxyClientMaxBodySize), breaking req.formData().
    // Every route under /api/workspace-import/ only exports POST and enforces
    // resolveOrgAdmin() + auth() directly, so excluding it avoids both truncation
    // and double-buffering large bundles in memory without weakening auth.
    "/((?!_next/static|_next/image|favicon.ico|api/workspace-import/|api/storage/local-upload).*)",
    // The preview host must also see /_next/static, /favicon.ico etc.: a framed v0
    // app requests them root-relative and they are recovered from the Referer.
    { source: "/:path*", has: [{ type: "host", value: "v0-preview\\..+" }] },
  ],
}
