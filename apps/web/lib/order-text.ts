import { shownPct } from '@tm/domain';
import type {
  CloseAttemptDto,
  IncidentKindDto,
  NotificationKindDto,
  OrderDetailDto,
  OrderRowDto,
  OrderViewDto,
} from '@tm/contracts';
import type { OrderState, RiskCheckCode } from '@tm/domain';
import type { Tone } from '@tm/ui';

/** Words for orders, positions and runtimes (Design v1.0 §8.3–8.4, §15.2). */

export const ORDER_STATE: Record<OrderState, { label: string; tone: Tone }> = {
  planned: { label: 'Planned', tone: 'neutral' },
  scheduled: { label: 'Scheduled', tone: 'neutral' },
  pending_risk: { label: 'Risk check', tone: 'neutral' },
  ready: { label: 'Ready', tone: 'info' },
  submitted: { label: 'Submitted', tone: 'info' },
  acknowledged: { label: 'Working', tone: 'info' },
  partially_filled: { label: 'Partly filled', tone: 'warn' },
  filled: { label: 'Filled', tone: 'ok' },
  canceled: { label: 'Canceled', tone: 'neutral' },
  rejected: { label: 'Rejected', tone: 'danger' },
  expired: { label: 'Expired', tone: 'neutral' },
  failed: { label: 'Failed', tone: 'danger' },
};

/** States in which an order has ended without filling: each shows why and when (N827). */
export const ENDED_UNFILLED: readonly OrderState[] = ['failed', 'rejected', 'canceled', 'expired'];

/** Placeholder for an ended order with no stored reason: never a bare status (N827). */
export const NO_REASON = 'no reason was recorded';

/**
 * N827: an ended order's outcome line, "<time>: <reason>", for the Orders row
 * and card. Null while the order is still working or after it filled.
 */
export function orderOutcomeText(
  o: Pick<OrderRowDto, 'state' | 'reason' | 'terminalAt' | 'createdAt'>,
  when: (iso: string) => string,
): string | null {
  if (!ENDED_UNFILLED.includes(o.state)) return null;
  return `${when(o.terminalAt ?? o.createdAt)}: ${o.reason?.trim() || NO_REASON}`;
}

/**
 * N827: how the latest close you asked for went, in one sentence with its
 * time and reason, for Positions and the Retained after Stop card.
 */
export function closeAttemptText(a: CloseAttemptDto, when: (iso: string) => string): string {
  const why = a.reason?.trim() || NO_REASON;
  const ended = when(a.endedAt ?? a.requestedAt);
  switch (a.state) {
    case 'filled':
      return `Closed: your close order filled ${ended}.`;
    case 'failed':
    case 'rejected':
      return `Your close failed ${ended}: ${why}. It is still open.`;
    case 'canceled':
      return `Your close was canceled ${ended}: ${why}. It is still open.`;
    case 'expired':
      return `Your close expired unfilled ${ended}: ${why}. It is still open.`;
    case 'partially_filled':
      return `Your close is partly filled (asked ${when(a.requestedAt)}).`;
    default:
      return a.heldForOpen
        ? `Your close (asked ${when(a.requestedAt)}) waits for the market to open: options can only be closed in market hours.`
        : `Your close is working (asked ${when(a.requestedAt)}).`;
  }
}

export const VIEW_LABELS: Record<OrderViewDto, string> = {
  all: 'All',
  working: 'Working',
  filled: 'Filled',
  closed: 'Canceled or rejected',
  scheduled: 'Scheduled',
};

export const PHASE_LABELS: Record<OrderRowDto['phase'], string> = {
  entry: 'Entry',
  exit: 'Exit',
  flatten: 'Close',
};

/** Who placed the order; manual actions must read differently from the strategy's (§14.3). */
export const SOURCE_LABELS: Record<OrderRowDto['source'], string> = {
  strategy: 'Strategy',
  user: 'You',
  system: 'Safety close',
};

export const EVENT_SOURCE_LABELS: Record<string, string> = {
  app: 'App',
  broker: 'Broker',
  user: 'You',
  reconciliation: 'Reconciliation',
};

/** A run's status as shown (N462): a run waiting on Confirm Start is not Running. */
export type RuntimeShownStatus = 'running' | 'awaiting_confirmation' | 'paused' | 'stopped';

export const RUNTIME_STATUS: Record<RuntimeShownStatus, { label: string; tone: Tone }> = {
  running: { label: 'Running', tone: 'ok' },
  awaiting_confirmation: { label: 'Awaiting confirmation to start', tone: 'info' },
  paused: { label: 'Paused', tone: 'warn' },
  stopped: { label: 'Stopped', tone: 'neutral' },
};

