import http from 'node:http';
import https from 'node:https';

// Minimal client for any OpenAI-compatible chat-completions endpoint (Groq, Ollama, OpenRouter, vLLM...).
// Switch provider with env vars only:
//   LLM_BASE_URL  default https://api.groq.com/openai/v1   (Ollama: http://localhost:11434/v1)
//   LLM_API_KEY   or GROQ_API_KEY                           (Ollama: not needed)
//   LLM_MODEL     one model, or a comma-separated list to rotate through.
//                 Groq's free limits are per model (8K tokens/min each), so rotating multiplies capacity.

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ToolDef {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface LlmConfig {
  baseUrl: string;
  apiKey: string | undefined;
  models: string[];
  model: string; // display name: the list joined
  local: boolean; // model runs on this machine (Ollama etc.): no rate limits, slow, no timeouts
}

const GROQ_DEFAULT = ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'];
const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';
// Free-tier limits are per model, so rotating between two multiplies capacity.
// Checked 2026-11-26: 2.5 models are closed to new users; 3.8-flash is stronger but kept timing out, so lite goes first.
const GEMINI_DEFAULT = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];

export function llmConfig(): LlmConfig {
  // GEMINI_API_KEY alone selects Gemini; an explicit LLM_BASE_URL always wins.
  const defaultUrl = process.env.GEMINI_API_KEY ? GEMINI_URL : 'https://api.groq.com/openai/v1';
  const baseUrl = (process.env.LLM_BASE_URL ?? defaultUrl).replace(/\/$/, '');
  const isGemini = baseUrl.includes('generativelanguage.googleapis.com');
  const models = process.env.LLM_MODEL
    ? process.env.LLM_MODEL.split(',').map((m) => m.trim()).filter(Boolean)
    : baseUrl.includes('groq.com') ? GROQ_DEFAULT : isGemini ? GEMINI_DEFAULT : ['qwen3:8b'];
  const local = /\/\/(localhost|127\.0\.0\.1)[:/]/.test(baseUrl);
  const apiKey = local ? undefined : process.env.LLM_API_KEY ?? (isGemini ? process.env.GEMINI_API_KEY : process.env.GROQ_API_KEY);
  return { baseUrl, apiKey, models, model: models.join(', '), local };
}

/**
 * POST without client timeouts. Node's fetch gives up after 5 minutes of waiting for response headers,
 * and a CPU-only local model can take longer than that to read a long prompt.
 */
function postJson(url: string, headers: Record<string, string>, body: string, timeoutMs = 0): Promise<{ status: number; ok: boolean; headers: { get(k: string): string | null }; text: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(body) } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        resolve({
          status, ok: status >= 200 && status < 300, text,
          headers: { get: (k) => { const v = res.headers[k.toLowerCase()]; return v === undefined ? null : Array.isArray(v) ? v[0] : v; } },
        });
      });
    });
    // Remote APIs can hold an overloaded request open for minutes; give up and let the caller switch model.
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`TIMEOUT after ${timeoutMs / 1000}s`)));
    req.on('error', (e) => reject(e.message.startsWith('TIMEOUT') ? e : new Error(`Cannot reach ${u.origin}: ${e.message}${u.hostname === 'localhost' ? ' (is Ollama running?)' : ''}`)));
    req.end(body);
  });
}

export interface ChatResult {
  message: { content: string | null; tool_calls?: ToolCall[] };
  finishReason: string;
  usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
  model: string;
}

// ---------------------------------------------------------------- rate-limit bookkeeping per model

interface ModelState {
  remainingTokens: number | null; // from x-ratelimit-remaining-tokens
  tokensResetAt: number; // when the per-minute token budget refills
  blockedUntil: number; // after a 429
}
const state = new Map<string, ModelState>();
const st = (m: string) => state.get(m) ?? (state.set(m, { remainingTokens: null, tokensResetAt: 0, blockedUntil: 0 }), state.get(m)!);

/** Parses Groq durations like "21.8s", "8m38.4s", "577ms", "1h2m". */
function durMs(s: string | null): number | null {
  if (!s) return null;
  let total = 0;
  let matched = false;
  for (const [, n, u] of s.matchAll(/([\d.]+)(ms|h|m|s)/g)) {
    matched = true;
    total += Number(n) * (u === 'ms' ? 1 : u === 's' ? 1000 : u === 'm' ? 60_000 : 3_600_000);
  }
  return matched ? total : Number.isFinite(Number(s)) ? Number(s) * 1000 : null;
}

function record(model: string, h: Headers): void {
  const s = st(model);
  const rem = h.get('x-ratelimit-remaining-tokens');
  if (rem !== null) s.remainingTokens = Number(rem);
  const reset = durMs(h.get('x-ratelimit-reset-tokens'));
  if (reset !== null) s.tokensResetAt = Date.now() + reset;
}

/** Rough token estimate for a request (about 3.5 characters per token for JSON-heavy prompts). */
const estimate = (payload: unknown) => Math.ceil(JSON.stringify(payload).length / 3.5) + 600;

