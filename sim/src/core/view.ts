// Presentation helpers shared by the API and CLI.

/** Deep copy without simulator-internal `_sim*` fields. */
export function publicView<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (k, v) => (k.startsWith('_sim') ? undefined : v)));
}

export function money(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

export function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