export const RISK_CHECK_LABELS: Record<RiskCheckCode, string> = {
  risk_active_orders: 'Active orders',
  risk_order_size: 'Order size',
  risk_exposure: 'Strategy exposure',
  risk_account_exposure: 'Account exposure',
  risk_pilot_order: 'Pilot cap per order',
  risk_pilot_exposure: 'Pilot cap on exposure',
  // The run's own book, not the broker's figure (N471).
  buying_power: "Run's buying power",
  risk_daily_loss: 'Daily loss',
  risk_drawdown: 'Drawdown',
  risk_open_positions: 'Positions held',
  risk_collar: 'Price collar',
  stale_data: 'Price age',
  market_closed: 'Market hours',
  no_price: 'No price',
  option_contract: 'Options contract',
  option_quote_missing: 'Options quote',
  option_quote_stale: 'Options quote age',
  option_spread_wide: 'Options spread',
  option_deferred: 'Options request budget',
  option_no_pick: 'Options contract pick',
  option_net_floor: 'Options net price',
  option_sit_out: 'Options too wide today',
  option_min_credit: 'Options minimum credit',
  account_hold: 'Entries held',
};

type TimelineItem = OrderDetailDto['timeline'][number];

/** One line for a timeline entry: what happened, in words. */
export function describeEvent(e: TimelineItem): string {
  const d = e.detail;
  const reason = typeof d.reason === 'string' ? d.reason : undefined;
  switch (e.kind) {
    case 'risk_check': {
      const code = (d.risk as { code?: string } | undefined)?.code;
      return e.toState === 'rejected'
        ? `Risk check failed${code ? `: ${riskLabel(code)}` : ''}`
        : 'Risk check passed';
    }
    case 'submitted':
      return 'Sent to the paper broker';
    case 'submit_failed':
      // N685: the broker answered the send with a refusal; no broker order exists.
      if (d.by === 'broker') return `Refused by the broker when sent${reason ? `: ${reason}` : ''}`;
      return `Could not be sent${reason ? `: ${reason}` : ''}`;
    case 'send_waiting': {
      // N685: refused as a potential wash trade; sent again until `until`.
      const until = typeof d.until === 'string' ? d.until : undefined;
      return `Refused by the broker as a potential wash trade while an opposite order in this symbol was working on the account; sending again${until ? ' each pass for up to 15 minutes' : ''}`;
    }
    case 'held_for_open':
      // N827: an options close you asked for while the market was shut.
      return 'Held for the next open: options can only be closed in market hours, so it is sent then';
    case 'open_batch_held':
      // N686 (ADR 0189): decided while the market was closed, on an Alpaca paper account.
      return d.joined
        ? "Recorded on the pre-open price to join the account's open batch: another run's opposite order in this symbol is held for it"
        : "Held for the account's open batch at 9:27 AM ET, not sent yet";
    case 'open_batch_netted':
      return openBatchNettedWords(d);
    case 'open_batch_fill':
      return openBatchFillWords(d);
    // N733 (ADR 0203): the resend of what the open left.
    case 'open_batch_at_open':
      return "Sent on its own at 9:27 AM ET as a market-on-open order: no other run's order in this symbol to net against";
    case 'open_batch_resend':
      return `The open left ${String(Number(d.ordered ?? 0) - Number(d.brokerFilled ?? 0))} of ${String(d.ordered ?? '?')} unfilled; ${String(d.quantity ?? '?')} sent again as a market day order`;
    case 'open_batch_resend_of':
      return `Resend of an order the open filled ${String(d.filled ?? '?')} of ${String(d.ordered ?? '?')} (it ended ${String(d.ended ?? '?')} at the broker)`;
    case 'open_batch_no_resend':
      return `Not sent again${reason ? `: ${reason}` : ''}`;
    case 'open_batch_resend_done':
      return d.outcome === 'filled'
        ? 'The resend filled'
        : `The resend ended ${String(d.outcome ?? '')} with ${String(d.filled ?? '0')} of ${String(d.quantity ?? '?')} filled; nothing more is sent`;
    case 'open_batch_late_fill':
      return `The broker reported more filled after the resend went (${String(d.before ?? '?')} → ${String(d.filled ?? '?')}); the resend was canceled where still working`;
    case 'cancel_requested':
      return `Cancel requested${reason ? ` (${reason})` : ''}`;
    case 'canceled_before_submit':
      return `Canceled before it was sent${reason ? ` (${reason})` : ''}`;
    case 'option_reprice':
      // N574: a sold set's walk step names the set's net and the step.
      if (typeof d.netLimit === 'string') {
        const credit = -Number(d.netLimit);
        const net =
          credit >= 0 ? `a $${credit.toFixed(2)} credit` : `a $${(-credit).toFixed(2)} debit`;
        return typeof d.step === 'number' && typeof d.steps === 'number'
          ? `Set re-priced to ${net} (step ${d.step} of ${d.steps})`
          : `Set re-priced to ${net}`;
      }
      // N648: a single sold option's walk step names its price and the step.
      if (
        typeof d.limitPrice === 'string' &&
        typeof d.step === 'number' &&
        typeof d.steps === 'number'
      )
        return `Re-priced to ${formatPrice(d.limitPrice)} (step ${d.step} of ${d.steps})`;
      // Options orders are re-priced once, a third of the way to the touch (ADR 0123).
      return typeof d.limitPrice === 'string'
        ? `Re-priced to ${formatPrice(d.limitPrice)}`
        : 'Re-priced';
    case 'broker_update': {
      const u = d.update as
        | { kind?: string; reason?: string; fill?: { quantity?: string; price?: string } }
        | undefined;
      switch (u?.kind) {
        case 'accepted':
          return 'Accepted by the broker';
        case 'fill':
          if ((u as { rawStatus?: string }).rawStatus === 'filled_internally')
            return u.fill?.quantity && u.fill.price
              ? `Filled internally ${u.fill.quantity} at ${formatPrice(u.fill.price)}`
              : 'Filled internally';
          if ((u.fill as { kind?: string } | undefined)?.kind === 'expiry')
            return `Expired worthless: ${u.fill?.quantity ?? ''} settled at 0`.trim();
          return u.fill?.quantity && u.fill.price
            ? `Filled ${u.fill.quantity} at ${formatPrice(u.fill.price)}`
            : 'Filled';
        case 'canceled':
          if ((u as { rawStatus?: string }).rawStatus === 'not_filled_at_open')
            return `Not filled at the open${u.reason ? `: ${u.reason}` : ''}`;
          return 'Canceled at the broker';
        case 'rejected':
          return `Rejected by the broker${u.reason ? `: ${u.reason}` : ''}`;
        case 'expired':
          return 'Expired at the end of its time in force';
        default:
          return 'Broker update';
      }
    }
    default:
      return e.toState ? `Now ${ORDER_STATE[e.toState].label.toLowerCase()}` : 'Update';
  }
}

