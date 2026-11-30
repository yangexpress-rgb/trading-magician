import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { THEME_OPTIONS, themeAttribute } from '@/lib/theme';
import { currentAppearance, currentTheme } from '@/lib/server/theme';
import { textStyleCss } from '@/lib/text-style';
import './globals.css';

export const metadata: Metadata = {
  title: { default: 'Trading Magician', template: '%s · Trading Magician' },
  description: 'Plan, test and run multi-asset trading strategies. Paper trading only.',
  applicationName: 'Trading Magician',
  // Safari "Add to Dock" / "Add to Home Screen" name and window (N250).
  appleWebApp: { capable: true, title: 'Trading Magician', statusBarStyle: 'default' },
};

/** The browser's title bar follows the chosen theme (N454), or the computer. */
export async function generateViewport(): Promise<Viewport> {
  const theme = themeAttribute(await currentTheme());
  const chosen = THEME_OPTIONS.find((o) => o.id === theme);
  return {
    themeColor: chosen?.barColor ?? [
      { media: '(prefers-color-scheme: light)', color: '#ffffff' },
      { media: '(prefers-color-scheme: dark)', color: '#121722' },
    ],
  };
}

// Every page is rendered per request so the CSP nonce set in proxy.ts reaches
// Next.js's inline scripts.
export const dynamic = 'force-dynamic';

export default async function RootLayout({ children }: { children: ReactNode }) {
  // The person's colour theme (N454; none follows the computer) and fonts and sizes (N455).
  const { theme, textStyle } = await currentAppearance();
  return (
    <html lang="en" data-theme={themeAttribute(theme)} style={textStyleCss(textStyle)}>
      <body>{children}</body>
    </html>
  );
}
