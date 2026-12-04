// Voice for the chat page, on AWS only:
//   speech-to-text  Amazon Transcribe streaming: the browser streams mic audio while the caller talks and
//                   gets live text back, so it can tell a pause mid-sentence from the end of what they said.
//   text-to-speech  Amazon Polly, generative engine (most human-sounding), falling back to neural.
// Credentials come from the default AWS chain: env keys, ~/.aws, or the EC2 instance role.
// Voice is on when a region is set (AWS_REGION) and VOICE is not "off".

import { randomUUID } from 'node:crypto';
import { PollyClient, SynthesizeSpeechCommand, type Engine, type VoiceId } from '@aws-sdk/client-polly';
import { StartStreamTranscriptionCommand, TranscribeStreamingClient, type LanguageCode } from '@aws-sdk/client-transcribe-streaming';

/** The browser sends 16 kHz, 16-bit little-endian mono PCM. */
export const STT_SAMPLE_RATE = 16000;
const MAX_TTS_CHARS = 2900; // Polly's limit is 3000 characters
const STREAM_IDLE_MS = 20_000; // a listen with no audio for this long is closed
const STREAM_MAX_MS = 90_000;

/** Voices the caller can pick for Parky (Polly generative, en-US). */
export const VOICES = [
  { id: 'Ruth', label: 'Ruth', note: 'Warm and calm', gender: 'F' },
  { id: 'Danielle', label: 'Danielle', note: 'Bright and upbeat', gender: 'F' },
  { id: 'Matthew', label: 'Matthew', note: 'Relaxed and steady', gender: 'M' },
  { id: 'Stephen', label: 'Stephen', note: 'Friendly and clear', gender: 'M' },
] as const;
const ALLOWED = new Set<string>(['Ruth', 'Danielle', 'Matthew', 'Stephen', 'Joanna', 'Salli', 'Kenneth', 'Nate', 'Tiffany']);

export function voiceConfig() {
  const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? '';
  return {
    enabled: !!region && process.env.VOICE !== 'off',
    region,
    engine: (process.env.POLLY_ENGINE ?? 'generative') as Engine,
    agentVoice: process.env.POLLY_VOICE ?? 'Stephen',
    language: (process.env.TRANSCRIBE_LANGUAGE ?? 'en-US') as LanguageCode,
  };
}

let polly: PollyClient | null = null;
let transcribe: TranscribeStreamingClient | null = null;
const tooNew = new Set<string>(); // voices the generative engine refused: use neural for them

/** Words as mp3 in the given voice (any allowed Polly voice; defaults to Parky's). */
export async function synthesize(text: string, voice?: string): Promise<Uint8Array> {
  const cfg = voiceConfig();
  polly ??= new PollyClient({ region: cfg.region });
  const v = voice && ALLOWED.has(voice) ? voice : cfg.agentVoice;
  const run = async (engine: Engine) => {
    const r = await polly!.send(new SynthesizeSpeechCommand({ Text: text.slice(0, MAX_TTS_CHARS), OutputFormat: 'mp3', SampleRate: '24000', Engine: engine, VoiceId: v as VoiceId }));
    if (!r.AudioStream) throw new Error('Polly returned no audio.');
    return r.AudioStream.transformToByteArray();
  };
  if (cfg.engine !== 'generative' || tooNew.has(v)) return run(cfg.engine === 'generative' ? 'neural' : cfg.engine);
  try {
    return await run('generative');
  } catch (e) {
    if (!/engine|not supported|ValidationException/i.test(`${(e as Error).name} ${(e as Error).message}`)) throw e;
    tooNew.add(v);
    return run('neural');
  }
}

// ---------------------------------------------------------------- live listening (Transcribe streaming)

interface Listen {
  queue: Buffer[];
  wake: (() => void) | null;
  closed: boolean;
  finals: string[];
  partial: string;
  error: string | null;
  done: Promise<void>;
  lastAudio: number;
  timer: NodeJS.Timeout;
}
const listens = new Map<string, Listen>();

/** Segments joined as one utterance: a segment that continues a sentence ("...and" + "The gate") is not capitalised. */
function textOf(l: Listen): string {
  let out = '';
  for (const seg of [...l.finals, l.partial].filter(Boolean)) {
    if (!out) out = seg;
    else out += ` ${/[.?!]$/.test(out) || /^I\b/.test(seg) ? seg : seg.charAt(0).toLowerCase() + seg.slice(1)}`;
  }
  return out.trim();
}

/** Opens a Transcribe stream for one caller utterance. Feed it with listenAudio(), finish with listenEnd(). */
export function listenStart(): string {
  const cfg = voiceConfig();
  transcribe ??= new TranscribeStreamingClient({ region: cfg.region });
  const id = randomUUID();
  const l: Listen = {
    queue: [], wake: null, closed: false, finals: [], partial: '', error: null, done: Promise.resolve(), lastAudio: Date.now(),
    timer: setInterval(() => {
      if (Date.now() - l.lastAudio > STREAM_IDLE_MS) close(l);
    }, 5000),
  };
  setTimeout(() => close(l), STREAM_MAX_MS).unref();
  l.timer.unref();
  async function* audio() {
    for (;;) {
      const chunk = l.queue.shift();
      if (chunk) { yield { AudioEvent: { AudioChunk: chunk } }; continue; }
      if (l.closed) return;
      await new Promise<void>((r) => (l.wake = r));
    }
  }
  l.done = (async () => {
    try {
      const r = await transcribe!.send(new StartStreamTranscriptionCommand({
        LanguageCode: cfg.language,
        MediaEncoding: 'pcm',
        MediaSampleRateHertz: STT_SAMPLE_RATE,
        EnablePartialResultsStabilization: true,
        PartialResultsStability: 'medium',
        AudioStream: audio(),
      }));
      for await (const ev of r.TranscriptResultStream ?? []) {
        for (const res of ev.TranscriptEvent?.Transcript?.Results ?? []) {
          const t = res.Alternatives?.[0]?.Transcript?.trim() ?? '';
          if (res.IsPartial) l.partial = t;
          else { if (t) l.finals.push(t); l.partial = ''; }
        }
      }
    } catch (e) {
      l.error = (e as Error).message;
    } finally {
      clearInterval(l.timer);
    }
  })();
  listens.set(id, l);
  setTimeout(() => listens.delete(id), STREAM_MAX_MS + 30_000).unref();
  return id;
}

function close(l: Listen): void {
  l.closed = true;
  l.wake?.();
  l.wake = null;
}

/** More audio for an open listen. Returns the text heard so far (finished segments + the current guess). */
export function listenAudio(id: string, pcm: Buffer): { text: string; final: string; error: string | null } {
  const l = listens.get(id);
  if (!l) throw new Error('That recording has ended.');
  if (l.error) return { text: textOf(l), final: l.finals.join(' '), error: l.error };
  if (!l.closed && pcm.length) {
    l.queue.push(pcm);
    l.lastAudio = Date.now();
    l.wake?.();
    l.wake = null;
  }
  return { text: textOf(l), final: l.finals.join(' '), error: null };
}

/** Ends a listen: waits for Transcribe's last words and returns everything heard. */
export async function listenEnd(id: string): Promise<string> {
  const l = listens.get(id);
  if (!l) return '';
  close(l);
  await Promise.race([l.done, new Promise((r) => setTimeout(r, 6000))]);
  listens.delete(id);
  if (l.error && !textOf(l)) throw new Error(`Speech recognition failed: ${l.error}`);
  return textOf(l);
}