/** A list of strategies in words: "S00112-SD's and S00038-SD's orders". */
function againstWords(names: readonly string[]): string {
  const own = names.map((n) => `${/^S\d{5,}-\S+/.exec(n)?.[0] ?? n}'s`);
  const list =
    own.length <= 1
      ? (own[0] ?? "another run's")
      : `${own.slice(0, -1).join(', ')} and ${own[own.length - 1]}`;
  return `${list} ${names.length === 1 ? 'order' : 'orders'}`;
}

const SIDE_VERB: Record<string, string> = { buy: 'buy', sell: 'sell' };

/** N686: the line for an order put into the account's open batch. */
export function openBatchNettedWords(d: Record<string, unknown>): string {
  const symbol = typeof d.symbol === 'string' ? d.symbol : 'this symbol';
  const against = Array.isArray(d.against) ? (d.against as string[]) : [];
  const net = d.net as { direction?: string; quantity?: string } | null | undefined;
  const sent = net?.direction
    ? `the net, ${SIDE_VERB[net.direction] ?? net.direction} ${net.quantity ?? ''} ${symbol}, went to Alpaca as one ${d.atOpen ? 'market-on-open' : 'market'} order`
    : 'they cancel out, so no broker order was sent';
  return `Netted in the account's open batch against ${againstWords(against)}: ${sent}`;
}

/** N686: how an order in the account's open batch was booked. */
export function openBatchFillWords(d: Record<string, unknown>): string {
  const against = Array.isArray(d.against) ? (d.against as string[]) : [];
  const price = typeof d.price === 'string' ? formatPrice(d.price) : undefined;
  const source =
    d.priceSource === 'net_fill'
      ? "the account's net order's fill price"
      : d.priceSource === 'official_open'
        ? 'the official opening auction price'
        : d.priceSource === 'first_trade'
          ? 'the first trade of the session'
          : 'the first price of the session';
  const booked = typeof d.booked === 'string' ? d.booked : undefined;
  const quantity = typeof d.quantity === 'string' ? d.quantity : undefined;
  const part = booked && quantity && booked !== quantity ? ` (${booked} of ${quantity})` : '';
  return `Filled internally against ${againstWords(against)} at the open${part}${price ? `, at ${price}, ${source}` : ''}`;
}

function riskLabel(code: string): string {
  return RISK_CHECK_LABELS[code as RiskCheckCode] ?? code;
}

const MONEY_CHECKS = new Set<string>([
  'risk_order_size',
  'risk_exposure',
  'risk_account_exposure',
  'risk_pilot_order',
  'risk_pilot_exposure',
  'buying_power',
]);