/** Picks the model that can take this request soonest. Returns [model, msToWait]. */
function pick(models: string[], need: number): [string, number] {
  const now = Date.now();
  let best: [string, number] = [models[0], Infinity];
  for (const m of models) {
    const s = st(m);
    let ready = Math.max(0, s.blockedUntil - now);
    const budgetKnown = s.remainingTokens !== null && s.tokensResetAt > now;
    if (budgetKnown && s.remainingTokens! < need) ready = Math.max(ready, s.tokensResetAt - now);
    if (ready < best[1]) best = [m, ready];
  }
  return best;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function chat(
  cfg: LlmConfig,
  body: { messages: ChatMessage[]; tools?: ToolDef[]; json?: boolean },
): Promise<ChatResult> {
  if (!cfg.apiKey && !cfg.baseUrl.includes('localhost') && !cfg.baseUrl.includes('127.0.0.1')) {
    throw new Error('No API key. Put GEMINI_API_KEY=... or GROQ_API_KEY=... in sim/.env (or set LLM_API_KEY).');
  }
  const base: Record<string, unknown> = { messages: body.messages, temperature: 0 };
  if (body.tools?.length) {
    base.tools = body.tools;
    base.tool_choice = 'auto';
  }
  if (body.json) base.response_format = { type: 'json_object' };
  const need = estimate(base);
  if (need > 7500 && cfg.baseUrl.includes('groq.com')) {
    process.stderr.write(`  [llm] request is ~${need} tokens, close to Groq's free 8K/min limit\n`);
  }

  let failures = 0;
  for (;;) {
    const [model, wait] = pick(cfg.models, need);
    if (wait > 0) {
      if (wait > 5 * 60_000) throw new Error(`All models are rate-limited for ${Math.round(wait / 60_000)} more minutes (daily limit?). Try later or upgrade the Groq plan.`);
      process.stderr.write(`  [llm] waiting ${Math.ceil(wait / 1000)}s for rate limit (${model})\n`);
      await sleep(wait);
    }
    let res;
    try {
      res = await postJson(
        `${cfg.baseUrl}/chat/completions`,
        { 'content-type': 'application/json', ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}) },
        JSON.stringify({ model, ...base }),
        cfg.local ? 0 : 60_000,
      );
    } catch (e) {
      if (!(e as Error).message.startsWith('TIMEOUT') || failures++ >= 4) throw e;
      st(model).blockedUntil = Date.now() + 120_000; // slow = overloaded; prefer another model for a while
      process.stderr.write(`  [llm] ${model} did not answer in 60s, ${cfg.models.length > 1 ? 'switching model' : 'retrying'}\n`);
      continue;
    }
    record(model, res.headers);
    if (res.ok) {
      const j = JSON.parse(res.text) as { choices: { message: ChatResult['message']; finish_reason: string }[]; usage?: ChatResult['usage'] };
      return { message: j.choices[0].message, finishReason: j.choices[0].finish_reason, usage: j.usage, model };
    }
    const text = res.text;
    if (res.status === 413 || /request too large|reduce your message size/i.test(text)) {
      throw new Error(`Request too large for ${model}'s limit (~${need} tokens). ${text.slice(0, 200)}`);
    }
    if (res.status === 429) {
      // Groq sends retry-after; Gemini puts "retryDelay": "33s" in the body.
      const retry = durMs(res.headers.get('retry-after')) ?? durMs(text.match(/"retryDelay"\s*:\s*"([^"]+)"/)?.[1] ?? null) ?? 20_000;
      if (/per.?day|PerDay/i.test(text)) throw new Error(`Daily free-tier quota used up for ${model}. ${text.slice(0, 200)}`);
      st(model).blockedUntil = Date.now() + retry;
      if (cfg.models.length > 1) process.stderr.write(`  [llm] ${model} rate-limited, switching model\n`);
      continue;
    }
    // Some models reject a tool schema or a malformed tool call: try the next model once.
    if (res.status === 400 && cfg.models.length > 1 && failures < cfg.models.length - 1) {
      failures++;
      st(model).blockedUntil = Date.now() + 60_000;
      process.stderr.write(`  [llm] ${model} returned 400 (${text.slice(0, 120)}), trying another model\n`);
      continue;
    }
    // Overloaded ("high demand") or retired model: park it and use another one if we have one.
    if ((res.status === 503 || res.status === 404) && cfg.models.some((m) => m !== model && st(m).blockedUntil <= Date.now())) {
      st(model).blockedUntil = Date.now() + (res.status === 404 ? 3_600_000 : 60_000);
      process.stderr.write(`  [llm] ${model} returned ${res.status}, switching model\n`);
      continue;
    }
    if (res.status >= 500 && failures++ < 4) {
      await sleep(2000 * failures);
      continue;
    }
    throw new Error(`LLM request failed (${model}): HTTP ${res.status} ${text.slice(0, 400)}`);
  }
}
