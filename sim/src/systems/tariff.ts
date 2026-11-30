import type { Tariff } from '../core/types.ts';
import { MIN } from '../core/clock.ts';

export const TARIFF: Tariff = {
  tariffVersion: 'TRF-2026.11-v1',
  currency: 'USD',
  graceMinutes: 15,
  ratePerHourCents: 400,
  dailyMaxCents: 2800,
  lostTicketFeeCents: 4000,
  lostTicketPolicy:
    'If the original entry is verified, charge the actual tariff for the verified stay. The flat lost-ticket fee applies only when entry cannot be verified, and only with manager approval.',
  discountRules: [{ type: 1, unit: 'cents', note: 'Type 1 monetary discount: value 500 means 500 cents ($5.00).' }],
  notes: [
    'First 15 minutes free; then $4.00 per hour or part hour; $28.00 maximum per 24 hours.',
    'No evening flat rate exists in this tariff version.',
  ],
};

/** Fee in cents for a stay, per TARIFF. */
export function computeFee(entryMs: number, exitMs: number, t: Tariff = TARIFF): number {
  const minutes = Math.ceil((exitMs - entryMs) / MIN);
  if (minutes <= t.graceMinutes) return 0;
  const days = Math.floor(minutes / 1440);
  const rem = minutes - days * 1440;
  return days * t.dailyMaxCents + Math.min(Math.ceil(rem / 60) * t.ratePerHourCents, t.dailyMaxCents);
}
