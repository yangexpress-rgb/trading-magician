/**
 * Where to go after signing in: back to the page that sent the person here
 * (mobile cockpit brief v0.2 §2.5), such as a notification's link or an AI
 * agent's consent screen (N263); otherwise Home on a phone and Strategy Lab
 * elsewhere. Only paths inside this app, never another site.
 */
export function nextPath(next: string | null, phone: boolean): string {
  if (next && /^\/(?![/\\])/.test(next) && !/^\/(sign-in|sign-up|api)(?:[/?#]|$)/.test(next)) {
    return next;
  }
  return phone ? '/home' : '/strategy-lab';
}
