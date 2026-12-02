import { asc, eq, schema, sql, type Transaction } from '@tm/db';

export interface FilterAccount {
  id: string;
  nickname: string;
  mode: 'paper' | 'live';
  /**
   * The account and its platform are both turned on (N487), as Settings ›
   * Platforms shows it. Only these get an Account filter button; an account
   * added later gets one as soon as it is on.
   */
  on: boolean;
}

/** Every trading account, with whether it is turned on, for the Account filter buttons. */
export function filterAccounts(tx: Transaction): Promise<FilterAccount[]> {
  return tx
    .select({
      id: schema.tradingAccounts.id,
      nickname: schema.tradingAccounts.nickname,
      mode: schema.tradingAccounts.mode,
      on: sql<boolean>`(${schema.tradingAccounts.isActive} and ${schema.brokerConnections.isActive})`,
    })
    .from(schema.tradingAccounts)
    .innerJoin(
      schema.brokerConnections,
      eq(schema.brokerConnections.id, schema.tradingAccounts.brokerConnectionId),
    )
    .orderBy(asc(schema.tradingAccounts.nickname));
}
