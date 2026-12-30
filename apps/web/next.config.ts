import type { NextConfig } from 'next';

const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  // Same origin only: the installed app's tab bar frames its own pages (ADR 0089).
  { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // The app never uses next/image; turn the built-in /_next/image optimizer off
  // so it can't be used to process outside files without signing in.
  images: { unoptimized: true },
  serverExternalPackages: ['pino'],
  transpilePackages: [
    '@tm/billing',
    '@tm/config',
    '@tm/contracts',
    '@tm/db',
    '@tm/domain',
    '@tm/observability',
    '@tm/tradestation',
    '@tm/ui',
  ],
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

export default nextConfig;
