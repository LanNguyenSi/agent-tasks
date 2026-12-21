import { NextResponse, type NextRequest } from "next/server";
import { buildCsp, resolveApiOrigin } from "./lib/csp";

/**
 * Random per-request base64 value for the CSP script-src nonce. Uses the
 * Web Crypto API (global in both the Edge and Node.js middleware runtimes)
 * rather than node:crypto, so this doesn't force middleware onto the
 * Node.js runtime.
 */
function generateNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const apiOrigin = resolveApiOrigin();

const ENFORCING_HEADER_NAME = "Content-Security-Policy";
const REPORT_ONLY_HEADER_NAME = "Content-Security-Policy-Report-Only";

/**
 * The one place that picks the header name. The policy is enforced unless the
 * operator sets CSP_REPORT_ONLY to exactly "true" in the environment of the
 * running server (an unset, empty or any other value enforces). Read per
 * request, not in a module constant, so the same build serves both modes and
 * flipping the variable needs a container restart, not a rebuild.
 */
function cspHeaderName(): string {
  return process.env.CSP_REPORT_ONLY === "true" ? REPORT_ONLY_HEADER_NAME : ENFORCING_HEADER_NAME;
}

export async function middleware(request: NextRequest) {
  const nonce = generateNonce();
  const headerName = cspHeaderName();
  const csp = await buildCsp({
    apiOrigin,
    nonce,
    // next dev only; a production build always sets NODE_ENV=production.
    allowDevEval: process.env.NODE_ENV !== "production",
  });

  // Next's own App Router renderer (server/app-render/app-render.js,
  // parseRequestHeaders()) reads the nonce it applies to its own
  // RSC-streaming inline scripts (`self.__next_f.push(...)`) out of the
  // *request* header, not the response header: it checks
  // `content-security-policy` and `content-security-policy-report-only`
  // on the incoming request and extracts a `'nonce-...'` token from
  // script-src (falling back to default-src). This follows Next's
  // documented CSP pattern (forward the header on both requestHeaders and
  // the response), so the request header carries the same name and value
  // as the response. On Next 15.5.21, one measurement showed the nonce was
  // picked up even without this requestHeaders.set line -- but it's kept
  // here defensively against version drift, since it's the documented
  // pattern and costs nothing to keep.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(headerName, csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  // Enforced by default. CSP_REPORT_ONLY=true turns the same policy into a
  // report-only header, the way back if an enforced directive breaks a
  // deployment (see docs/development.md, Content-Security-Policy).
  response.headers.set(headerName, csp);
  return response;
}

export const config = {
  matcher: [
    // Every response except Next's own static/image assets and the app's
    // static icon route: those aren't navigable documents and don't run
    // scripts, so a CSP on them is a no-op that would just add header
    // overhead to every asset request.
    "/((?!_next/static|_next/image|favicon.ico|icon.svg).*)",
  ],
};
