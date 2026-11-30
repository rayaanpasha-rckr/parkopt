// Operator staff roster and PHQ-style paging. Delivery and acknowledgement are separate facts.

import type { Sim } from '../core/sim.ts';
import type { Page, StaffMember } from '../core/types.ts';
import { SEC, localToMs, stamp } from '../core/clock.ts';
import { emit } from '../core/eventlog.ts';

export function buildStaff(): StaffMember[] {
  const s = (
    staffId: string,
    name: string,
    role: StaffMember['role'],
    start: string,
    end: string,
    channel: StaffMember['channel'],
    responseSec: number | null,
  ): StaffMember => ({ staffId, name, role, shift: { start, end }, channel, responseSec, _simUnavailable: [] });
  return [
    s('MGR-01', 'Dana Ortiz (fictional)', 'MANAGER_PRIMARY', '14:00', '22:30', 'PHQ_CONSOLE', 45),
    s('MGR-02', 'Marcus Lee (fictional)', 'MANAGER_BACKUP', '14:00', '22:30', 'PHONE', 40),
    s('MGR-03', 'Priya Nair (fictional)', 'MANAGER_PRIMARY', '06:00', '14:30', 'PHQ_CONSOLE', 45),
    s('ACCT-01', 'Monthly accounts team queue', 'ACCOUNT_TEAM', '08:00', '17:00', 'WORK_QUEUE', 3600),
    s('FIN-01', 'Finance reconciliation queue', 'FINANCE', '08:00', '17:00', 'WORK_QUEUE', 14400),
    s('AUTH-01', 'Site authority - operator GM (fictional)', 'SITE_AUTHORITY', '08:00', '18:00', 'PHONE', 600),
  ];
}

export function onShift(sim: Sim, st: StaffMember, atMs: number): boolean {
  const d = sim.world.meta.businessDate;
  const tz = sim.world.facility.tz;
  return atMs >= localToMs(d, st.shift.start, tz) && atMs < localToMs(d, st.shift.end, tz);
}

export function page(sim: Sim, o: { staffId: string; atMs: number; caseRef: string; actionId: string; message: string }): Page {
  const st = sim.world.staff.find((x) => x.staffId === o.staffId);
  if (!st) throw new Error(`Unknown staff ${o.staffId}`);
  const tz = sim.world.facility.tz;
  const away = st._simUnavailable.some((w) => o.atMs >= w.fromMs && o.atMs < w.toMs);
  const ackAt = !onShift(sim, st, o.atMs) || away || st.responseSec === null ? null : o.atMs + st.responseSec * SEC;
  const p: Page = {
    pageId: sim.ids.next('PG'),
    actionId: o.actionId,
    staffId: st.staffId,
    caseRef: o.caseRef,
    message: o.message,
    sentAt: stamp(o.atMs, tz),
    deliveredAt: stamp(o.atMs + 2 * SEC, tz),
    _simAckAtMs: ackAt,
  };
  sim.world.pages.push(p);
  emit(sim, { type: 'STAFF_PAGED', source: 'SIM-PHQ', atMs: o.atMs, refs: { pageId: p.pageId, staffId: st.staffId, caseRef: o.caseRef } });
  emit(sim, { type: 'PAGE_DELIVERED', source: 'SIM-PHQ', atMs: o.atMs + 2 * SEC, refs: { pageId: p.pageId, staffId: st.staffId } });
  if (ackAt !== null) emit(sim, { type: 'PAGE_ACKNOWLEDGED', source: 'SIM-PHQ', atMs: ackAt, refs: { pageId: p.pageId, staffId: st.staffId } });
  return p;
}
