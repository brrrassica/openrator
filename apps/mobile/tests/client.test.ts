import { describe, expect, it, vi } from 'vitest';
import { OpenRouterClient } from '../src/core/client';
import { OpenRouterApiError, OpenRouterNetworkError } from '../src/core/errors';

interface FakeRes {
  status: number;
  headers: { get(name: string): string | null };
  json: () => Promise<unknown>;
}

function res(status: number, body: unknown, headers: Record<string, string> = {}): FakeRes {
  return {
    status,
    headers: { get: (name: string) => headers[name] ?? null },
    json: async () => body,
  };
}

function makeClient(
  handler: (input: string, init: Record<string, unknown> | undefined) => Promise<FakeRes>,
): {
  client: OpenRouterClient;
  calls: () => Array<{ input: string; init: Record<string, unknown> }>;
  maxInFlight: () => number;
} {
  const calls: Array<{ input: string; init: Record<string, unknown> }> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchFn = async (input: string, init?: Record<string, unknown>) => {
    calls.push({ input, init: init ?? {} });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      return await handler(input, init);
    } finally {
      inFlight--;
    }
  };
  const client = new OpenRouterClient({
    apiKey: 'sk-or-v1-test-key-0123456789abcdef',
    baseUrl: 'https://openrouter.ai/api/v1',
    fetchFn,
    maxRetries: 2,
  });
  return { client, calls: () => calls, maxInFlight: () => maxInFlight };
}

