// Token-optimized case context. Every action result is reduced to one compact line that keeps the ids
// and the fields decisions depend on; the model sees these lines, never raw API payloads.

type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const MAX_ITEMS = 8;
const short = (s: unknown) => s; // keep full lane ids: an abbreviated id gets reused in queries and matches nothing
const usd = (c: unknown) => (typeof c === 'number' ? `$${(c / 100).toFixed(2)}` : '-');
const kv = (o: J | undefined, skip: string[] = []) =>
  Object.entries(o ?? {})
    .filter(([k, v]) => !skip.includes(k) && v !== null && v !== undefined && v !== '')
    .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
    .join(' ');

function list<T>(items: T[] | undefined, fmt: (x: T) => string, newestFirst = false): string {
  const arr = (items ?? []).filter((x) => typeof x !== 'string'); // compact() may prepend an "(N omitted)" note
  if (!arr.length) return 'none';
  const pick = newestFirst ? arr.slice(-MAX_ITEMS).reverse() : arr.slice(0, MAX_ITEMS);
  const more = arr.length - pick.length;
  return pick.map(fmt).join('; ') + (more > 0 ? `; +${more} more (narrow the query)` : '');
}

const session = (s: J) =>
  `${s.sessionId} ${s.plate ?? 'noplate'} ${s.status} ${s.carrierType === 'MONTHLY_CARD' ? 'card' : 'tkt'}..${String(s.carrierId ?? '').slice(-4)} in ${s.entryAt}@${short(s.entryLaneId)}` +
  `${s.exitAt ? ` out ${s.exitAt}@${short(s.exitLaneId)}` : ''} fee=${usd(s.feeCents)} paid=${usd(s.paidCents)}` +
  `${s.paymentRefs?.length ? ` refs=${s.paymentRefs.join(',')}` : ''}${s.lprEntryReadId ? ` entryRead=${s.lprEntryReadId}` : ''}${s.credentialId ? ` cred=${s.credentialId}` : ''}` +
  `${s.history?.length > 1 ? ` hist=[${s.history.slice(-3).map((h: J) => `${h.at} ${h.change}`).join(' | ')}]` : ''}`;

const read = (r: J) =>
  `${r.readId} ${r.at} ${short(r.laneId)} ${r.plate ?? 'NO_READ'} c${Number(r.confidence).toFixed(2)}` +
  `${r.candidates?.length > 1 ? ` alt=${r.candidates.slice(1).map((c: J) => c.plate).join('/')}` : ''} ${r.vehicleDescriptor}` +
  ` sess=${r.linkedSessionId ?? '-'} img:"${r.imageCaption}"`;

const payment = (p: J) =>
  `${p.processorRef} ${usd(p.amountCents)} ${p.cardBrand}..${p.cardLast4} ${p.attemptAt} ${short(p.laneId)} reader=${p.readerResult} status=${p.status}` +
  ` posted=${p.parcsPosted ? `Y(${p.parcsSessionId})` : 'N'} sent=${p.sessionIdSent}${p.duplicateSuspected ? ' DUP_SUSPECTED' : ''}${p.responseCode ? ` code=${p.responseCode}` : ''}`;

const event = (e: J) =>
  `${e.occurredAt} ${e.type}${e.laneId ? '' : ''} ${kv(e.refs)} ${kv(e.data, ['vehicleDescriptor'])}`.replace(/\s+/g, ' ').trim().slice(0, 200);

function contract(r: J): string {
  const c = r.credential ?? {};
  const cache = r.laneCache ? `cache=${r.laneCache.contractId}:${r.laneCache.cachedRightStatus} to ${r.laneCache.cachedEffectiveTo} synced ${r.laneCache.syncedAt}` : 'cache=none';
  const cons = (r.contracts ?? [])
    .map((k: J) => `${k.contractId} ${k.rightStatus}${k.statusReason ? `(${k.statusReason})` : ''} ${k.effectiveFrom}..${k.effectiveTo} bill=${k.billingStatus} mod=${k.lastModifiedAt} acct=${k.accountId} plates=${(k.vehicles ?? []).map((v: J) => v.plate).join('/')}`)
    .join(' & ');
  return `${c.credentialId} card..${String(c.carrierId ?? '').slice(-4)} apb=${c.apbState}${c.apbUpdatedAt ? `@${c.apbUpdatedAt}` : ''} ${cache} | ${cons}`;
}

