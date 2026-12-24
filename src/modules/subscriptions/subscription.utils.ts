/**
 * Subscription date logic. All calculations are done in UTC calendar terms so results do not
 * depend on the server's local timezone. The backend always derives the expiry date; clients
 * never supply it.
 */

/** Parses a YYYY-MM-DD date as UTC midnight. */
export function parseIsoDateUtc(value: string): Date {
  const [y, m, d] = value.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!));
}

export function startOfTodayUtc(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/**
 * Adds calendar months in UTC. When the target month is shorter than the start day
 * (e.g. 31 Jan + 1 month) the date is clamped to the last day of the target month.
 */
export function addMonthsUtc(start: Date, months: number): Date {
  const targetMonthIndex = start.getUTCMonth() + months;
  const year = start.getUTCFullYear() + Math.floor(targetMonthIndex / 12);
  const month = ((targetMonthIndex % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const day = Math.min(start.getUTCDate(), lastDay);
  return new Date(
    Date.UTC(
      year,
      month,
      day,
      start.getUTCHours(),
      start.getUTCMinutes(),
      start.getUTCSeconds(),
      start.getUTCMilliseconds()
    )
  );
}

/** A workspace is expired only when an expiry exists and has been reached. NULL = no limit. */
export function isSubscriptionExpired(
  expiresAt: Date | string | null | undefined,
  now: Date = new Date()
): boolean {
  if (!expiresAt) return false;
  return new Date(expiresAt).getTime() <= now.getTime();
}

export interface SubscriptionFields {
  subscriptionStartDate: Date;
  subscriptionDurationMonths: number;
  subscriptionExpiresAt: Date;
  subscriptionStatus: 'Active' | 'Expired';
}

export function buildSubscriptionFields(
  start: Date,
  durationMonths: number,
  now: Date = new Date()
): SubscriptionFields {
  const expiresAt = addMonthsUtc(start, durationMonths);
  return {
    subscriptionStartDate: start,
    subscriptionDurationMonths: durationMonths,
    subscriptionExpiresAt: expiresAt,
    subscriptionStatus: isSubscriptionExpired(expiresAt, now) ? 'Expired' : 'Active',
  };
}
