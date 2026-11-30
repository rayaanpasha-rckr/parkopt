// Sequential, deterministic record IDs. Counters live in world.meta so runtime commands keep numbering.

export class Ids {
  counters: Record<string, number>;

  constructor(counters: Record<string, number>) {
    this.counters = counters;
  }

  next(prefix: string, width = 6): string {
    const n = (this.counters[prefix] ?? 0) + 1;
    this.counters[prefix] = n;
    return `${prefix}-${String(n).padStart(width, '0')}`;
  }
}
