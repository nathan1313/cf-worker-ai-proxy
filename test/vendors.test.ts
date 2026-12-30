import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TEXT_MODELS,
  buildProviders,
  callWithFailover,
  createOpenAICompatibleProvider,
  createOpenRouterProvider,
  parseModels,
  type ChatInput,
} from '../src/vendors.ts';

const SAMPLE_INPUT: ChatInput = {
  mode: 'text',
  models: ['primary/model-a', 'primary/model-b'],
  system: 'Return JSON.',
  user: 'Classify this.',
  temperature: 0,
  maxOutputTokens: 200,
};

describe('parseModels', () => {
  it('parses comma-separated lists, caps at 3, and falls back on blank input', () => {
    expect(parseModels(undefined, DEFAULT_TEXT_MODELS)).toHaveLength(2);
    expect(parseModels('a, b , c, d', 'z')).toEqual(['a', 'b', 'c']);
    expect(parseModels('   ', 'fallback/model')).toEqual(['fallback/model']);
  });
});

describe('multi-vendor failover', () => {
  it('uses OpenRouter primary when healthy and passes fallback models array', async () => {
    let seenBody: Record<string, unknown> = {};
    const mockFetch: typeof fetch = async (_url, init) => {
      seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          model: 'primary/model-a',
          choices: [{ message: { content: '{"category":"billing"}' } }],
          usage: { prompt_tokens: 15, completion_tokens: 9 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const providers = [
      createOpenRouterProvider({ apiKey: 'or-key', title: 'cf-worker-ai-proxy' }),
      createOpenAICompatibleProvider({
        name: 'fallback',
        apiKey: 'fb-key',
        baseUrl: 'https://api.openai.com/v1/chat/completions',
        model: 'gpt-4o-mini',
      }),
    ];

    const res = await callWithFailover(SAMPLE_INPUT, providers, mockFetch);
    expect(res.vendor).toBe('openrouter');
    expect(res.model).toBe('primary/model-a');
    expect(res.attempts).toBe(1);
    expect(seenBody['models']).toEqual(['primary/model-a', 'primary/model-b']);
  });

  it('automatically fails over to the secondary vendor when the primary returns 503 or 429', async () => {
    const calledUrls: string[] = [];
    const mockFetch: typeof fetch = async (url) => {
      const target = String(url);
      calledUrls.push(target);
      if (target.includes('openrouter.ai')) {
        return new Response('rate limit exceeded', { status: 429 });
      }
      return new Response(
        JSON.stringify({
          model: 'gpt-4o-mini',
          choices: [{ message: { content: '{"category":"billing"}' } }],
          usage: { prompt_tokens: 20, completion_tokens: 11 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const providers = buildProviders(
      {
        OPENROUTER_API_KEY: 'or-key',
        FALLBACK_API_KEY: 'fb-key',
        FALLBACK_BASE_URL: 'https://fallback.example.test/v1/chat/completions',
        FALLBACK_TEXT_MODEL: 'gpt-4o-mini',
      },
      'text',
    );

    const res = await callWithFailover(SAMPLE_INPUT, providers, mockFetch);
    expect(calledUrls).toEqual([
      'https://openrouter.ai/api/v1/chat/completions',
      'https://fallback.example.test/v1/chat/completions',
    ]);
    expect(res.vendor).toBe('fallback');
    expect(res.model).toBe('gpt-4o-mini');
    expect(res.attempts).toBe(2);
  });

  it('aggregates errors when all configured vendors fail', async () => {
    const failingFetch: typeof fetch = async () => new Response('upstream error', { status: 503 });
    const providers = buildProviders(
      {
        OPENROUTER_API_KEY: 'or-key',
        FALLBACK_API_KEY: 'fb-key',
      },
      'text',
    );

    await expect(callWithFailover(SAMPLE_INPUT, providers, failingFetch)).rejects.toThrow(
      /all_vendors_failed.*openrouter_503.*fallback_503/,
    );
  });

  it('throws cleanly when no vendors are configured', async () => {
    await expect(callWithFailover(SAMPLE_INPUT, [])).rejects.toThrow('no_llm_vendors_configured');
  });
});
