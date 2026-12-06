import { getSessionCookie } from 'better-auth/cookies';
import { isProductionProfile, isResearchPath } from '@tm/domain';
import { NextResponse, type NextRequest } from 'next/server';
import { buildCsp } from './lib/csp';

const PUBLIC_PATHS = [
  '/sign-in',
  '/sign-up',
  '/check-email',
  '/forgot-password',
  '/reset-password',
  '/terms',
  '/privacy',
];

/**
 * The production profile (N636, ADR 0170 A3): research pages, back tests and
 * the companion API are absent there, so they answer 404 like any missing
 * page, before sign-in is even checked. Server actions on those pages post
 * to the same paths and are refused with them.
 */
export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (isProductionProfile() && isResearchPath(pathname)) {
    return pathname.startsWith('/api/')
      ? NextResponse.json(
          { error: { code: 'not_found', message: 'Not available on the production server' } },
          { status: 404 },
        )
      : new NextResponse('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });
  }
  // The API paths below reach the proxy only for the production check above.
  if (pathname.startsWith('/api/')) return NextResponse.next();
  const isPublic = PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));

  // Fast redirect for visitors without a session cookie. This is a convenience
  // only; every protected page and action re-checks the session on the server.
  if (!isPublic && !getSessionCookie(request)) {
    const signIn = new URL('/sign-in', request.url);
    // Sign-in comes back to the page asked for (mobile cockpit §2.5), such as
    // a notification's link, or an AI agent's consent screen (N263).
    if (pathname !== '/') {
      signIn.searchParams.set('next', `${pathname}${request.nextUrl.search}`);
    }
    return NextResponse.redirect(signIn);
  }

  const nonce = btoa(crypto.randomUUID());
  const csp = buildCsp(nonce, { dev: process.env.NODE_ENV === 'development' });
  const requestHeaders = new Headers(request.headers);
  // Next.js reads the nonce from the request's CSP header and applies it to its scripts.
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

export const config = {
  matcher: [
    {
      // The manifest and app icons must load without a session: browsers fetch
      // them without cookies when installing the app (N250).
      // OAuth discovery documents for AI agents are public too (ADR 0092).
      source:
        '/((?!api/|\\.well-known/|_next/static|_next/image|favicon.ico|manifest.webmanifest|icon.svg|apple-icon.png|icons/).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
    // Research APIs, only so the production profile can refuse them (N636).
    '/api/companion/:path*',
    '/api/v1/research/:path*',
    '/api/v1/backtests/:path*',
    '/api/v1/screen-snapshots/:path*',
    '/api/v1/strategies/:id/backtests/:path*',
  ],
};
