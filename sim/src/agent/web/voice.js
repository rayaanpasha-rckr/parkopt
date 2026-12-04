// Voice for the chat page. Speech goes through the server, which uses AWS:
//   mic -> 16 kHz PCM streamed live -> /api/voice/listen* (Amazon Transcribe streaming) -> text as you talk
//   text -> /api/voice/tts (Amazon Polly, generative voices) -> mp3 -> played in order
// Knows when you're done talking: a pause after a finished sentence sends quickly; a pause after
// "and", "my", "um"... waits longer, because you're probably still going.
// Plain script: exposes window.PV.

(() => {
  const RATE = 16000;
  const SEND_EVERY_MS = 200; // stream audio to the server this often
  const NO_SPEECH_MS = 9000; // nobody spoke: give up listening
  const MAX_MS = 45000;
  const SPEECH_RMS = 0.018; // loudness that counts as speech (raised by the learned noise floor)

  // Runs on the audio thread: hands each block of samples to the page.
  const WORKLET = `class Tap extends AudioWorkletProcessor {
    process(inputs) { const ch = inputs[0] && inputs[0][0]; if (ch) this.port.postMessage(ch.slice(0)); return true; }
  }
  registerProcessor('po-tap', Tap);`;

  let info = null; // server's /api/voice answer
  const settings = { voice: localStorage.getItem('po-voice-name-v2') || '', rate: Number(localStorage.getItem('po-voice-rate-v2')) || 1 };
  const listeners = new Set();
  const state = { listening: false, ending: false, speaking: false, level: 0, heard: '', saying: '' };
  const emit = () => { for (const f of listeners) f({ ...state }); };

  async function init() {
    try { info = await (await fetch('/api/voice')).json(); } catch { info = { enabled: false }; }
    if (!settings.voice) settings.voice = info?.voice || 'Stephen';
    return info;
  }
  const enabled = () => !!info?.enabled;
  /** Browsers only give microphone access on https or localhost. */
  const micAllowed = () => !!(window.isSecureContext && navigator.mediaDevices?.getUserMedia && window.AudioWorkletNode);
  function configure(patch) {
    Object.assign(settings, patch);
    localStorage.setItem('po-voice-name-v2', settings.voice);
    localStorage.setItem('po-voice-rate-v2', String(settings.rate));
  }

  // ---------------------------------------------------------------- how things are said
  const DIGIT = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
  /** Text as it should be heard: plates read letter by letter, no symbols read out. */
  function spoken(text) {
    return String(text)
      .replace(/\b([A-Z]{2,3})[ -]?(\d{3,4})\b/g, (_, l, d) => `${l.split('').join(' ')}, ${d.split('').join(' ')}`)
      .replace(/\s*[•·|]\s*/g, ', ')
      .replace(/[*_#`]/g, '')
      .trim();
  }
  /** Sentences, with short ones joined, so the first one can play while the rest are made. */
  function pieces(text) {
    const parts = String(text).match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) || [text];
    const out = [];
    for (const p of parts.map((x) => x.trim()).filter(Boolean)) {
      if (out.length && (out[out.length - 1].length < 40 || p.length < 18)) out[out.length - 1] += ` ${p}`;
      else out.push(p);
    }
    return out;
  }

  // ---------------------------------------------------------------- speaking (Polly)
  const cache = new Map(); // "voice|text" -> Promise<Blob>
  function audioFor(text, voice) {
    const key = `${voice}|${text}`;
    if (cache.has(key)) return cache.get(key);
    const p = fetch('/api/voice/tts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, voice }) })
      .then(async (r) => { if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Speech failed'); return r.blob(); });
    p.catch(() => cache.delete(key));
    cache.set(key, p);
    if (cache.size > 80) cache.delete(cache.keys().next().value);
    return p;
  }
  /** Make audio ahead of time (lines Parky is likely to say), so it plays without a wait. */
  function prefetch(text, voice = settings.voice) {
    if (enabled()) for (const t of pieces(spoken(text))) audioFor(t, voice).catch(() => {});
  }

  const queue = [];
  let player = null;
  let playing = false;
  let gen = 0; // bumps on hush(), so stale audio doesn't play
  const idle = new Set();

  /** Say this, after anything already queued. opts.voice: a Polly voice id (default: the caller's pick). */
  function speak(text, opts = {}) {
    if (!enabled() || !String(text || '').trim()) return;
    const voice = opts.voice || settings.voice;
    for (const t of pieces(spoken(text))) queue.push({ text: t, audio: audioFor(t, voice), g: gen, filler: !!opts.filler });
    if (!playing) next();
  }
  /** Something is queued or playing that is not a filler line. */
  const busySpeaking = () => playing && (queue.some((q) => !q.filler) || (current && !current.filler));
  let current = null;

  async function next() {
    const item = queue.shift();
    current = item || null;
    if (!item) {
      playing = false;
      state.speaking = false; state.saying = ''; emit();
      for (const f of idle) f();
      return;
    }
    playing = true;
    state.speaking = true; state.saying = item.text; emit();
    try {
      const blob = await item.audio;
      if (item.g !== gen) return next();
      const url = URL.createObjectURL(blob);
      player = new Audio(url);
      player.playbackRate = settings.rate;
      await new Promise((resolve) => {
        player.onended = player.onerror = resolve;
        player.play().catch(resolve); // autoplay refused: skip, the text is on screen
      });
      URL.revokeObjectURL(url);
    } catch (e) {
      console.warn('voice', e);
      if (item.g === gen) window.PO?.toast?.(`Couldn’t play speech: ${e.message}`);
    }
    next();
  }

  /** Stop talking now and drop anything queued. */
  function hush() {
    gen++;
    queue.length = 0;
    if (player) { player.pause(); player.onended?.(); }
  }
  /** Called each time everything queued has been said. */
  const onIdle = (f) => idle.add(f);

  // ---------------------------------------------------------------- when has the caller finished?
  const TRAILING = new Set(('and but or so because cause cuz the a an my your his her our their this that these those to of for with at in on from by about ' +
    'into than then when if which who where while just um uh er erm like is was are were am i i\'m it\'s its it we they he she you was\'nt have has had can could would will ' +
    'not no\'t gonna wanna kind sort also maybe plus').split(' '));
  const QUICK = /^(yes|yeah|yep|yup|no|nope|nah|okay|ok|sure|correct|right|thanks|thank you|that's it|that's right|that's mine|not sure|i don't know)[.!?]?$/i;
  /** How long a pause must be before we send, given the words so far. */
  function pauseNeeded(text) {
    const t = String(text || '').trim();
    if (!t) return 1700; // speech heard, words not back yet
    if (QUICK.test(t)) return 650;
    const last = t.toLowerCase().replace(/[^a-z']+$/g, '').split(/\s+/).pop() || '';
    if (/,$/.test(t) || TRAILING.has(last)) return 2500; // mid-sentence: wait for the rest
    const words = t.split(/\s+/).length;
    if (/[.?!]$/.test(t) && words >= 3) return 850;
    if (words <= 2) return 1300;
    return 1100;
  }

  // ---------------------------------------------------------------- listening (Transcribe streaming)
  let rec = null;
  let pending = null;

  /** Records one utterance, streaming it to Transcribe; resolves with the text heard ('' if nothing). */
  function listen() {
    pending ??= record().finally(() => { pending = null; });
    return pending;
  }

  async function record() {
    hush();
    const idP = fetch('/api/voice/listen', { method: 'POST' }).then(async (r) => {
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'Couldn’t start listening');
      return j.id;
    });
    idP.catch(() => {});
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    const ctx = new AudioContext();
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const src = ctx.createMediaStreamSource(stream);
    const tap = new AudioWorkletNode(ctx, 'po-tap');
    src.connect(tap);

    const ratio = ctx.sampleRate / RATE;
    let buf = []; // Int16Array chunks at 16 kHz not yet sent
    let carry = 0;
    let heard = false, quietSince = 0, floor = 0.004, lastSend = performance.now(), failed = null;
    let text = '';
    const t0 = performance.now();
    let chain = idP;
    const send = () => {
      if (!buf.length) return;
      const len = buf.reduce((n, c) => n + c.length, 0);
      const pcm = new Int16Array(len);
      let o = 0;
      for (const c of buf) { pcm.set(c, o); o += c.length; }
      buf = [];
      chain = chain.then(async (id) => {
        const r = await fetch(`/api/voice/listen/audio?id=${encodeURIComponent(id)}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: pcm.buffer });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || j.error) throw new Error(j.error || 'Listening failed');
        if (j.text !== text) { text = j.text; state.heard = text; emit(); }
        return id;
      });
      chain.catch((e) => { failed = e; finish('error'); });
    };

    let finish;
    const done = new Promise((r) => (finish = r));
    rec = { stop: () => finish('stop'), cancel: () => finish('cancel') };
    state.listening = true; state.heard = ''; emit();

    tap.port.onmessage = ({ data }) => {
      // Downsample by averaging each output sample's span of input.
      const n = Math.floor((data.length - carry) / ratio);
      const pcm = new Int16Array(Math.max(0, n));
      for (let i = 0; i < n; i++) {
        const a = Math.max(0, Math.floor(carry + i * ratio)), b = Math.min(data.length, Math.floor(carry + (i + 1) * ratio));
        let s = 0;
        for (let j = a; j < b; j++) s += data[j];
        const v = Math.max(-1, Math.min(1, s / Math.max(1, b - a)));
        pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
      }
      carry = carry + n * ratio - data.length;
      buf.push(pcm);
      const now = performance.now();
      if (now - lastSend >= SEND_EVERY_MS) { lastSend = now; send(); }

      // Voice activity: loudness against a slowly learned noise floor.
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      const rms = Math.sqrt(sum / data.length);
      const loud = rms > Math.max(SPEECH_RMS, floor * 3.2);
      if (!loud) floor = floor * 0.97 + rms * 0.03;
      const lvl = Math.min(1, rms * 14);
      if (Math.abs(lvl - state.level) > 0.04) { state.level = lvl; emit(); }
      if (loud) { heard = true; quietSince = 0; } else if (heard && !quietSince) quietSince = now;
      if (heard && quietSince && now - quietSince > pauseNeeded(text)) finish('pause');
      else if (!heard && now - t0 > NO_SPEECH_MS) finish('nospeech');
      else if (now - t0 > MAX_MS) finish('max');
    };

    const why = await done;
    tap.port.onmessage = null;
    src.disconnect(); tap.disconnect();
    stream.getTracks().forEach((t) => t.stop());
    ctx.close();
    rec = null;
    send();
    state.listening = false; state.level = 0;
    const quiet = why === 'cancel' || why === 'nospeech' || (!heard && !text);
    if (!quiet && why !== 'error') { state.ending = true; }
    emit();
    try {
      const id = await idP.catch(() => null);
      await chain.catch(() => {});
      const r = id ? await fetch(`/api/voice/listen/end?id=${encodeURIComponent(id)}`, { method: 'POST' }) : null;
      const j = r ? await r.json().catch(() => ({})) : {};
      if (quiet) return '';
      if (failed) throw failed;
      if (r && !r.ok) throw new Error(j.error || 'Listening failed');
      return String(j.text || text || '').trim();
    } finally {
      state.ending = false; state.heard = ''; emit();
    }
  }

  window.PV = {
    init, enabled, micAllowed, configure, settings, spoken, speak, prefetch, hush, onIdle, listen, busySpeaking,
    stop: () => rec?.stop(), cancel: () => rec?.cancel(),
    get info() { return info; },
    get state() { return { ...state }; },
    get listening() { return !!rec || !!pending; },
    onChange: (f) => listeners.add(f),
  };
})();
