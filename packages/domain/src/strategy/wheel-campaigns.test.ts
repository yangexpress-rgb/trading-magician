import { describe, expect, it } from 'vitest';
import { wheelCampaigns, type CampaignAsset, type CampaignSale } from './wheel-campaigns';
import { wheelAttribution } from './wheel-sales';

let n = 0;
const sale = (over: Partial<CampaignSale>): CampaignSale => ({
  id: `s${++n}`,
  side: 'short',
  right: 'put',
  contracts: '1',
  premium: '100.00',
  closeCost: '0.00',
  sharePl: null,
  openedAt: '2026-12-01T15:00:00Z',
  closedAt: null,
  status: 'open',
  unit: 1,
  ...over,
});

const sumOf = (xs: { total: string }[]) => xs.reduce((s, x) => s + Number(x.total), 0).toFixed(2);

describe('Wheel campaigns (cycle-records brief v0.2 §4.4)', () => {
  it('F1: one put bought back with no shares held is one campaign, +$97.92', () => {
    const f1 = sale({
      premium: '1532.96',
      closeCost: '1435.04',
      closedAt: '2026-12-01T18:40:05Z',
      status: 'bought_back',
    });
    const { campaigns, unsegmented } = wheelCampaigns([f1], [], 1);
    expect(unsegmented).toBeNull();
    expect(campaigns).toEqual([
      expect.objectContaining({
        seq: 1,
        unit: 1,
        closedAt: '2026-12-01T18:40:05.000Z',
        endedBy: 'put_bought_back',
        saleIds: [f1.id],
        creditsKept: '1532.96',
        buyBacks: '1435.04',
        total: '97.92',
      }),
    ]);
    expect(campaigns[0]?.total).toBe(wheelAttribution([f1]).total);
  });

  it('runs from a put through assignment and covered calls to the call-away', () => {
    const sales = [
      sale({ premium: '200', closedAt: '2026-12-05T21:00:00Z', status: 'expired' }),
      sale({
        openedAt: '2026-12-08T15:00:00Z',
        premium: '210',
        closedAt: '2026-12-12T21:00:00Z',
        status: 'assigned',
      }),
      sale({
        openedAt: '2026-12-15T15:00:00Z',
        right: 'call',
        premium: '150',
        closedAt: '2026-12-19T21:00:00Z',
        status: 'expired',
      }),
      sale({
        openedAt: '2026-12-22T15:00:00Z',
        right: 'call',
        premium: '140',
        closedAt: '2026-12-26T21:00:00Z',
        status: 'called_away',
        sharePl: '300',
      }),
      sale({ openedAt: '2026-12-29T15:00:00Z', premium: '190' }),
    ];
    const { campaigns } = wheelCampaigns(sales, [], 1);
    expect(campaigns.map((c) => [c.seq, c.endedBy, c.saleIds.length, c.total])).toEqual([
      [1, 'put_expired', 1, '200.00'],
      [2, 'called_away', 3, '800.00'],
      [3, null, 1, '190.00'],
    ]);
    expect(sumOf(campaigns)).toBe(wheelAttribution(sales).total);
  });

  it("ends a campaign at an Asset Sell and counts a buy's fee", () => {
    const sales = [sale({ premium: '200', closedAt: '2026-12-05T21:00:00Z', status: 'assigned' })];
    const assets: CampaignAsset[] = [
      {
        intentId: 'a1',
        side: 'sell',
        shares: '100',
        fee: '0.05',
        at: '2026-12-09T15:00:00Z',
        pl: '-120.05',
      },
      {
        intentId: 'a2',
        side: 'buy',
        shares: '100',
        fee: '0.03',
        at: '2026-12-10T15:00:00Z',
        pl: null,
      },
    ];
    const { campaigns } = wheelCampaigns(sales, assets, 1);
    expect(campaigns.map((c) => [c.endedBy, c.closedAt !== null, c.total])).toEqual([
      ['shares_sold', true, '79.95'],
      [null, false, '-0.03'],
    ]);
  });

  it('splits several units by their stored unit and keeps the rest as a labelled remainder', () => {
    const sales = [
      sale({ unit: 1, premium: '100', closedAt: '2026-12-05T21:00:00Z', status: 'expired' }),
      sale({ unit: 2, premium: '110', closedAt: '2026-12-05T21:00:00Z', status: 'expired' }),
      sale({ unit: null, premium: '50', closedAt: '2026-12-05T21:00:00Z', status: 'expired' }),
    ];
    const { campaigns, unsegmented } = wheelCampaigns(sales, [], 2);
    expect(campaigns.map((c) => [c.unit, c.total])).toEqual([
      [1, '100.00'],
      [2, '110.00'],
    ]);
    expect(unsegmented).toMatchObject({ total: '50.00', saleIds: [sales[2]?.id] });
  });
});
