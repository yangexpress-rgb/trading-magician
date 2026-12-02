import type { Metadata } from 'next';

export const metadata: Metadata = { title: 'Home' };

/**
 * Home, the cockpit (mobile cockpit brief v0.2 §2.3): where phones open. Its
 * sections arrive in the next step (PR 2); the route exists now so the phone
 * shell, sign-in and the installed app can land here.
 */
export default function HomePage() {
  return (
    <div className="space-y-2">
      <h1 className="text-2xl font-semibold">Home</h1>
      <p className="text-sm text-ink-muted">
        What needs your decision, your accounts, today’s orders and your running strategies will
        show here.
      </p>
    </div>
  );
}
