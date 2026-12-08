import { NextResponse, type NextRequest } from "next/server";
import { COOKIE, gateToken, sameText } from "@/lib/gate";

export async function middleware(req: NextRequest) {
  const password = process.env.DASHBOARD_PASSWORD;
  if (!password) return NextResponse.next();
  const have = req.cookies.get(COOKIE)?.value ?? "";
  if (have && sameText(have, await gateToken(password))) return NextResponse.next();
  const url = req.nextUrl.clone();
  url.pathname = "/login";
  url.search = `?next=${encodeURIComponent(req.nextUrl.pathname + req.nextUrl.search)}`;
  return NextResponse.redirect(url);
}

export const config = {
  // Everything but the sign-in page and Next's own files.
  matcher: ["/((?!login|_next/|icon|favicon).*)"],
};
