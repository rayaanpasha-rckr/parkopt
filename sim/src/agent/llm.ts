// OpenAI client: one JSON-mode chat completion per agent decision. No dependencies.
//   OPENAI_API_KEY     required
//   OPENAI_MODEL       default gpt-6-luna (cheapest non-deprecated OpenAI text model: $0.10 in / $0.01 cached / $0.50 out per 1M)
//   OPENAI_REASONING   reasoning effort for gpt-5 / o-series models: minimal | low | medium | high (default low)
//   OPENAI_BASE_URL    default https://api.openai.com/v1 (any OpenAI-compatible endpoint works)
//
// Token use: the system prompt is static, so OpenAI's automatic prompt caching serves it at a discount
// on every step after the first; only the small, compact case context changes.

export interface LlmConfig {
  baseUrl: string;
  apiKey: string | undefined;
  model: string;
  reasoning: string;
  local: boolean;
}

export interface Usage {
  prompt: number;
  cached: number;
  completion: number;
}

export interface JsonResult {
  json: Record<string, unknown> | null;
  text: string;
  usage: Usage;
  model: string;
}

export function llmConfig(): LlmConfig {
  const baseUrl = (process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/$/, '');
  const local = /\/\/(localhost|127\.0\.0\.1)[:/]/.test(baseUrl);
  return {
    baseUrl,
    apiKey: process.env.OPENAI_API_KEY,
    model: process.env.OPENAI_MODEL ?? 'gpt-6-luna',
    reasoning: process.env.OPENAI_REASONING ?? 'low',
    local,
  };
}

const isReasoningModel = (m: string) => /^(gpt-[56]|o\d)/.test(m);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * One call that must answer with a JSON object. Retries on rate limits, timeouts and 5xx;
 * returns json=null if the model's answer was not valid JSON (the caller decides what to do).
 */
export async function chatJson(cfg: LlmConfig, req: { system: string; user: string; maxTokens?: number }): Promise<JsonResult> {
  if (!cfg.apiKey && !cfg.local) throw new Error('No OpenAI API key. Put OPENAI_API_KEY=... in sim/.env.');
  const reasoning = isReasoningModel(cfg.model);
  const body: Record<string, unknown> = {
    model: cfg.model,
    messages: [
      { role: reasoning ? 'developer' : 'system', content: req.system },
      { role: 'user', content: req.user },
    ],
    response_format: { type: 'json_object' },
    // Reasoning tokens count against this limit, so reasoning models need headroom.
    max_completion_tokens: (req.maxTokens ?? 700) + (reasoning ? 4000 : 0),
  };
  if (reasoning) body.reasoning_effort = cfg.reasoning;
  else body.temperature = 0;
  if (cfg.baseUrl.includes('api.openai.com')) body.prompt_cache_key = 'parkoptimal-agent';

  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}) },
        body: JSON.stringify(body),
        signal: cfg.local ? undefined : AbortSignal.timeout(90_000),
      });
    } catch (e) {
      if (attempt >= 3) throw new Error(`OpenAI request failed: ${(e as Error).message}`);
      await sleep(1500 * (attempt + 1));
      continue;
    }
    const text = await res.text();
    if (res.ok) {
      const j = JSON.parse(text) as {
        choices: { message: { content: string | null; refusal?: string | null }; finish_reason: string }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
        model: string;
      };
      const c = j.choices[0];
      const content = c.message.content ?? c.message.refusal ?? '';
      const usage = { prompt: j.usage?.prompt_tokens ?? 0, cached: j.usage?.prompt_tokens_details?.cached_tokens ?? 0, completion: j.usage?.completion_tokens ?? 0 };
      let json: Record<string, unknown> | null = null;
      try {
        const v = JSON.parse(content);
        if (v && typeof v === 'object' && !Array.isArray(v)) json = v;
      } catch { /* invalid JSON: caller retries with a note */ }
      return { json, text: content, usage, model: j.model ?? cfg.model };
    }
    // Model doesn't take reasoning_effort (non-reasoning model) or temperature (reasoning model): swap once and retry.
    if (res.status === 400 && /reasoning_effort|reasoning\.effort/i.test(text) && 'reasoning_effort' in body && attempt < 4) {
      delete body.reasoning_effort;
      continue;
    }
    if (res.status === 400 && /temperature/i.test(text) && 'temperature' in body && attempt < 4) {
      delete body.temperature;
      continue;
    }
    const retryable = res.status === 429 || res.status >= 500;
    if (/insufficient_quota/.test(text)) throw new Error('OpenAI quota exhausted for this API key (insufficient_quota).');
    if (!retryable || attempt >= 4) throw new Error(`OpenAI HTTP ${res.status}: ${text.slice(0, 300)}`);
    const after = Number(res.headers.get('retry-after'));
    await sleep(Number.isFinite(after) && after > 0 ? after * 1000 : 2000 * (attempt + 1));
  }
}
