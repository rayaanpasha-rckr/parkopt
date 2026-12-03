// ParkOptimal: the live case file shown next to the customer conversation.
// It shows the work the assistant is really doing on this call: which back-office systems it is querying, how many
// records it has read, what it found, its reasoning at each step, and every safety-gate decision. Everything here is
// driven by the agent's own events (nothing is simulated for show, and there are no artificial delays).
// Plain script: exposes window.CaseFile. Needs window.PO (kit.js).

(() => {
  const { icon, esc, parse, plural, roleName, words, cap } = PO;

  /** The systems a parking exception touches, and which assistant tools read or change each one. */
  const SYSTEMS = [
    { id: 'lane', name: 'Lane controller', sub: 'Events, barrier, devices', icon: 'gate', tools: ['get_call', 'get_lane_events', 'get_device_state', 'open_barrier'] },
    { id: 'lpr', name: 'Plate cameras', sub: 'LPR reads and images', icon: 'camera', tools: ['get_lpr_reads', 'find_customer_records'] },
    { id: 'parcs', name: 'Parking sessions', sub: 'Tickets, fees, visits', icon: 'ticket', tools: ['find_sessions', 'quote_fee', 'close_session', 'link_payment', 'find_customer_records'] },
    { id: 'pay', name: 'Card processor', sub: 'Captures and status', icon: 'bank', tools: ['find_payments', 'get_payment_status', 'request_payment', 'link_payment', 'find_customer_records'] },
    { id: 'permits', name: 'Monthly permits', sub: 'Contracts, anti-passback', icon: 'idCard', tools: ['get_contract_right', 'reset_antipassback', 'resync_lane_cache', 'find_customer_records'] },
    { id: 'staff', name: 'Staff and approvals', sub: 'Roster, paging, cases', icon: 'users', tools: ['get_staff', 'page_staff', 'check_page', 'record_case_action'] },
  ];

  /** Plain-language names for the cross-check signals the records search raises. */
  const SIGNAL = {
    NO_RECORDS: ['No record matches this vehicle', 'warn'],
    AMBIGUOUS: ['More than one visit could be this car', 'warn'],
    LOOKALIKE_ONLY: ['Only look-alike plates match (possible OCR error)', 'warn'],
    LOOKALIKE_ALSO: ['Look-alike plates are also on site', 'warn'],
    SESSION_PAID: ['This visit is already paid', 'ok'],
    TICKET_PLATE_DIFFERS: ['Ticket and plate camera disagree', 'warn'],
    UNLINKED_ENTRY_READ: ['An entry camera read was never linked', 'warn'],
    PAYMENT_UNKNOWN: ['A payment result is still unknown', 'warn'],
    PAYMENT_DECLINED: ['An earlier card attempt was declined', 'warn'],
    CAPTURED_NOT_POSTED: ['Money was taken but never posted to the visit', 'bad'],
    DUPLICATE_SUSPECTED: ['Possible double charge', 'bad'],
    CONFLICTING_CONTRACTS: ['Two contracts on one card', 'warn'],
    RIGHT_NOT_VALID: ['The monthly permit is not valid', 'bad'],
    LANE_CACHE_DIFFERS: ['The gate holds stale permit data', 'warn'],
    ANTI_PASSBACK: ['In/out status conflicts with the cameras', 'warn'],
  };

  const ACTION = {
    BARRIER_OPEN: 'Open the barrier', LINK_PAYMENT_TO_SESSION: 'Post payment to the visit', CLOSE_SESSION: 'Close the visit',
    RESET_ANTIPASSBACK: 'Reset in/out status', REQUEST_PAYMENT: 'Take a card payment', RESYNC_LANE_CACHE: 'Refresh the gate’s permit data',
    PAGE_STAFF: 'Page a team member', CREATE_REFUND_REQUEST: 'Raise a refund request', CHARGE_LOST_TICKET_FEE: 'Charge lost-ticket fee',
    CREATE_MANUAL_TICKET: 'Create a manual ticket', CORRECT_SESSION_PLATE: 'Correct the plate on the visit', LINK_LPR_READ: 'Link a camera read',
  };
  const TOOL_ACTION = { open_barrier: 'BARRIER_OPEN', link_payment: 'LINK_PAYMENT_TO_SESSION', close_session: 'CLOSE_SESSION', reset_antipassback: 'RESET_ANTIPASSBACK', request_payment: 'REQUEST_PAYMENT', resync_lane_cache: 'RESYNC_LANE_CACHE', page_staff: 'PAGE_STAFF' };

  /** How many records a tool result contains. */
  function recordCount(name, out) {
    const o = parse(out);
    const d = o?.data;
    if (!d) return 0;
    if (name === 'find_customer_records') return ['sessions', 'lprReads', 'payments', 'monthlyRights'].reduce((n, k) => n + (Array.isArray(d[k]) ? d[k].length : 0), 0);
    if (Array.isArray(d)) return d.length;
    return typeof d === 'object' ? 1 : 0;
  }

  const secs = (ms) => (ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`);

  class CaseFile {
    constructor(root) {
      this.root = root;
      this.tick = null;
      this.reset();
    }

    reset() {
      clearInterval(this.tick);
      this.t0 = null;
      this.tEnd = null;
      this.status = 'idle'; // idle | working | waiting | done | handoff | error
      this.statusText = 'Waiting for the caller';
      this.sys = Object.fromEntries(SYSTEMS.map((s) => [s.id, { queries: 0, records: 0, running: 0 }]));
      this.records = 0;
      this.checks = 0;
      this.gates = [];
      this.thoughts = [];
      this.findings = [];
      this.seenFindings = new Set();
      this.problem = null;
      this.outcome = null;
      this.root.innerHTML = `
        <div class="cf-head">
          <div><span class="overline">Live case file</span><h2>What Parky is doing</h2></div>
          <span class="cf-status" data-r="status"></span>
        </div>
        <dl class="cf-stats" data-r="stats"></dl>
        <section class="cf-sec"><h3>Systems cross-checked</h3><ul class="cf-systems" data-r="systems"></ul></section>
        <section class="cf-sec" data-r="problemSec" hidden><h3>Diagnosis</h3><div data-r="problem"></div></section>
        <section class="cf-sec"><h3>Findings</h3><ul class="cf-findings" data-r="findings"></ul></section>
        <section class="cf-sec"><h3>Reasoning</h3><ol class="cf-thoughts" data-r="thoughts"></ol></section>
        <section class="cf-sec"><h3>Safety gate <small>every action is checked against site rules in code</small></h3><ul class="cf-gates" data-r="gates"></ul></section>
        <section class="cf-sec" data-r="outcomeSec" hidden><h3>Case closed out</h3><div data-r="outcome"></div></section>`;
      this.r = Object.fromEntries([...this.root.querySelectorAll('[data-r]')].map((x) => [x.dataset.r, x]));
      this.paintAll();
    }

    now(e) { return e?.ts ?? Date.now(); }
    begin(e) {
      if (this.t0 == null) { this.t0 = this.now(e); this.tick = setInterval(() => this.paintStats(), 250); }
    }
    end(e) { if (this.tEnd == null && this.t0 != null) this.tEnd = this.now(e); clearInterval(this.tick); this.paintStats(); }

    /** Feed every live event of the call here. */
    on(e) {
      switch (e.kind) {
        case 'thinking':
          this.begin(e);
          this.setStatus('working', 'Reasoning about the next step');
          break;
        case 'thought':
          if (/^Handing off:/.test(e.text)) break;
          this.thoughts.push({ at: this.t0 == null ? 0 : this.now(e) - this.t0, text: e.text });
          this.paintThoughts();
          break;
        case 'triage':
          this.problem = { useCase: e.useCase, reason: e.reason };
          this.paintProblem();
          break;
        case 'tool-start':
          this.begin(e);
          for (const s of this.systemsOf(e.name)) this.sys[s].running++;
          this.setStatus('working', `Querying ${this.systemsOf(e.name).map((s) => SYSTEMS.find((x) => x.id === s).name.toLowerCase()).join(', ') || 'the case'}`);
          this.paintSystems();
          break;
        case 'tool-skip':
          for (const s of this.systemsOf(e.name)) this.sys[s].running = Math.max(0, this.sys[s].running - 1);
          this.paintSystems();
          break;
        case 'tool': this.tool(e); break;
        case 'approval': this.setStatus('waiting', `Waiting for ${roleName(e.role).toLowerCase()} approval`); break;
        case 'card-reader': this.setStatus('waiting', 'Waiting for the driver to pay'); break;
        case 'handoff':
          for (const r of e.reasons || []) this.finding(`handoff:${r}`, 'A person must take over', cap(r), 'warn');
          break;
        case 'resolution': this.resolution(e); break;
        case 'case-closed':
          this.end(e);
          this.setStatus('done', 'Closed by staff');
          break;
        case 'error':
          this.end(e);
          this.setStatus('error', 'Stopped');
          break;
        case 'state':
          if (!e.busy && this.status === 'working') this.setStatus('idle', e.waitingForCaller ? 'Waiting for the caller' : 'Listening');
          break;
      }
    }

    systemsOf(name) { return SYSTEMS.filter((s) => s.tools.includes(name)).map((s) => s.id); }

    tool(e) {
      if (['tell_caller', 'ask_caller', 'submit_resolution', 'set_workflow', 'wait'].includes(e.name)) return;
      const n = recordCount(e.name, e.output);
      const ids = this.systemsOf(e.name);
      for (const s of ids) {
        const x = this.sys[s];
        x.running = Math.max(0, x.running - 1);
        x.queries++;
        // A cross-system search reads each system's own share of the records.
        const d = parse(e.output)?.data;
        x.records += e.name === 'find_customer_records' && d
          ? ({ lpr: d.lprReads, parcs: d.sessions, pay: d.payments, permits: d.monthlyRights }[s] || []).length
          : n;
      }
      this.records += n;
      this.checks++;
      if (e.gate) this.gate(e);
      this.findingsFrom(e);
      this.paintSystems();
      this.paintStats();
    }

    gate(e) {
      const action = TOOL_ACTION[e.name] || (e.name === 'record_case_action' ? String(e.args?.action || '') : e.name.toUpperCase());
      const g = String(e.gate);
      const verdict = g === 'BLOCKED' ? ['Blocked', 'bad', 'shield']
        : g === 'REFUSED' ? ['Declined by staff', 'bad', 'xCircle']
        : g.startsWith('APPROVED') ? [`Approved · ${roleName(g.replace(/^APPROVED:/, '').replace(/^(AUTO|TEST|STAFF)-/, '')).toLowerCase()}`, 'ok', 'check']
        : ['Allowed by rules', 'ok', 'check'];
      const why = g === 'BLOCKED' ? String(parse(e.output)?.reason || '') : '';
      this.gates.push({ action: ACTION[action] || cap(words(action)), verdict, why });
      this.paintGates();
    }

    findingsFrom(e) {
      const o = parse(e.output) || {};
      const d = o.data;
      if (e.name === 'find_customer_records' && d) {
        for (const s of d.signals || []) {
          const code = String(s).split(':')[0];
          const [title, tone] = SIGNAL[code] || [cap(words(code)), 'warn'];
          this.finding(`sig:${s}`, title, String(s).slice(code.length + 1).trim(), tone);
        }
        const nS = (d.sessions || []).length;
        if (nS === 1 && !(d.signals || []).length) this.finding(`one:${d.sessions[0].sessionId}`, 'Exactly one visit matches this vehicle', `${d.sessions[0].sessionId} · ${words(d.sessions[0].status)}`, 'ok');
      }
      if (e.name === 'get_payment_status' && d) {
        if (d.status === 'CAPTURED' && d.parcsPosted === false) this.finding(`cap:${d.processorRef}`, 'Processor confirms the money was taken', `${d.processorRef} captured, not yet posted to the visit`, 'bad');
        else this.finding(`pay:${d.processorRef}:${d.status}`, `Processor says: ${words(d.status)}`, String(d.processorRef || ''), d.status === 'CAPTURED' ? 'ok' : 'warn');
      }
      if (e.name === 'get_contract_right' && Array.isArray(d) && d[0]) {
        const cons = d[0].contracts || [];
        for (const k of cons) this.finding(`con:${k.contractId}:${k.rightStatus}`, `Permit ${words(k.rightStatus)} in Contract Parker`, `${k.contractId} · ${k.effectiveFrom} to ${k.effectiveTo}`, k.rightStatus === 'VALID' ? 'ok' : 'bad');
      }
      if (e.name === 'quote_fee' && d) this.finding(`fee:${d.sessionId}:${d.dueCents}`, `Fee verified against the tariff: ${PO.money(d.dueCents)} due`, d.paidCents ? `${PO.money(d.paidCents)} already paid` : '', 'ok');
      if (e.name === 'link_payment' && o.accepted) this.finding(`link:${e.args?.processorRef}`, 'Payment posted to the visit', String(e.args?.processorRef || ''), 'ok');
      if (e.name === 'open_barrier' && o.status === 'ACK_PASSAGE_OBSERVED') this.finding(`pass:${o.commandId}`, 'Loop detector confirms the car went through', String(o.commandId || ''), 'ok');
      if (e.name === 'close_session' && o.accepted) this.finding(`close:${e.args?.sessionId}`, 'Visit closed in PARCS', String(e.args?.sessionId || ''), 'ok');
      if (e.name === 'resync_lane_cache' && o.accepted) this.finding('resync', 'Gate refreshed with the current permit', '', 'ok');
      if (e.name === 'reset_antipassback' && o.accepted) this.finding('apb', 'In/out status reset', '', 'ok');
    }

    finding(key, title, detail, tone) {
      if (this.seenFindings.has(key)) return;
      this.seenFindings.add(key);
      this.findings.push({ title, detail, tone });
      this.paintFindings();
    }

    resolution(e) {
      this.end(e);
      const r = e.resolution || {};
      const c = r.outcomes?.customer;
      this.outcome = r;
      this.setStatus(c === 'HANDED_OFF' ? 'handoff' : 'done', c === 'HANDED_OFF' ? 'Handed to staff' : c === 'RESOLVED' ? 'Resolved, no staff' : 'Done');
      this.paintOutcome();
    }

    setStatus(status, text) { this.status = status; this.statusText = text; this.paintStatus(); }

    // -------------------------------------------------------------- painting
    paintAll() { this.paintStatus(); this.paintStats(); this.paintSystems(); this.paintFindings(); this.paintThoughts(); this.paintGates(); }

    paintStatus() {
      const ic = { working: '<span class="spinner" aria-hidden="true"></span>', waiting: icon('clock', 14, 2), done: icon('checkCircle', 14, 2), handoff: icon('users', 14, 2), error: icon('xCircle', 14, 2), idle: '<span class="dot"></span>' }[this.status];
      this.r.status.className = `cf-status ${this.status}`;
      this.r.status.innerHTML = `${ic}<span>${esc(this.statusText)}</span>`;
    }

    paintStats() {
      const ms = this.t0 == null ? 0 : (this.tEnd ?? Date.now()) - this.t0;
      const touched = Object.values(this.sys).filter((x) => x.queries).length;
      const cells = [
        [secs(ms), 'on the case'],
        [String(this.records), 'records read'],
        [`${touched}/${SYSTEMS.length}`, 'systems checked'],
        [String(this.thoughts.length), 'reasoning steps'],
      ];
      this.r.stats.innerHTML = cells.map(([v, l]) => `<div><dt>${esc(l)}</dt><dd>${esc(v)}</dd></div>`).join('');
    }

    paintSystems() {
      this.r.systems.innerHTML = SYSTEMS.map((s) => {
        const x = this.sys[s.id];
        const state = x.running ? 'running' : x.queries ? 'done' : 'idle';
        const meta = x.running ? 'Querying…' : x.queries ? `${plural(x.queries, 'query', 'queries')} · ${plural(x.records, 'record')}` : s.sub;
        return `<li class="cf-sys ${state}"><span class="ic">${icon(s.icon, 16, 2)}</span><span class="t"><b>${esc(s.name)}</b><small>${esc(meta)}</small></span></li>`;
      }).join('');
    }

    paintProblem() {
      const p = this.problem;
      if (!p) return;
      const names = { UC01: 'Lost or damaged ticket', UC02: 'Plate does not match', UC03: 'Payment failure', UC04: 'Monthly permit refused', UC05: 'Intercom triage' };
      this.r.problemSec.hidden = false;
      this.r.problem.innerHTML = `<div class="cf-diag"><span class="code">${esc(p.useCase)}</span><b>${esc(names[p.useCase] || p.useCase)}</b>${p.reason ? `<p>${esc(p.reason)}</p>` : ''}<small>Site procedure for this workflow loaded</small></div>`;
    }

    paintFindings() {
      this.r.findings.innerHTML = this.findings.length
        ? this.findings.map((f) => `<li class="cf-find ${f.tone}"><span class="dot"></span><span><b>${esc(f.title)}</b>${f.detail ? `<small title="${esc(f.detail)}">${esc(f.detail)}</small>` : ''}</span></li>`).join('')
        : '<li class="cf-empty">Nothing yet. Findings appear as records are cross-checked.</li>';
    }

    paintThoughts() {
      this.r.thoughts.innerHTML = this.thoughts.length
        ? this.thoughts.map((t, i) => `<li><span class="n">${i + 1}</span><span class="tx">${esc(t.text)}</span><span class="at">+${secs(t.at)}</span></li>`).join('')
        : '<li class="cf-empty">Parky explains each decision here.</li>';
      const last = this.r.thoughts.lastElementChild;
      if (last && !last.classList.contains('cf-empty')) last.classList.add('new');
    }

    paintGates() {
      this.r.gates.innerHTML = this.gates.length
        ? this.gates.map((g) => `<li class="cf-gate ${g.verdict[1]}"><span class="ic">${icon(g.verdict[2], 14, 2)}</span><span><b>${esc(g.action)}</b><small>${esc(g.verdict[0])}${g.why ? ` · ${esc(g.why)}` : ''}</small></span></li>`).join('')
        : '<li class="cf-empty">No actions yet. Reads never need approval.</li>';
    }

    paintOutcome() {
      const r = this.outcome;
      if (!r) return;
      const o = r.outcomes || {};
      const ms = this.t0 == null ? 0 : (this.tEnd ?? Date.now()) - this.t0;
      const row = (k, v) => (v ? `<div><dt>${esc(k)}</dt><dd>${esc(words(v))}</dd></div>` : '');
      this.r.outcomeSec.hidden = false;
      this.r.outcome.innerHTML = `
        <p class="cf-sum">${esc(r.summary || '')}</p>
        <dl class="cf-outcomes">${row('Driver', o.customer)}${row('Barrier', o.physical)}${row('Money', o.financial)}${row('Visit', o.session)}</dl>
        <p class="cf-foot">${esc(`${secs(ms)} · ${plural(this.checks, 'check')} · ${plural(this.records, 'record')} read · ${plural(this.gates.length, 'gated action')}`)}</p>
        ${(r.evidenceIds || []).length ? `<div class="cf-ev">${r.evidenceIds.slice(0, 12).map((x) => `<span class="code">${esc(x)}</span>`).join('')}</div>` : ''}`;
    }

    /** One line for the result card: what the work took. Empty if the assistant did no lookups. */
    summary() {
      if (!this.checks) return '';
      const ms = this.t0 == null ? 0 : (this.tEnd ?? Date.now()) - this.t0;
      const touched = Object.values(this.sys).filter((x) => x.queries).length;
      return `${secs(ms)} · ${plural(this.checks, 'check')} across ${plural(touched, 'system')} · ${plural(this.records, 'record')} read`;
    }

    destroy() { clearInterval(this.tick); }
  }

  window.CaseFile = CaseFile;
})();
