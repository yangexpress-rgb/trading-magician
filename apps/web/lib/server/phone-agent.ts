/**
 * Server-side guess at a phone, for redirects the server makes before any
 * page script runs (`/`; mobile cockpit brief v0.2 §2.1). Only used to pick
 * where to send someone; the layout itself follows the screen (lib/phone.ts).
 */
export function isPhoneAgent(headers: { get(name: string): string | null }): boolean {
  if (headers.get('sec-ch-ua-mobile') === '?1') return true;
  const ua = headers.get('user-agent') ?? '';
  return (
    /\b(iPhone|iPod)\b|Android.*\bMobile\b|\bMobile\b.*Safari/.test(ua) && !/\biPad\b/.test(ua)
  );
}