/** One line for the context log. `out` is the JSON string a tool returned. */
export function brief(name: string, out: string): string {
  let o: J;
  try {
    o = JSON.parse(out);
  } catch {
    return out.slice(0, 300);
  }
  if (o.blocked) return `BLOCKED: ${o.reason}`;
  if (o.refused) return `REFUSED: ${o.reason}`;
  if (o.error) return `ERROR: ${o.error}`;
  if (o.paged === false) return `NOT SENT: ${o.reason}`;
  const d = o.data;
  const notes = o.notes?.length && d == null ? ` (${o.notes.join(' ')})` : '';
  switch (name) {
    case 'find_customer_records': {
      const m = (x: J) => (x.matchedBy === 'PLATE_LOOKALIKE' ? '~' : '');
      return [
        `sessions: ${list(d.sessions, (x: J) => m(x) + session(x))}`,
        `reads: ${list(d.lprReads, (x: J) => m(x) + read(x))}`,
        `payments: ${list(d.payments, payment)}`,
        `monthly: ${list(d.monthlyRights, (x: J) => m(x) + contract(x))}`,
        `SIGNALS: ${d.signals.length ? d.signals.join(' ') : 'none'}`,
        '(~ = look-alike plate only; a record is evidence, not permission)',
      ].join(' || ');
    }
    case 'find_sessions':
      return list(d, session);
    case 'get_lpr_reads':
      return list(d, read, true);
    case 'find_payments':
      return list(d, payment);
    case 'get_payment_status':
      return d ? payment(d) : `not found${notes}`;
    case 'get_lane_events':
      return list(d, event, true);
    case 'quote_fee':
      return `${d.sessionId} entry ${d.entryAt} fee=${usd(d.feeCents)} paid=${usd(d.paidCents)} due=${usd(d.dueCents)} (${d.dueCents}c)`;
    case 'get_contract_right':
      return list(d, contract);
    case 'get_device_state':
      return list(d, (x: J) => `${x.deviceId} ${x.type} ${x.status}${x.status !== 'OK' ? ` ${JSON.stringify(x.health)}` : ''}`);
    case 'get_staff':
      return list(d, (x: J) => `${x.staffId} ${x.role} ${x.onShiftNow ? 'ON' : 'off'}${x.responseSec == null ? '' : ` resp${x.responseSec}s`}`);
    case 'check_page':
      return d ? `${d.pageId} to ${d.staffId} sent ${d.sentAt} delivered ${d.deliveredAt ?? 'NO'} ack ${d.acknowledgedAt ?? 'NO'}` : 'unknown page';
    case 'wait':
      return `now ${o.now}`;
    case 'page_staff':
      return `${o.status} page=${o.detail?.pageId ?? '-'} to ${o.staffId}${o.onShiftNow === false ? ' (OFF SHIFT)' : ''}${o.next ? `. ${o.next}` : ''}`;
    case 'record_case_action':
      return `recorded ${o.action}${o.approvedBy ? ` approved by ${o.approvedBy}` : ''}${o.notDone ? `. ${o.note}` : ''}`;
    default:
      // commands: {accepted,status,detail}
      if ('accepted' in o) return `${o.accepted ? '' : 'REJECTED '}${o.status} ${kv(o.detail, ['note', 'ack', 'row'])}`.trim();
      return JSON.stringify(o).slice(0, 300);
  }
}

/** Compact one-line rendering of action arguments. */
export function argLine(args: Record<string, unknown>): string {
  const s = Object.entries(args)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' ');
  return s.length > 160 ? s.slice(0, 160) + '...' : s;
}
