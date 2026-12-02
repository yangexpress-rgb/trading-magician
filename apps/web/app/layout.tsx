import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { THEME_OPTIONS, themeAttribute } from '@/lib/theme';
import { currentAppearance, currentTheme } from '@/lib/server/theme';
import { textStyleCss } from '@/lib/text-style';
import './globals.css';

const DARK_THEMES: readonly string[] = ['dim', 'dark'];

export async function generateMetadata(): Promise<Metadata> {
  const theme = themeAttribute(await currentTheme());
  return {
    title: { default: 'Trading Magician', template: '%s · Trading Magician' },
    description: 'Plan, test and run multi-asset trading strategies. Paper trading only.',
    applicationName: 'Trading Magician',
    // Safari "Add to Dock" / "Add to Home Screen" name and window (N250). The
    // iPhone status bar is black with white text in the Dim and Dark themes and
    // white with black text otherwise, so it stays readable (mobile cockpit §2.6).
    appleWebApp: {
      capable: true,
      title: 'Trading Magician',
      statusBarStyle: theme && DARK_THEMES.includes(theme) ? 'black' : 'default',
    },
  };
}

/** The browser's title bar follows the chosen theme (N454), or the computer. */
export async function generateViewport(): Promise<Viewport> {
  const theme = themeAttribute(await currentTheme());
  const chosen = THEME_OPTIONS.find((o) => o.id === theme);
  return {
    // Lets the page reach the screen edges, so the phone bar can pad itself
    // clear of the home indicator with env(safe-area-inset-*) (mobile cockpit
    // §2.6). Desktops have no safe areas, so nothing changes there.
    viewportFit: 'cover',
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
