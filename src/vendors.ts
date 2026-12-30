// Multi-vendor LLM client with automatic failover.
//
// Primary vendor: OpenRouter (supports up to 3 fallback models inside a single request).
// Secondary vendor (optional): any OpenAI-compatible chat completions endpoint (OpenAI, Groq,
// Together, Fireworks, etc.). When the primary vendor fails (network error, 429, 5xx, empty output),
// the proxy automatically fails over to the next configured vendor.

export const DEFAULT_TEXT_MODELS =
  'google/gemma-3-27b-it:free,meta-llama/llama-3.3-70b-instruct:free';
export const DEFAULT_VISION_MODELS =
  'google/gemma-3-27b-it:free,qwen/qwen2.5-vl-72b-instruct:free';
export const DEFAULT_FALLBACK_BASE_URL = 'https://api.openai.com/v1/chat/completions';
export const DEFAULT_FALLBACK_MODEL = 'gpt-4o-mini';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

export function parseModels(value: string | undefined, fallback: string): string[] {
  const raw = value && value.trim() ? value : fallback;
  const list = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.slice(0, 3); // OpenRouter accepts up to 3 fallback models per request
}

export interface VendorResult {
  content: string;
  model: string;
  vendor: string;
  inputTokens: number;
  outputTokens: number;
  attempts?: number;
}

export interface ChatInput {
  mode: 'text' | 'vision';
  models: string[];
  system: string;
  user: string | unknown[];
  temperature: number;
  maxOutputTokens: number;
}

export interface VendorProvider {
  name: string;
  invoke: (input: ChatInput, fetchImpl: typeof fetch) => Promise<VendorResult>;
}

export interface ProviderEnv {
  OPENROUTER_API_KEY?: string;
  FALLBACK_API_KEY?: string;
  FALLBACK_BASE_URL?: string;
  FALLBACK_TEXT_MODEL?: string;
  FALLBACK_VISION_MODEL?: string;
  APP_REFERER?: string;
  APP_TITLE?: string;
}

export type ChatFn = (input: ChatInput, env: ProviderEnv) => Promise<VendorResult>;

interface OpenAIChatResponse {
  model?: string;
  choices?: Array<{ message?: { content?: string } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export function createOpenRouterProvider(opts: {
  apiKey: string;
  referer?: string;
  title?: string;
}): VendorProvider {
  return {
    name: 'openrouter',
    async invoke(input, fetchImpl) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opts.apiKey}`,
        'X-Title': opts.title || 'cf-worker-ai-proxy',
      };
      if (opts.referer) headers['HTTP-Referer'] = opts.referer;

      const resp = await fetchImpl(OPENROUTER_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          models: input.models,
          messages: [
            { role: 'system', content: input.system },
            { role: 'user', content: input.user },
          ],
          temperature: input.temperature,
          max_tokens: input.maxOutputTokens,
          response_format: { type: 'json_object' },
        }),
      });
      if (!resp.ok) {
        throw new Error(`openrouter_${resp.status}: ${(await resp.text()).slice(0, 300)}`);
      }
      const json = (await resp.json()) as OpenAIChatResponse;
      const content = json.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || content.length === 0) {
        throw new Error('openrouter_empty_content');
      }
      return {
        content,
        model: json.model ?? input.models[0] ?? 'unknown',
        vendor: 'openrouter',
        inputTokens: Number(json.usage?.prompt_tokens ?? 0),
        outputTokens: Number(json.usage?.completion_tokens ?? 0),
      };
    },
  };
}

export function createOpenAICompatibleProvider(opts: {
  name?: string;
  apiKey: string;
  baseUrl: string;
  model: string;
}): VendorProvider {
  const vendorName = opts.name ?? 'openai-compatible';
  return {
    name: vendorName,
    async invoke(input, fetchImpl) {
      const resp = await fetchImpl(opts.baseUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${opts.apiKey}`,
        },
        body: JSON.stringify({
          model: opts.model,
          messages: [
            { role: 'system', content: input.system },
            { role: 'user', content: input.user },
          ],
          temperature: input.temperature,
          max_tokens: input.maxOutputTokens,
          response_format: { type: 'json_object' },
        }),
      });
      if (!resp.ok) {
        throw new Error(`${vendorName}_${resp.status}: ${(await resp.text()).slice(0, 300)}`);
      }
      const json = (await resp.json()) as OpenAIChatResponse;
      const content = json.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || content.length === 0) {
        throw new Error(`${vendorName}_empty_content`);
      }
      return {
        content,
        model: json.model ?? opts.model,
        vendor: vendorName,
        inputTokens: Number(json.usage?.prompt_tokens ?? 0),
        outputTokens: Number(json.usage?.completion_tokens ?? 0),
      };
    },
  };
}

export function buildProviders(env: ProviderEnv, mode: 'text' | 'vision'): VendorProvider[] {
  const providers: VendorProvider[] = [];
  if (env.OPENROUTER_API_KEY?.trim()) {
    providers.push(
      createOpenRouterProvider({
        apiKey: env.OPENROUTER_API_KEY.trim(),
        referer: env.APP_REFERER?.trim() || undefined,
        title: env.APP_TITLE?.trim() || 'cf-worker-ai-proxy',
      }),
    );
  }
  if (env.FALLBACK_API_KEY?.trim()) {
    const model =
      mode === 'vision'
        ? env.FALLBACK_VISION_MODEL?.trim() || DEFAULT_FALLBACK_MODEL
        : env.FALLBACK_TEXT_MODEL?.trim() || DEFAULT_FALLBACK_MODEL;
    providers.push(
      createOpenAICompatibleProvider({
        name: 'fallback',
        apiKey: env.FALLBACK_API_KEY.trim(),
        baseUrl: env.FALLBACK_BASE_URL?.trim() || DEFAULT_FALLBACK_BASE_URL,
        model,
      }),
    );
  }
  return providers;
}

export async function callWithFailover(
  input: ChatInput,
  providers: readonly VendorProvider[],
  fetchImpl: typeof fetch = fetch,
): Promise<VendorResult> {
  if (providers.length === 0) {
    throw new Error('no_llm_vendors_configured');
  }
  const failures: string[] = [];
  for (let i = 0; i < providers.length; i++) {
    const provider = providers[i]!;
    try {
      const result = await provider.invoke(input, fetchImpl);
      return { ...result, attempts: i + 1 };
    } catch (err) {
      failures.push(`${provider.name}: ${(err as Error).message ?? String(err)}`);
    }
  }
  throw new Error(`all_vendors_failed (${failures.join(' | ')})`);
}

export const callConfiguredVendors: ChatFn = (input, env) => {
  const providers = buildProviders(env, input.mode);
  return callWithFailover(input, providers);
};
