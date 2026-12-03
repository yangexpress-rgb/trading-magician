import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { isDarkTheme, themeAttribute, themeColors } from '@/lib/theme';
import { currentAppearance } from '@/lib/server/theme';
import { PHONE_MEDIA, PHONE_STYLE_ID, phoneAppearanceCss } from '@/lib/phone-appearance';
import { textStyleCss } from '@/lib/text-style';
import './globals.css';

export async function generateMetadata(): Promise<Metadata> {
  const { theme: computer, phone } = await currentAppearance();
  // The status bar shows only on iPhones and iPads, so the phone's own theme wins (N546).
  const theme = themeAttribute(phone.theme ?? computer);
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
      statusBarStyle: isDarkTheme(theme) ? 'black' : 'default',
    },
  };
}

/** The browser's title bar follows the chosen theme (N454; the phone's own on phones, N546), or the computer. */
export async function generateViewport(): Promise<Viewport> {
  const { theme, phone } = await currentAppearance();
  return {
    // Lets the page reach the screen edges, so the phone bar can pad itself
    // clear of the home indicator with env(safe-area-inset-*) (mobile cockpit
    // §2.6). Desktops have no safe areas, so nothing changes there.
    viewportFit: 'cover',
    themeColor: themeColors(theme, phone.theme, PHONE_MEDIA),
  };
}

// Every page is rendered per request so the CSP nonce set in proxy.ts reaches
// Next.js's inline scripts.
export const dynamic = 'force-dynamic';

export default async function RootLayout({ children }: { children: ReactNode }) {
  // The person's colour theme (N454; none follows the computer), fonts, sizes and
  // colours (N455, N545), and on phones their own theme and text (N546): the
  // phone theme by `data-phone-theme` (packages/ui/src/phone-themes.css), the
  // phone text by a style sheet that applies on phones only.
  const { theme, textStyle, phone } = await currentAppearance();
  return (
    <html
      lang="en"
      data-theme={themeAttribute(theme)}
      data-phone-theme={phone.theme}
      style={textStyleCss(textStyle)}
    >
      <head>
        <style
          id={PHONE_STYLE_ID}
          dangerouslySetInnerHTML={{ __html: phoneAppearanceCss(phone) }}
        />
      </head>
      <body>{children}</body>
    </html>
  );
}