/** A risk check's figure with its unit (N284): dollars, percent or seconds. */
export function riskFigure(code: string, value: string): string {
  if (MONEY_CHECKS.has(code)) return formatPrice(value);
  if (code === 'risk_collar') return `${shownPct(value)}%`;
  if (code === 'stale_data' || code === 'option_quote_stale') return `${value} s`;
  if (code === 'option_spread_wide') return `${shownPct(value)}%`;
  return value;
}

export { riskLabel };

/** Quantity with sign words, e.g. "Long 10" or "Short 5". */
export function describeHolding(quantity: string): string {
  const n = Number(quantity);
  return n < 0 ? `Short ${String(-n)}` : `Long ${quantity}`;
}

/** A price in dollars, "$123.45" (N284: units on the value). */
export function formatPrice(value: string | null): string {
  if (value === null) return '—';
  const n = Number(value);
  const body = Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return n < 0 ? `−$${body}` : `$${body}`;
}

export const INCIDENT_LABELS: Record<IncidentKindDto, string> = {
  reconciliation_mismatch: 'Reconciliation mismatch',
  repeated_rejects: 'Repeated rejections',
  stale_data: 'Stale prices',
  feed_loss: 'Live prices lost',
  broker_disconnected: 'Broker not responding',
  safety_close: 'Safety close',
  account_daily_loss: 'Account daily loss',
  account_drawdown: 'Account maximum drawdown',
  account_feed: 'Account data feed',
  account_shortfall: 'Account short of buying power',
  account_buying_power: 'Buying power refusal',
  account_oversubscribed: 'Books over the account',
  account_drift: 'Account differs from the broker',
  rule_alert: 'Rule alert',
  strategy_loss_stop: 'Strategy loss limit reached',
  feed_failover: 'Prices on a backup feed',
  close_blocked: 'Close stopped for the session',
  entry_not_taken: 'Entry decided, not taken',
  open_batch_miss: 'Order at the open not filled in full',
};

/** An incident's name as shown: a rule's own name, with its band (N605). */
export function incidentTitle(i: {
  kind: IncidentKindDto;
  details?: unknown;
  band?: 'notification' | 'hard' | null | undefined;
}): string {
  if (i.kind !== 'rule_alert') return INCIDENT_LABELS[i.kind];
  const name = (i.details as { ruleName?: unknown } | undefined)?.ruleName;
  const rule = typeof name === 'string' ? name : INCIDENT_LABELS.rule_alert;
  return i.band === 'hard' ? `Hard error: ${rule}` : rule;
}

export const NOTIFICATION_LABELS: Record<NotificationKindDto, { label: string; tone: Tone }> = {
  strategy_started: { label: 'Started', tone: 'ok' },
  strategy_stopped: { label: 'Stopped', tone: 'neutral' },
  triggered: { label: 'Triggered', tone: 'info' },
  order_rejected: { label: 'Rejected', tone: 'danger' },
  order_canceled: { label: 'Canceled', tone: 'warn' },
  partial_fill: { label: 'Partly filled', tone: 'warn' },
  filled: { label: 'Filled', tone: 'ok' },
  disconnect: { label: 'Disconnected', tone: 'danger' },
  stale_data: { label: 'Stale prices', tone: 'warn' },
  risk_pause: { label: 'Paused', tone: 'warn' },
  reconciliation_mismatch: { label: 'Mismatch', tone: 'danger' },
  billing: { label: 'Billing', tone: 'info' },
  share_received: { label: 'Shared with you', tone: 'info' },
  share_accepted: { label: 'Share accepted', tone: 'ok' },
  share_declined: { label: 'Share declined', tone: 'neutral' },
  storage_alert: { label: 'Storage nearly full', tone: 'warn' },
  option_assigned: { label: 'Put assigned', tone: 'info' },
  option_called_away: { label: 'Called away', tone: 'info' },
  process_moved: { label: 'Process moved', tone: 'info' },
  option_sit_outs: { label: 'Days sat out', tone: 'warn' },
  corporate_action: { label: 'Corporate action', tone: 'info' },
  lab_alert: { label: 'Pattern Lab', tone: 'warn' },
  account_alert: { label: 'Account', tone: 'warn' },
};

/**
 * A run's shown status (N462): a running run that still waits on Confirm Start
 * has only replayed history and placed no orders, so it shows Awaiting
 * confirmation to start, never Running. A pause still shows as Paused.
 */
export function runtimeShownStatus(r: {
  status: 'running' | 'paused' | 'stopped';
  awaitingConfirmation?: boolean | undefined;
}): RuntimeShownStatus {
  return r.status === 'running' && r.awaitingConfirmation ? 'awaiting_confirmation' : r.status;
}