describe('OpenRouterClient', () => {
  it('GET /key: sends Bearer auth, parses snake_case + normalizes quota', async () => {
    const { client, calls, maxInFlight } = makeClient(async (input, init) => {
      const auth = (init?.headers as { Authorization?: string } | undefined)?.Authorization;
      expect(auth).toBe('Bearer sk-or-v1-test-key-0123456789abcdef');
      return res(200, {
        data: {
          label: 'homelab',
          is_management_key: false,
          limit: 4,
          limit_remaining: 3.2,
          limit_reset: 'daily',
          usage: 0.8,
          usage_daily: 0.2,
          usage_weekly: 0.5,
          usage_monthly: 1.7,
          byok_usage: 0.1,
          byok_usage_daily: 0,
          byok_usage_weekly: 0.1,
          byok_usage_monthly: 0.1,
          is_free_tier: false,
          expires_at: null,
          free_model_daily_requests: { used: 0, limit: 1000, remaining: 1000 },
        },
      });
    });
    const key = await client.getKeyStatus();
    expect(calls()).toHaveLength(1);
    expect(key.label).toBe('homelab');
    expect(key.isManagementKey).toBe(false);
    expect(key.limitReset).toBe('daily');
    expect(key.freeModelDailyRequests).toEqual({ used: 0, limit: 1000, remaining: 1000 });
    expect(maxInFlight()).toBeLessThanOrEqual(1);
  });

  it('GET /credits: maps total_credits/total_usage', async () => {
    const { client } = makeClient(async () =>
      res(200, { data: { total_credits: 65, total_usage: 48.539975106 } }),
    );
    const c = await client.getCredits();
    expect(c.totalCredits).toBe(65);
    expect(c.totalUsage).toBeCloseTo(48.54, 2);
  });

  it('GET /providers: maps array payload with status_page_url null', async () => {
    const { client } = makeClient(async () =>
      res(200, {
        data: [
          {
            name: 'Ionstream',
            slug: 'ionstream',
            privacy_policy_url: 'https://example.test/p',
            terms_of_service_url: null,
            status_page_url: null,
            headquarters: 'US',
            datacenters: ['US'],
          },
        ],
      }),
    );
    const providers = await client.listProviders();
    expect(providers).toHaveLength(1);
    expect(providers[0].slug).toBe('ionstream');
    expect(providers[0].statusPageUrl).toBeNull();
  });

  it('GET /activity: provisional shape maps defensively', async () => {
    const { client, calls } = makeClient(async (input) => {
      expect(input).toContain('/activity');
      return res(200, {
        data: [
          { date: '2026-10-04', endpoint: 'deepseek:deepseek', requests: 3, spend_usd: 0.02, tokens: 1200 },
        ],
        total_count: 1,
      });
    });
    const page = await client.getActivity({ date: '2026-10-04' });
    expect(page.totalCount).toBe(1);
    expect(page.data[0].endpoint).toBe('deepseek:deepseek');
    expect(page.data[0].requests).toBe(3);
  });

  it('getActivity treats a genuinely absent 2xx body as an empty page', async () => {
    // 204 / zero content-length = no body at all; still normalized to {}.
    const { client } = makeClient(async () => ({
      status: 204,
      headers: { get: () => '0' },
      json: async () => {
        throw new Error('no body');
      },
    }));
    await expect(client.getActivity({ date: '2026-10-04' })).resolves.toEqual({
      data: [],
      totalCount: undefined,
      links: undefined,
    });
    await expect(client.getActivityAll()).resolves.toEqual({
      data: [],
      totalCount: undefined,
      links: { next: null },
    });
  });

  it('getActivity rejects a 200 whose body cannot be parsed instead of faking an empty page', async () => {
    // Truncated JSON / HTML proxy page served with status 200: must surface,
    // not render as a plausible zeroed snapshot (issue #96).
    const { client } = makeClient(async () => ({
      status: 200,
      headers: { get: () => null },
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON');
      },
    }));
    await expect(client.getActivity({ date: '2026-10-04' })).rejects.toThrow(
      'Unexpected token < in JSON',
    );
  });

  it('listModelsUser treats a 2xx without a JSON body as an empty page', async () => {
    const { client } = makeClient(async () => ({
      status: 200,
      headers: { get: () => null },
      json: async () => undefined,
    }));
    await expect(client.listModelsUser()).resolves.toEqual({ models: [], next: null });
  });

  it('getKeyStatus defaults required fields when /key has no JSON body', async () => {
    const { client } = makeClient(async () => ({
      status: 200,
      headers: { get: () => null },
      json: async () => undefined,
    }));
    const key = await client.getKeyStatus();
    expect(key).toMatchObject({
      label: '',
      isManagementKey: false,
      isProvisioningKey: false,
      limit: 0,
      limitReset: null,
      limitRemaining: 0,
      includeByokInLimit: false,
      usage: 0,
      usageDaily: 0,
      usageWeekly: 0,
      usageMonthly: 0,
      byokUsage: 0,
      byokUsageDaily: 0,
      byokUsageWeekly: 0,
      byokUsageMonthly: 0,
      isFreeTier: false,
      expiresAt: null,
      freeModelDailyRequests: { used: 0, limit: 0, remaining: 0 },
    });
  });

  it('upsertPreset: POSTs chat-completions body with empty messages (cost-free contract)', async () => {
    const { client, calls } = makeClient(async (input, init) => {
      expect(input).toContain('/presets/my-policy/chat/completions');
      const body = JSON.parse(String(init?.body));
      expect(body.messages).toEqual([]);
      expect(body.provider.ignore).toContain('moonshotai');
      return res(200, {
        data: {
          id: 'p1',
          slug: 'my-policy',
          name: 'my-policy',
          description: null,
          status: 'active',
          designated_version_id: 'v1',
          created_at: '2026-10-05T00:00:00Z',
          updated_at: '2026-10-05T00:00:00Z',
          designated_version: { id: 'v1', preset_id: 'p1', version: 1, system_prompt: null, config: {} },
        },
      });
    });
    const preset = await client.upsertPreset('my-policy', {
      model: 'openai/gpt-4o-mini',
      provider: { ignore: ['moonshotai'] },
    });
    expect(preset.slug).toBe('my-policy');
    expect(calls()).toHaveLength(1);
  });

  it('upsertPreset: tolerates a 2xx response with a missing data envelope', async () => {
    const { client } = makeClient(async () => res(200, {}));
    await expect(client.upsertPreset('my-policy', { model: 'openai/gpt-4o-mini' })).resolves.toEqual({});
  });

  it('does not retry POST createAdminKey on a 5xx (ambiguous write outcome)', async () => {
    let attempts = 0;
    const { client, calls } = makeClient(async () => {
      attempts++;
      return res(503, { error: { message: 'Unavailable', code: 503 } });
    });
    await expect(client.createAdminKey({ label: 'orphan' })).rejects.toBeInstanceOf(
      OpenRouterApiError,
    );
    expect(attempts).toBe(1);
    expect(calls()).toHaveLength(1);
  });

  it('does not retry preset upsert on a network error', async () => {
    let attempts = 0;
    const { client, calls } = makeClient(async () => {
      attempts++;
      throw new Error('Network request failed');
    });
    await expect(
      client.upsertPreset('my-policy', { model: 'openai/gpt-4o-mini' }),
    ).rejects.toThrow('Network request failed');
    expect(attempts).toBe(1);
    expect(calls()).toHaveLength(1);
  });

  it('does not retry DELETE admin key on a 5xx', async () => {
    let attempts = 0;
    const { client, calls } = makeClient(async () => {
      attempts++;
      return res(500, { error: { message: 'Server error', code: 500 } });
    });
    await expect(client.deleteAdminKey('sk-or-v1-abc')).rejects.toBeInstanceOf(
      OpenRouterApiError,
    );
    expect(attempts).toBe(1);
    expect(calls()).toHaveLength(1);
  });

  it('retries 429 (honoring Retry-After) then succeeds', async () => {
    let attempts = 0;
    const { client, calls } = makeClient(async () => {
      attempts++;
      if (attempts === 1) return res(429, { error: { message: 'Rate limited', code: 429 } }, { 'Retry-After': '1' });
      return res(200, { data: { total_credits: 1, total_usage: 0 } });
    });
    const startedAt = Date.now();
    const credits = await client.getCredits();
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(900);
    expect(credits.totalCredits).toBe(1);
    expect(calls()).toHaveLength(2);
  });

  it('does NOT retry 401 (auth is not transient)', async () => {
    let attempts = 0;
    const { client, calls } = makeClient(async () => {
      attempts++;
      return res(401, { error: { message: 'Invalid API key', code: 401 } });
    });
    await expect(client.getCredits()).rejects.toBeInstanceOf(OpenRouterApiError);
    expect(attempts).toBe(1);
    expect(calls()).toHaveLength(1);
  });

  it('retries network errors, then succeeds', async () => {
    let attempts = 0;
    const { client, calls } = makeClient(async () => {
      attempts++;
      if (attempts === 1) throw new Error('Network request failed');
      return res(200, { data: { total_credits: 2, total_usage: 0 } });
    });
    const credits = await client.getCredits();
    expect(credits.totalCredits).toBe(2);
    expect(calls()).toHaveLength(2);
  });

  it('aborts a hung request after timeoutMs and drains the single-flight queue', async () => {
    let calls = 0;
    const client = new OpenRouterClient({
      apiKey: 'sk-or-v1-test-key-0123456789abcdef',
      baseUrl: 'https://openrouter.ai/api/v1',
      timeoutMs: 20,
      maxRetries: 0,
      fetchFn: async () => {
        calls++;
        if (calls === 1) return new Promise<never>(() => {});
        return res(200, { data: { total_credits: 5, total_usage: 1 } });
      },
    });
    await expect(client.getCredits()).rejects.toBeInstanceOf(OpenRouterNetworkError);
    expect(calls).toBe(1);
    // the queue drained: a subsequent call still runs
    const credits = await client.getCredits();
    expect(credits.totalCredits).toBe(5);
    expect(calls).toBe(2);
  });

  it('does not leak an unhandled rejection when a timed-out fetch later aborts (issue #55)', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      let calls = 0;
      const client = new OpenRouterClient({
        apiKey: 'sk-or-v1-test-key-0123456789abcdef',
        baseUrl: 'https://openrouter.ai/api/v1',
        timeoutMs: 10,
        maxRetries: 2,
        fetchFn: async (_input, init) => {
          calls++;
          // simulate a real fetch: rejects with AbortError once aborted
          const signal = (init as { signal?: AbortSignal } | undefined)?.signal;
          return new Promise<never>((_, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('AbortError')));
          });
        },
      });
      await expect(client.getCredits()).rejects.toBeInstanceOf(OpenRouterNetworkError);
      expect(calls).toBe(3); // every retry attempt idempotently timed out
      // yield so any losing-side rejection would surface
      await new Promise((r) => setTimeout(r, 50));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('getActivityAll follows links.next across pages', async () => {
    const { client, calls } = makeClient(async (input) => {
      if (input.includes('cursor=page2')) {
        return res(200, {
          data: [{ date: '2026-10-05', endpoint: 'b', requests: 2, spend_usd: 0.2, tokens: 20 }],
          total_count: 2,
          links: { next: null },
        });
      }
      return res(200, {
        data: [{ date: '2026-10-04', endpoint: 'a', requests: 1, spend_usd: 0.1, tokens: 10 }],
        total_count: 2,
        links: { next: 'page2' },
      });
    });
    const page = await client.getActivityAll();
    expect(page.data).toHaveLength(2);
    expect(page.data.map((r) => r.endpoint)).toEqual(['a', 'b']);
    expect(calls()).toHaveLength(2);
  });

  it('listModelsUser follows links.next across 3 pages', async () => {
    const P1 = 'https://openrouter.ai/api/v1/models/user?cursor=p1';
    const P2 = 'https://openrouter.ai/api/v1/models/user?cursor=p2';
    const { client, calls } = makeClient(async (input) => {
      if (input === P2) return res(200, { data: [{ id: 'm3' }], total_count: 3, links: { next: null } });
      if (input === P1) return res(200, { data: [{ id: 'm2' }], total_count: 3, links: { next: P2 } });
      return res(200, { data: [{ id: 'm1' }], total_count: 3, links: { next: P1 } });
    });
    const { models } = await client.listModelsUser();
    expect(models.map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
    expect(calls()).toHaveLength(3);
  });

  it('listModelsUser does not follow an off-origin links.next', async () => {
    const { client, calls } = makeClient(async () =>
      res(200, {
        data: [{ id: 'm1' }],
        total_count: 2,
        links: { next: 'https://example.invalid/collect' },
      }),
    );
    const page = await client.listModelsUser();
    expect(page.models.map((m) => m.id)).toEqual(['m1']);
    expect(page.next).toBeNull();
    expect(calls()).toHaveLength(1);
    expect(calls().some((c) => c.input.includes('example.invalid'))).toBe(false);
  });

  it('tolerates a 2xx response with a missing data envelope (M5.4), except credits', async () => {
    const { client } = makeClient(async () => res(200, {}));
    const key = await client.getKeyStatus();
    expect(key.freeModelDailyRequests).toEqual({ used: 0, limit: 0, remaining: 0 });
    // /credits is the exception: an empty envelope must not become a
    // fabricated $0.00 balance that overwrites the cached balance as fresh.
    await expect(client.getCredits()).rejects.toBeInstanceOf(OpenRouterApiError);
    await expect(client.getPreset('p1')).resolves.toEqual({});
    await expect(client.listAdminKeys()).resolves.toEqual([]);
  });

  it('stops paginating when links.next cycles (bounded at 50 pages)', async () => {
    const { client, calls } = makeClient(async () =>
      res(200, {
        data: [{ date: '2026-10-04', endpoint: 'a' }],
        links: { next: 'loop' },
      }),
    );
    const page = await client.getActivityAll();
    expect(page.data).toHaveLength(50);
    expect(calls()).toHaveLength(50);
  });

  it('serializes concurrent calls (single-flight per key)', async () => {
    let maxConcurrent = 0;
    let concurrent = 0;
    const gate = new Promise<void>((resolve) => setTimeout(resolve, 30));
    const { client } = makeClient(async () => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await gate;
      concurrent--;
      return res(200, { data: { label: 'k', is_management_key: false, limit: 0, limit_remaining: 0, limit_reset: null, usage: 0, usage_daily: 0, usage_weekly: 0, usage_monthly: 0, byok_usage: 0, byok_usage_daily: 0, byok_usage_weekly: 0, byok_usage_monthly: 0, is_free_tier: false, expires_at: null, free_model_daily_requests: { used: 0, limit: 0, remaining: 0 } } });
    });
    await Promise.all([client.getKeyStatus(), client.getKeyStatus(), client.getKeyStatus()]);
    expect(maxConcurrent).toBe(1);
  });
});