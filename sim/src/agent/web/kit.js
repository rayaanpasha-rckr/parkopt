// ParkOptimal shared UI kit: icons, helpers, top navigation, and the live activity timeline.
// Used by the Simulator (chat.html) and the Operations console (ui.html). Plain script: exposes window.PO.

(() => {
  // ------------------------------------------------------------ icons (Lucide, ISC licence)
  const P = {
    arrowRight: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    send: '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    checkCircle: '<circle cx="12" cy="12" r="9"/><path d="m9 12 2 2 4-4"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>',
    xCircle: '<circle cx="12" cy="12" r="9"/><path d="m15 9-6 6M9 9l6 6"/>',
    minus: '<path d="M5 12h14"/>',
    chev: '<path d="m9 18 6-6-6-6"/>',
    chevDown: '<path d="m6 9 6 6 6-6"/>',
    replay: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    shuffle: '<path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22"/><path d="m18 2 4 4-4 4M2 6h1.9c1.5 0 2.9.9 3.6 2.2M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8"/><path d="m18 14 4 4-4 4"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M20 21a8 8 0 0 0-16 0"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/>',
    headset: '<path d="M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3"/>',
    phone: '<path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8.1 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.9.6 2.8.7a2 2 0 0 1 1.7 2z"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
    ticket: '<path d="M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z"/><path d="M13 5v2M13 17v2M13 11v2"/>',
    camera: '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3z"/><circle cx="12" cy="13" r="3"/>',
    card: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/>',
    bank: '<path d="M3 22h18M6 18v-7M10 18v-7M14 18v-7M18 18v-7M12 2l8 5H4z"/>',
    calc: '<rect x="4" y="2" width="16" height="20" rx="2"/><path d="M8 6h8M16 14v4M16 10h.01M12 10h.01M8 10h.01M12 14h.01M8 14h.01M12 18h.01M8 18h.01"/>',
    idCard: '<rect x="2" y="4" width="20" height="16" rx="2"/><circle cx="8" cy="11" r="2"/><path d="M5 16a3 3 0 0 1 6 0M14 9h5M14 13h5"/>',
    cpu: '<rect x="5" y="5" width="14" height="14" rx="2"/><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/>',
    activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
    bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0"/>',
    gate: '<path d="M4 21V5"/><path d="M4 9h16a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H4"/><path d="m9 9-3 4M14 9l-3 4M19 9l-3 4"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
    file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7z"/><path d="M14 2v4a2 2 0 0 0 2 2h4M16 13H8M16 17H8"/>',
    refresh: '<path d="M3 12a9 9 0 0 1 15.5-6.2L21 8M21 3v5h-5M21 12a9 9 0 0 1-15.5 6.2L3 16M3 21v-5h5"/>',
    compass: '<circle cx="12" cy="12" r="9"/><path d="m16.2 7.8-2.1 6.3-6.3 2.1 2.1-6.3z"/>',
    sparkle: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6.3 6.3l2.8 2.8M14.9 14.9l2.8 2.8M6.3 17.7l2.8-2.8M14.9 9.1l2.8-2.8"/>',
    shield: '<path d="M20 13c0 5-3.5 7.5-7.7 9a1 1 0 0 1-.6 0C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.2-2.7a1.2 1.2 0 0 1 1.6 0C14.5 3.8 17 5 19 5a1 1 0 0 1 1 1z"/>',
    alert: '<path d="m21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3"/><path d="M12 9v4M12 17h.01"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/>',
    message: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>',
    walk: '<circle cx="13" cy="4" r="2"/><path d="m9 21 3-7 3 3v4M7 12l3-4 4 1 3 3M12 14l-1-5"/>',
    car: '<path d="M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H5c-.6 0-1.1.4-1.4.9l-1.4 2.9A3.7 3.7 0 0 0 2 12v4c0 .6.4 1 1 1h2"/><circle cx="7" cy="17" r="2"/><path d="M9 17h6"/><circle cx="17" cy="17" r="2"/>',
    database: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/>',
    play: '<path d="m6 3 14 9-14 9z"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M6.3 17.7l-1.4 1.4M19.1 4.9l-1.4 1.4"/>',
    moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
    code: '<path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/>',
    logIn: '<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3"/>',
    mic: '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M19 10v1a7 7 0 0 1-14 0v-1M12 18v4"/>',
    volume: '<path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/>',
    volumeOff: '<path d="M11 5 6 9H2v6h4l5 4z"/><path d="m22 9-6 6M16 9l6 6"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
    micOff: '<path d="m2 2 20 20M9 9v2a3 3 0 0 0 5.1 2.1M15 9.3V5a3 3 0 0 0-5.9-.7"/><path d="M19 10v1a7 7 0 0 1-.6 2.9M5 10v1a7 7 0 0 0 11.5 5.4M12 18v4"/>',
    keyboard: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h.01M18 13h.01M9 15.5h6"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    arrowLeft: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
    moreV: '<circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/>',
    pause: '<path d="M9 5v14M15 5v14"/>',
    micSpark: '<rect x="7" y="3" width="6" height="11" rx="3"/><path d="M17 10v1a7 7 0 0 1-14 0v-1M10 18v3"/><path d="M19 2.5v4M17 4.5h4"/>',
    wave: '<path d="M2 12h2M6 8v8M10 5v14M14 9v6M18 7v10M22 12h-2"/>',
    dot: '<circle cx="12" cy="12" r="1"/>',
  };
  const icon = (n, s = 16, w = 1.75) =>
    `<svg class="i" width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[n] || P.dot}</svg>`;

  // ------------------------------------------------------------ helpers
  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s ?? '')
      .replace(/\s*\((?:fictional|simulated)\)/gi, '')
      .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const money = (c) => (typeof c === 'number' && Number.isFinite(c) ? `$${(c / 100).toFixed(2)}` : '—');
  const plate = (p) => String(p || '').replace(/^([A-Z]{3})(\d{3,4})$/, '$1 $2');
  /** "17:04:05" or an ISO stamp -> "5:04 PM" */
  const clock = (t) => {
    const m = /(\d{2}):(\d{2})/.exec(String(t || ''));
    if (!m) return '';
    const h = Number(m[1]);
    return `${h % 12 || 12}:${m[2]} ${h < 12 ? 'AM' : 'PM'}`;
  };
  const words = (s) => String(s || '').replace(/_/g, ' ').toLowerCase();
  const cap = (s) => String(s || '').replace(/^./, (c) => c.toUpperCase());
  const laneName = (id) => {
    const m = /-(ENTRY|EXIT)-0?(\d+)$/.exec(String(id || ''));
    return m ? `${cap(m[1].toLowerCase())} lane ${m[2]}` : String(id || '');
  };
  const roleName = (r) => ({ MANAGER_PRIMARY: 'Duty manager', MANAGER_BACKUP: 'Backup manager', ACCOUNT_TEAM: 'Account team', FINANCE: 'Finance', SITE_AUTHORITY: 'Site security', OPERATOR: 'Operator', MANAGER: 'Manager' })[r] || cap(words(r));
  const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

  async function api(path, body) {
    const r = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || r.statusText || 'Request failed');
    return j;
  }

  let toastTimer;
  function toast(msg) {
    let t = $('toast');
    if (!t) { t = document.createElement('div'); t.id = 'toast'; t.setAttribute('role', 'status'); t.setAttribute('aria-live', 'polite'); document.body.appendChild(t); }
    t.innerHTML = `${icon('alert', 15)}<span>${esc(msg)}</span>`;
    t.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('on'), 4200);
  }

  // ------------------------------------------------------------ navigation
  // Light or dark: the user's choice (saved), else the system setting.
  const THEME_KEY = 'po-theme';
  function getTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
    return matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'light' ? '#f5f6f8' : '#000000');
    for (const b of document.querySelectorAll('[data-theme-toggle]')) paintThemeBtn(b);
    window.dispatchEvent(new CustomEvent('po-theme', { detail: theme }));
  }
  function setTheme(theme) { localStorage.setItem(THEME_KEY, theme); applyTheme(theme); }
  function toggleTheme() { setTheme(getTheme() === 'light' ? 'dark' : 'light'); }
  /** A button (or menu item) that flips the theme; it shows what it switches to. */
  function paintThemeBtn(b) {
    const next = getTheme() === 'light' ? 'dark' : 'light';
    const label = next === 'light' ? 'Switch to light mode' : 'Switch to dark mode';
    b.setAttribute('aria-label', label);
    b.title = label;
    b.innerHTML = b.dataset.themeToggle === 'menu' ? `${icon(next === 'light' ? 'sun' : 'moon', 16, 2)}${next === 'light' ? 'Light mode' : 'Dark mode'}` : icon(next === 'light' ? 'sun' : 'moon', 18, 2);
  }
  function bindThemeToggle(b) { paintThemeBtn(b); b.addEventListener('click', toggleTheme); }
  applyTheme(getTheme());
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => { if (!localStorage.getItem(THEME_KEY)) applyTheme(getTheme()); });
  /** Parky's four-point star, the brand mark. */
  const spark = (s = 20) => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" aria-hidden="true"><defs><linearGradient id="spg${s}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#9cc8ff"/><stop offset=".55" stop-color="#2f86f0"/><stop offset="1" stop-color="#0064dc"/></linearGradient></defs><path fill="url(#spg${s})" d="M12 1c.6 5.6 3.4 8.4 11 11-7.6 2.6-10.4 5.4-11 11-.6-5.6-3.4-8.4-11-11 7.6-2.6 10.4-5.4 11-11Z"/></svg>`;

  /** Renders the shared top bar into #nav. active: 'sim' | 'ops'. */
  function mountNav(active) {
    const el = $('nav');
    el.className = 'nav';
    el.innerHTML = `
      <a class="brand" href="/" translate="no"><span class="brand-mark" aria-hidden="true">${spark(18)}</span><span class="brand-name">ParkOptimal</span></a>
      <nav class="tabs nav-end" aria-label="Sections">
        <a class="tab" href="/" ${active === 'sim' ? 'aria-current="page"' : ''}>Simulator</a>
        <a class="tab" href="/console" ${active === 'ops' ? 'aria-current="page"' : ''}>Operations</a>
      </nav>
      <button class="glass-btn theme-btn" type="button" data-theme-toggle id="themeBtn"></button>`;
    bindThemeToggle($('themeBtn'));
  }

  function setModelStatus(info) {
    const el = $('modelStatus');
    if (!el) return;
    if (!info) { el.innerHTML = '<span class="dot bad"></span><span class="label">Server offline</span>'; return; }
    el.title = info.hasKey ? 'The assistant is online' : 'The server has no OPENAI_API_KEY';
    el.innerHTML = info.hasKey
      ? '<span class="dot ok"></span><span class="label">Assistant online</span>'
      : '<span class="dot warn"></span><span class="label">Assistant offline</span>';
  }

  // ------------------------------------------------------------ what each backend step means
  // [icon, running (customer), done (customer), operator label]
  const STEP = {
    set_workflow: ['compass', 'Working out what the problem is', 'Identified the problem', 'Classify the problem'],
    get_call: ['phone', 'Reviewing the call', 'Reviewed the call', 'Read the call record'],
    get_lane_events: ['activity', 'Checking activity at the lane', 'Checked activity at the lane', 'Read lane events'],
    find_customer_records: ['search', 'Looking up everything about your vehicle', 'Looked up your vehicle', 'Search all customer records'],
    find_sessions: ['ticket', 'Looking up your parking session', 'Looked up your parking session', 'Search parking sessions'],
    get_lpr_reads: ['camera', 'Checking the plate camera', 'Checked the plate camera', 'Read plate camera (LPR)'],
    find_payments: ['card', 'Looking up your card payments', 'Looked up your card payments', 'Search card payments'],
    get_payment_status: ['bank', 'Confirming with the card processor', 'Confirmed with the card processor', 'Query processor status'],
    quote_fee: ['calc', 'Calculating your fee', 'Calculated your fee', 'Quote tariff fee'],
    get_contract_right: ['idCard', 'Checking your monthly permit', 'Checked your monthly permit', 'Read Contract Parker right'],
    get_device_state: ['cpu', 'Checking the equipment', 'Checked the equipment', 'Read device state'],
    get_staff: ['users', 'Finding who is on duty', 'Found who is on duty', 'Read staff roster'],
    check_page: ['bell', 'Checking whether the team member answered', 'Checked on the team member', 'Check page acknowledgement'],
    wait: ['clock', 'Waiting for the system to update', 'Waited for an update', 'Wait'],
    open_barrier: ['gate', 'Opening the barrier', 'Opened the barrier', 'Open barrier'],
    request_payment: ['card', 'Waiting for your payment', 'Took your payment', 'Request card payment'],
    link_payment: ['link', 'Applying your payment', 'Applied your payment', 'Link payment to session'],
    close_session: ['checkCircle', 'Closing your visit', 'Closed your visit', 'Close parking session'],
    reset_antipassback: ['refresh', 'Resetting your card', 'Reset your card', 'Reset anti-passback'],
    resync_lane_cache: ['refresh', 'Refreshing your permit at the gate', 'Refreshed your permit at the gate', 'Resync lane cache'],
    page_staff: ['bell', 'Contacting a team member', 'Contacted a team member', 'Page staff'],
    record_case_action: ['file', 'Updating your case', 'Updated your case', 'Record case action'],
  };
  const HIDDEN = new Set(['tell_caller', 'ask_caller', 'submit_resolution']); // talking/finishing are shown as messages, not steps
  const stepInfo = (name) => STEP[name] || ['sparkle', 'Working on your case', 'Worked on your case', cap(words(name))];

  /** Short args line for operators. */
  function argsLine(name, a = {}) {
    const keep = Object.entries(a).filter(([k, v]) => v !== '' && v != null && !['message', 'reason', 'note'].includes(k));
    let s = keep.map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' ');
    if (name === 'page_staff' && a.role) s = `role=${a.role}`;
    return s.length > 140 ? `${s.slice(0, 140)}…` : s;
  }

  /**
   * What a finished step produced, from its real output.
   * Returns { state: 'done'|'failed'|'attention', text } where text is customer or operator wording.
   */
  function outcome(name, args, out, gate, mode) {
    const o = parse(out) || {};
    const op = mode === 'operator';
    if (o.blocked || gate === 'BLOCKED') return { state: 'failed', text: op ? `Blocked by policy: ${o.reason || ''}` : 'Not permitted by policy' };
    if (o.refused || gate === 'REFUSED') return { state: 'failed', text: op ? `Approval denied: ${o.reason || ''}` : 'Not approved by staff' };
    if (o.error) return { state: 'failed', text: op ? o.error : 'Could not complete this step' };
    if (o.paged === false) return { state: 'skipped', text: op ? `Held back by policy: ${o.reason}` : '' };
    const d = o.data;
    const list = Array.isArray(d) ? d.filter((x) => typeof x === 'object') : [];
    switch (name) {
      case 'find_customer_records': {
        if (!d) return { state: 'done', text: '' };
        const n = (d.sessions || []).length + (d.payments || []).length + (d.monthlyRights || []).length;
        const sig = d.signals || [];
        if (!op) return { state: 'done', text: n ? 'Found your records' : 'No records found' };
        return { state: sig.length ? 'attention' : 'done', text: `${(d.sessions || []).length} sessions · ${(d.payments || []).length} payments · ${(d.monthlyRights || []).length} permits${sig.length ? ` · ${sig.map((x) => x.split(':')[0]).join(', ')}` : ''}` };
      }
      case 'find_sessions': {
        if (!list.length) return { state: 'done', text: 'No matching session' };
        if (list.length === 1) {
          const s = list[0];
          return { state: 'done', text: `${op ? `${s.sessionId} · ` : ''}${s.plate ? `${plate(s.plate)} · ` : ''}${words(s.status)} · entered ${clock(s.entryAt)}` };
        }
        return { state: 'done', text: `${list.length} possible sessions` };
      }
      case 'get_lpr_reads': {
        if (!list.length) return { state: 'done', text: 'No plate reads' };
        const r = list[list.length - 1];
        const what = r.plate ? `Read ${plate(r.plate)} (${Math.round((r.confidence || 0) * 100)}%)` : 'Camera could not read the plate';
        return { state: 'done', text: list.length > 1 ? `${what} · ${list.length} reads` : what };
      }
      case 'get_lane_events': return { state: 'done', text: list.length ? plural(list.length, 'event') : 'No recent activity' };
      case 'find_payments': {
        if (!list.length) return { state: 'done', text: 'No payments found' };
        const p = list[list.length - 1];
        return { state: 'done', text: `${plural(list.length, 'payment')} · latest ${money(p.amountCents)} ${words(p.status)}${op && p.processorRef ? ` (${p.processorRef})` : ''}` };
      }
      case 'get_payment_status': return d ? { state: 'done', text: `${money(d.amountCents)} ${words(d.status)}${op && d.parcsPosted === false ? ' · not posted to PARCS' : ''}` } : { state: 'done', text: 'No record at the processor' };
      case 'quote_fee': return d ? { state: 'done', text: `${money(d.dueCents)} due${d.paidCents ? ` · ${money(d.paidCents)} paid` : ''}` } : { state: 'done', text: '' };
      case 'get_contract_right': {
        const c = list[0];
        if (!c) return { state: 'done', text: 'No monthly permit found' };
        const cons = c.contracts || [];
        if (cons.length > 1) return { state: 'attention', text: `${cons.length} contracts on one card` };
        const k = cons[0];
        return k ? { state: k.rightStatus === 'VALID' ? 'done' : 'attention', text: `${cap(words(k.rightStatus))} · until ${k.effectiveTo}` } : { state: 'done', text: 'No contract' };
      }
      case 'get_device_state': {
        const bad = list.filter((x) => x.status !== 'OK');
        return { state: bad.length ? 'attention' : 'done', text: bad.length ? `${plural(bad.length, 'device')} degraded` : 'All equipment OK' };
      }
      case 'get_staff': return { state: 'done', text: `${list.filter((x) => x.onShiftNow).length} on duty` };
      case 'check_page': return d ? { state: d.acknowledgedAt ? 'done' : 'attention', text: d.acknowledgedAt ? 'Acknowledged' : d.deliveredAt ? 'Delivered, not yet acknowledged' : 'Not delivered yet' } : { state: 'done', text: '' };
      case 'wait': return { state: 'done', text: args.seconds ? `${args.seconds}s` : '' };
      case 'request_payment': {
        if (o.status === 'READER_SUCCESS') return { state: 'done', text: `${money(Number(args.amountCents))} approved` };
        const t = { CUSTOMER_DID_NOT_PAY: 'No payment made', READER_DECLINE: 'Card declined', READER_TIMEOUT: 'Reader timed out', READER_PENDING: 'Still processing', READER_DUPLICATE_RESPONSE: 'Duplicate response' }[o.status];
        return { state: 'failed', text: t || words(o.status) };
      }
      case 'open_barrier':
        if (o.status === 'ACK_PASSAGE_OBSERVED') return { state: 'done', text: 'Vehicle passed through' };
        return { state: 'failed', text: o.status === 'ACK_NO_PASSAGE' ? 'Barrier opened, no vehicle passed' : 'Barrier did not respond' };
      case 'link_payment': return o.accepted ? { state: 'done', text: 'Payment posted to the visit' } : { state: 'failed', text: op ? o.status : 'Could not apply the payment' };
      case 'close_session': return o.accepted ? { state: 'done', text: 'Visit closed' } : { state: 'failed', text: op ? o.status : 'Could not close the visit' };
      case 'reset_antipassback': return o.accepted ? { state: 'done', text: 'Card reset' } : { state: 'failed', text: o.status };
      case 'resync_lane_cache': return o.accepted ? { state: 'done', text: 'Gate updated' } : { state: 'failed', text: op ? o.status : 'Could not refresh the gate' };
      case 'page_staff': {
        if (o.accepted === false) return { state: 'failed', text: op ? o.status : 'Could not reach a team member' };
        const who = String(o.staffName || '').replace(/\s*\((?:fictional|simulated)\)/gi, '');
        return { state: 'done', text: who ? `${who} notified` : 'Team member notified' };
      }
      case 'record_case_action':
        if (o.notDone) return { state: 'attention', text: op ? `${words(o.action)}: needs staff to carry out` : 'A team member needs to do this' };
        return { state: 'done', text: op ? `${words(o.action)} recorded` : 'Noted on your case' };
      default:
        return { state: o.accepted === false ? 'failed' : 'done', text: o.status ? words(o.status) : '' };
    }
  }

  // ------------------------------------------------------------ activity timeline
  /**
   * One live timeline of what the assistant is doing, driven only by backend events:
   * thinking -> plan (pending steps) -> tool-start (running) -> tool (done/failed) | tool-skip (skipped),
   * approval/card (waiting), triage, handoff. mode 'customer' = plain language and collapsible per turn;
   * 'operator' = technical labels, arguments, gate decisions and raw output.
   */
  class Timeline {
    constructor({ mode = 'customer', title = 'Assistant activity', collapsible = true, ucNames = {} } = {}) {
      this.mode = mode;
      this.title = title;
      this.collapsible = collapsible;
      this.ucNames = ucNames;
      this.rows = [];
      this.at = null; // timestamp of the event being handled (server time); null = now
      this.t0 = null;
      this.tEnd = null;
      this.finished = false;
      this.waiting = null;
      this.el = document.createElement('section');
      this.el.className = 'activity open';
      this.el.setAttribute('aria-label', title);
      this.el.innerHTML = `<button class="act-head" type="button" aria-expanded="true"></button><ol class="act-list" aria-live="polite"></ol>`;
      this.head = this.el.firstElementChild;
      this.list = this.el.lastElementChild;
      this.head.disabled = !collapsible;
      this.head.onclick = () => {
        if (!this.collapsible) return;
        this.el.classList.toggle('open');
        this.head.setAttribute('aria-expanded', String(this.el.classList.contains('open')));
      };
      this.tick = setInterval(() => this.paintHead(), 1000);
      this.paintHead();
    }

    get op() { return this.mode === 'operator'; }
    now() { return this.at ?? Date.now(); }
    /** Call before handling each event, with the event's server timestamp. */
    stamp(ts) { this.at = ts ?? null; if (this.t0 == null) this.t0 = this.now(); }

    row(r) {
      const li = r.el || (r.el = document.createElement('li'));
      const [ic, running, done, opLabel] = r.kind === 'tool' ? stepInfo(r.name) : [r.icon, r.label, r.label, r.label];
      const label = r.kind !== 'tool' ? r.label : this.op ? opLabel : r.state === 'running' || r.state === 'pending' || r.state === 'waiting' ? running : done;
      const st = {
        pending: '',
        running: '<span class="spinner" aria-hidden="true"></span>',
        waiting: icon('clock', 15, 2),
        done: icon('checkCircle', 16, 2),
        failed: icon('xCircle', 16, 2),
        skipped: icon('minus', 14, 2),
        attention: icon('alert', 15, 2),
      }[r.state];
      li.className = `step ${r.state === 'attention' ? 'waiting' : r.state}${r.cls ? ` ${r.cls}` : ''}`;
      const dur = this.op && r.ms != null ? `<span class="dur">${r.ms < 1000 ? `${Math.max(1, Math.round(r.ms))}ms` : `${(r.ms / 1000).toFixed(1)}s`}</span>` : '<span></span>';
      const srState = { pending: 'Pending', running: 'In progress', waiting: 'Waiting', done: 'Done', failed: 'Failed', skipped: 'Skipped', attention: 'Needs attention' }[r.state];
      li.innerHTML = `<span class="st">${st}<span class="sr-only">${srState}: </span></span><span class="lbl">${icon(ic, 14)}<span>${esc(label)}</span>${r.gate && this.op ? gateBadge(r.gate) : ''}</span>${dur}` +
        (this.op && r.kind === 'tool' && argsLine(r.name, r.args) ? `<span class="args">${esc(r.name)} ${esc(argsLine(r.name, r.args))}</span>` : '') +
        (r.res ? `<span class="res">${esc(r.res)}</span>` : '') +
        (this.op && (r.out || r.detail) ? `<details><summary>${icon('code', 12)}${r.out ? 'Response' : 'Details'}</summary><pre>${esc(r.out ? pretty(r.out) : r.detail)}</pre></details>` : '');
      if (!li.parentNode) this.list.appendChild(li);
      return li;
    }

    add(r) { this.rows.push(r); this.row(r); this.paintHead(); return r; }
    update(r, patch) { Object.assign(r, patch); this.row(r); this.paintHead(); }
    drop(r) { r.el?.remove(); this.rows = this.rows.filter((x) => x !== r); }

    /** The model is deciding its next step (a request to the LLM is in flight). */
    thinking() {
      this.clearThinking();
      this.dropPending();
      this.think = this.add({ kind: 'note', icon: 'sparkle', label: this.op ? 'Model deciding next action' : 'Deciding the next step', state: 'running', t: this.now() });
    }
    clearThinking() { if (this.think) { this.drop(this.think); this.think = null; } }
    dropPending() { for (const r of this.rows.filter((x) => x.state === 'pending')) this.drop(r); }

    thought(text) { if (this.op && this.think) this.update(this.think, { res: text }); }

    plan(steps) {
      const thought = this.think?.res;
      const thinkMs = this.think ? this.now() - this.think.t : null;
      this.clearThinking();
      if (this.op && thought) this.add({ kind: 'note', icon: 'sparkle', label: 'Model decided', state: 'done', res: thought, ms: thinkMs, cls: 'thought' });
      for (const s of steps) {
        if (HIDDEN.has(s.name) || (!STEP[s.name] && s.name !== 'set_workflow')) continue;
        this.add({ kind: 'tool', name: s.name, args: s.args, state: 'pending' });
      }
    }

    find(name, states) { return this.rows.find((r) => r.kind === 'tool' && r.name === name && states.includes(r.state)); }

    start(name, args) {
      this.clearThinking();
      const r = this.find(name, ['pending']) || this.add({ kind: 'tool', name, args, state: 'pending' });
      this.update(r, { state: 'running', args, t: this.now() });
    }

    done(e) {
      const r = this.find(e.name, ['running', 'waiting']) || this.find(e.name, ['pending']) || this.add({ kind: 'tool', name: e.name, args: e.args, state: 'running', t: this.now() });
      const res = outcome(e.name, e.args || {}, e.output, e.gate, this.mode);
      this.update(r, { state: res.state, res: res.text, gate: e.gate, out: e.output, ms: r.t ? this.now() - r.t : null });
      this.waiting = null;
      // Customers see each check once: the same lookup with the same result again adds nothing.
      if (!this.op) {
        const prev = this.rows.slice(0, this.rows.indexOf(r)).reverse().find((x) => x.kind === 'tool' && x.state !== 'skipped');
        if (prev && prev.name === r.name && prev.res === r.res && prev.state === r.state) this.drop(r);
      }
      if (!this.op && r.state === 'skipped' && !r.res) this.drop(r);
    }

    skip(name, reason) {
      const r = this.find(name, ['running', 'pending']) || this.add({ kind: 'tool', name, args: {}, state: 'pending' });
      this.update(r, { state: 'skipped', res: this.op ? reason : 'Not needed any more' });
    }

    triage(useCase, reason) {
      const name = this.ucNames[useCase] || useCase;
      const r = this.find('set_workflow', ['pending', 'running']);
      const patch = { kind: 'note', icon: 'compass', label: this.op ? `Classified as ${useCase} · ${name}` : `Problem: ${name}`, state: 'done', cls: 'milestone', res: this.op ? reason : '' };
      if (r) this.update(r, patch); else this.add(patch);
    }

    handoff(reason) {
      this.add({ kind: 'note', icon: 'users', label: this.op ? 'Handoff required' : 'This needs a team member', state: 'attention', cls: 'handoff', res: this.op ? reason : friendlyReason(reason) });
    }

    /** A step blocked on a person: staff approval or the customer at the card reader. */
    wait(what, text) {
      const r = this.rows.slice().reverse().find((x) => x.kind === 'tool' && x.state === 'running') || null;
      this.waiting = text;
      if (r) this.update(r, { state: 'waiting', res: text });
      else this.paintHead();
    }
    resume() {
      const r = this.rows.find((x) => x.state === 'waiting');
      this.waiting = null;
      if (r) this.update(r, { state: 'running', res: '' });
      else this.paintHead();
    }

    /** The turn (or call) is over. outcome: 'done' | 'handoff' | 'error'. */
    finish(outcomeKind = 'done') {
      this.clearThinking();
      this.dropPending();
      for (const r of this.rows.filter((x) => x.state === 'running' || x.state === 'waiting')) this.update(r, { state: 'skipped', res: this.op ? 'Stopped' : '' });
      this.finished = outcomeKind;
      this.tEnd = this.now();
      clearInterval(this.tick);
      this.paintHead();
      if (!this.rows.length) { this.el.remove(); return; }
      if (this.collapsible) { this.el.classList.remove('open'); this.head.setAttribute('aria-expanded', 'false'); }
    }

    paintHead() {
      const end = this.tEnd ?? Date.now();
      const secs = this.t0 == null ? 0 : Math.max(0, Math.round((end - this.t0) / 1000));
      const counted = this.rows.filter((r) => r.kind === 'tool' || r.cls === 'milestone');
      const ok = counted.filter((r) => r.state === 'done' || r.state === 'attention').length;
      const failed = counted.filter((r) => r.state === 'failed').length;
      let ic, title;
      if (this.finished === 'handoff') { ic = `<span style="color:var(--warn)">${icon('users', 16, 2)}</span>`; title = this.op ? 'Handed off to staff' : `Completed ${plural(ok + failed, 'step')}`; }
      else if (this.finished === 'error') { ic = `<span style="color:var(--bad)">${icon('xCircle', 16, 2)}</span>`; title = 'Stopped'; }
      else if (this.finished) { ic = `<span style="color:var(--ok)">${icon('checkCircle', 16, 2)}</span>`; title = ok || failed ? `${this.op ? 'Ran' : 'Completed'} ${plural(ok + failed, 'step')}` : 'No lookups needed'; }
      else if (this.waiting) { ic = `<span style="color:var(--warn)">${icon('clock', 16, 2)}</span>`; title = this.waiting; }
      else { ic = '<span class="spinner" aria-hidden="true"></span>'; title = this.op ? this.title : 'Working on it'; }
      const meta = [failed ? `${failed} failed` : '', !this.finished && ok ? `${ok} done` : '', this.finished === 'handoff' && !this.op ? 'handed to staff' : '', `${secs}s`].filter(Boolean).join(' · ');
      this.head.innerHTML = `<span class="status-ic">${ic}</span><span class="title">${esc(title)}</span><span class="meta">${esc(meta)}${this.collapsible ? icon('chev', 14) : ''}</span>`;
    }

    destroy() { clearInterval(this.tick); this.el.remove(); }
  }

  function gateBadge(g) {
    if (!g) return '';
    if (g === 'BLOCKED') return '<span class="badge bad">Blocked</span>';
    if (g === 'REFUSED') return '<span class="badge bad">Denied</span>';
    if (g === 'APPROVED:AUTO-OPERATOR') return '<span class="badge">Auto-approved</span>';
    if (g.startsWith('APPROVED')) return `<span class="badge ok">Approved · ${esc(g.slice(9).replace(/^STAFF-/, ''))}</span>`;
    return '';
  }
  const pretty = (s) => { const j = parse(s); return j ? JSON.stringify(j, null, 1) : String(s); };

  /** Customer wording for a handoff reason from the policy engine. */
  function friendlyReason(r) {
    const s = String(r);
    if (/asked for a person/.test(s)) return 'You asked to speak to someone.';
    if (/emergency/.test(s)) return 'This sounds urgent, so we are getting a person right away.';
    if (/payment you requested/.test(s)) return 'The payment did not go through.';
    if (/must be carried out by staff/.test(s)) return 'A team member needs to do this in person.';
    if (/did not approve/.test(s)) return 'Staff decided not to go ahead automatically.';
    if (/barrier/.test(s)) return 'The barrier did not respond as expected.';
    if (/still .* after the 120 s/.test(s)) return 'The payment is taking too long to confirm.';
    return 'This needs a person to sort out.';
  }

  window.PO = { spark, icon, $, esc, money, plate, clock, words, cap, laneName, roleName, parse, plural, api, toast, mountNav, setModelStatus, getTheme, setTheme, toggleTheme, bindThemeToggle, Timeline, outcome, stepInfo, argsLine, gateBadge };
})();
