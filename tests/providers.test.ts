import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { AnthropicApiProvider } from "../src/providers/anthropic-api.js";
import { ClaudeSubscriptionProvider, type QueryFn } from "../src/providers/claude-subscription.js";
import { completeWithFallback } from "../src/providers/fallback.js";
import { GeminiProvider } from "../src/providers/gemini.js";
import { agentCredentials, buildProviders } from "../src/providers/index.js";
import { OpenAiCompatibleProvider } from "../src/providers/openai-compatible.js";
import type { Provider } from "../src/providers/types.js";

const req = { system: "sys", user: "hello", maxTokens: 100 };

describe("AnthropicApiProvider", () => {
  it("appelle l'API Messages et calcule le coût", async () => {
    const f = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers["x-api-key"]).toBe("k");
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: "m", system: "sys", max_tokens: 100 });
      return new Response(JSON.stringify({ model: "m-1", content: [{ type: "text", text: "salut" }], usage: { input_tokens: 1000, output_tokens: 500 } }));
    });
    const p = new AnthropicApiProvider({ apiKey: "k", model: "m", pricePerMTok: { input: 3, output: 15 }, fetch: f as unknown as typeof fetch });
    const r = await p.complete(req);
    expect(r).toEqual({ text: "salut", model: "m-1", usage: { inputTokens: 1000, outputTokens: 500, costUsd: 0.0105 } });
  });

  it("coût null sans tarifs, erreur typée sur HTTP 4xx", async () => {
    const ok = new AnthropicApiProvider({ apiKey: "k", model: "m", fetch: (async () => new Response(JSON.stringify({ model: "m", content: [], usage: { input_tokens: 1, output_tokens: 1 } }))) as unknown as typeof fetch });
    expect((await ok.complete(req)).usage.costUsd).toBeNull();
    const ko = new AnthropicApiProvider({ apiKey: "k", model: "m", fetch: (async () => new Response("denied", { status: 401 })) as unknown as typeof fetch });
    await expect(ko.complete(req)).rejects.toThrow(/\[claude-api\] HTTP 401/);
  });
});

describe("ClaudeSubscriptionProvider", () => {
  const dir = `${process.env.TMPDIR ?? "/tmp"}/revuo-test-${randomBytes(4).toString("hex")}`;

  it("passe le jeton OAuth, désactive les outils et ne fuit aucun secret", async () => {
    process.env.MASTER_KEY = "secret-du-serveur";
    const queryFn = vi.fn<QueryFn>(() =>
      (async function* () {
        yield { type: "assistant" };
        yield { type: "result", subtype: "success", result: "ok", total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 }, modelUsage: { "claude-x": {} } };
      })(),
    );
    const p = new ClaudeSubscriptionProvider({ oauthToken: "tok", model: "m", workDir: dir, queryFn });
    const r = await p.complete(req);
    expect(r).toEqual({ text: "ok", model: "claude-x", usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01 } });
    const opts = queryFn.mock.calls[0]![0].options as { env: Record<string, string>; tools: string[]; maxTurns: number };
    expect(opts.tools).toEqual([]);
    expect(opts.maxTurns).toBe(1);
    expect(opts.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("tok");
    expect(JSON.stringify(opts.env)).not.toContain("secret-du-serveur");
    delete process.env.MASTER_KEY;
  });

  it("retient le modèle demandé et compte les jetons du cache (appel annexe à Haiku)", async () => {
    const queryFn: QueryFn = () =>
      (async function* () {
        yield {
          type: "result",
          subtype: "success",
          result: "ok",
          total_cost_usd: 0.56,
          usage: { input_tokens: 2, output_tokens: 900, cache_creation_input_tokens: 80_000, cache_read_input_tokens: 10_000 },
          modelUsage: {
            "claude-haiku-5-5": { inputTokens: 300, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
            "claude-sonnet-5-5": { inputTokens: 2, outputTokens: 900, cacheReadInputTokens: 10_000, cacheCreationInputTokens: 80_000 },
          },
        };
      })();
    const r = await new ClaudeSubscriptionProvider({ oauthToken: "t", model: "claude-sonnet-5-5", workDir: dir, queryFn }).complete(req);
    expect(r).toEqual({ text: "ok", model: "claude-sonnet-5-5", usage: { inputTokens: 90_302, outputTokens: 920, costUsd: 0.56 } });
  });

  it("lève une erreur si le SDK renvoie un échec ou rien", async () => {
    const mk = (msgs: unknown[]) => new ClaudeSubscriptionProvider({ oauthToken: "t", model: "m", workDir: dir, queryFn: () => (async function* () { for (const m of msgs) yield m; })() });
    await expect(mk([{ type: "result", subtype: "error_max_turns", is_error: true }]).complete(req)).rejects.toThrow(/échec/);
    await expect(mk([]).complete(req)).rejects.toThrow(/aucune réponse/);
  });
});

describe("repli entre fournisseurs", () => {
  const ok = (id: string): Provider => ({ id, complete: async () => ({ text: id, model: id, usage: { inputTokens: 1, outputTokens: 1, costUsd: null } }) });
  const ko = (id: string): Provider => ({ id, complete: async () => { throw new Error(`${id} down`); } });

  it("passe au suivant et rapporte les échecs", async () => {
    const r = await completeWithFallback([ko("a"), ok("b"), ok("c")], req);
    expect(r.providerId).toBe("b");
    expect(r.failures).toEqual([{ providerId: "a", message: "a down" }]);
  });
  it("échoue si tous échouent ou si la liste est vide", async () => {
    await expect(completeWithFallback([ko("a"), ko("b")], req)).rejects.toThrow(/a down.*b down/);
    await expect(completeWithFallback([], req)).rejects.toThrow(/Aucun fournisseur/);
  });
});

describe("buildProviders", () => {
  const base = { PUBLIC_URL: "https://x.example", MASTER_KEY: randomBytes(32).toString("base64") };
  it("respecte l'ordre et ignore les fournisseurs sans identifiants", () => {
    const env = loadEnv(base);
    const keys = { anthropicApiKey: "k", claudeOauthToken: "t" };
    expect(buildProviders(env, keys, ["claude-api", "claude-subscription", "mistral"]).map((p) => p.id)).toEqual(["claude-api", "claude-subscription"]);
    expect(buildProviders(env, { anthropicApiKey: "k" }, ["claude-subscription", "claude-api"]).map((p) => p.id)).toEqual(["claude-api"]);
    expect(buildProviders(env, {}, ["claude-api"])).toEqual([]);
    // Un identifiant hérité d'Object n'appelle rien.
    expect(buildProviders(env, keys, ["constructor", "__proto__", "claude-api"]).map((p) => p.id)).toEqual(["claude-api"]);
  });
  it("aucune clé n'est lue dans l'environnement", () => {
    const env = loadEnv({ ...base, ANTHROPIC_API_KEY: "k", CLAUDE_CODE_OAUTH_TOKEN: "t", MISTRAL_API_KEY: "m" });
    expect(buildProviders(env, {}, ["claude-api", "claude-subscription", "mistral"])).toEqual([]);
  });
});

type FetchMock = ReturnType<typeof vi.fn<(u: string | URL | Request, init?: RequestInit) => Promise<Response>>>;
const mockFetch = (body: unknown, status = 200): FetchMock =>
  vi.fn(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));
const sent = (f: FetchMock) => {
  const [url, init] = f.mock.calls[0]!;
  return { url: String(url), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) as Record<string, unknown> };
};

describe("OpenAiCompatibleProvider (PRV-04, PRV-06, PRV-07)", () => {
  const completion = { model: "mistral-large-2", choices: [{ message: { content: "réponse" }, finish_reason: "stop" }], usage: { prompt_tokens: 2000, completion_tokens: 1000 } };

  it("appelle /chat/completions avec la clé, le prompt système et calcule le coût", async () => {
    const f = mockFetch(completion);
    const p = new OpenAiCompatibleProvider({ id: "mistral", baseUrl: "https://api.mistral.ai/v1/", apiKey: "mk", model: "mistral-large-latest", pricePerMTok: { input: 2, output: 6 }, fetch: f as unknown as typeof fetch });
    const r = await p.complete(req);
    expect(r).toEqual({ text: "réponse", model: "mistral-large-2", usage: { inputTokens: 2000, outputTokens: 1000, costUsd: 0.01 } });
    const s = sent(f);
    expect(s.url).toBe("https://api.mistral.ai/v1/chat/completions");
    expect(s.headers.authorization).toBe("Bearer mk");
    expect(s.body).toEqual({ model: "mistral-large-latest", max_tokens: 100, messages: [{ role: "system", content: "sys" }, { role: "user", content: "hello" }] });
  });

  it("sans clé : aucun en-tête Authorization ; coût par défaut et champ max_completion_tokens", async () => {
    const f = mockFetch({ choices: [{ message: { content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] } }], usage: { prompt_tokens: 3, completion_tokens: 4 } });
    const p = new OpenAiCompatibleProvider({ id: "ollama", baseUrl: "http://gpu:11434/v1", model: "qwen", defaultCost: 0, maxTokensField: "max_completion_tokens", fetch: f as unknown as typeof fetch });
    expect(await p.complete(req)).toEqual({ text: "ab", model: "qwen", usage: { inputTokens: 3, outputTokens: 4, costUsd: 0 } });
    const s = sent(f);
    expect(s.headers.authorization).toBeUndefined();
    expect(s.body.max_completion_tokens).toBe(100);
    expect(s.body.max_tokens).toBeUndefined();
  });

  it("reprend le coût renvoyé par OpenRouter quand aucun tarif n'est fixé", async () => {
    const f = mockFetch({ ...completion, usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.0042 } });
    const p = new OpenAiCompatibleProvider({ id: "openrouter", baseUrl: "https://openrouter.ai/api/v1", apiKey: "k", model: "x/y", fetch: f as unknown as typeof fetch });
    expect((await p.complete(req)).usage.costUsd).toBe(0.0042);
  });

  it("erreurs typées : HTTP, réponse vide, non JSON, serveur injoignable", async () => {
    const mk = (f: unknown) => new OpenAiCompatibleProvider({ id: "vllm", baseUrl: "http://h/v1", model: "m", fetch: f as typeof fetch });
    await expect(mk(mockFetch("quota", 429)).complete(req)).rejects.toMatchObject({ providerId: "vllm", status: 429 });
    await expect(mk(mockFetch({ choices: [{ message: { content: "" }, finish_reason: "length" }] })).complete(req)).rejects.toThrow(/réponse vide \(finish_reason : length\)/);
    await expect(mk(mockFetch("<html>")).complete(req)).rejects.toThrow(/non JSON/);
    await expect(mk(async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) }); }).complete(req)).rejects.toThrow(/\[vllm\] injoignable \(ECONNREFUSED\)/);
    // Le message natif (qui peut contenir l'URL et ses identifiants) n'est jamais repris.
    const leak = mk(async () => { throw new TypeError("Request cannot be constructed from a URL that includes credentials: http://u:motdepasse@h/v1"); });
    await expect(leak.complete(req)).rejects.toThrow(/^\[vllm\] injoignable \(erreur réseau\)$/);
    await expect(mk(mockFetch({ choices: [{ message: { content: '{"summary":"début' }, finish_reason: "length" }] })).complete(req)).rejects.toThrow(/réponse tronquée/);
  });

  it("une annulation n'est pas transformée en erreur de fournisseur", async () => {
    const ac = new AbortController();
    ac.abort();
    const f = async () => { throw new DOMException("aborted", "AbortError"); };
    const p = new OpenAiCompatibleProvider({ id: "x", baseUrl: "http://h", model: "m", fetch: f as unknown as typeof fetch });
    await expect(p.complete({ ...req, signal: ac.signal })).rejects.toThrow(/aborted/);
  });
});

describe("GeminiProvider (PRV-05)", () => {
  it("appelle generateContent avec la clé en en-tête, ignore le raisonnement et compte ses jetons", async () => {
    const f = mockFetch({
      modelVersion: "gemini-2.5-flash-001",
      candidates: [{ content: { parts: [{ text: "pensée", thought: true }, { text: "ré" }, { text: "ponse" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 300 },
    });
    const p = new GeminiProvider({ apiKey: "gk", model: "gemini-2.5-flash", pricePerMTok: { input: 0.3, output: 2.5 }, fetch: f as unknown as typeof fetch });
    const r = await p.complete(req);
    expect(r).toEqual({ text: "réponse", model: "gemini-2.5-flash-001", usage: { inputTokens: 1000, outputTokens: 500, costUsd: 0.00155 } });
    const s = sent(f);
    expect(s.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent");
    expect(s.url).not.toContain("gk");
    expect(s.headers["x-goog-api-key"]).toBe("gk");
    expect(s.body).toEqual({
      systemInstruction: { parts: [{ text: "sys" }] },
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
      generationConfig: { maxOutputTokens: 100 },
    });
  });

  it("coût null sans tarifs ; erreurs HTTP, blocage et réponse vide", async () => {
    const mk = (body: unknown, status = 200) => new GeminiProvider({ apiKey: "k", model: "m", fetch: mockFetch(body, status) as unknown as typeof fetch });
    expect((await mk({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }).complete(req)).usage).toEqual({ inputTokens: 0, outputTokens: 0, costUsd: null });
    await expect(mk("RESOURCE_EXHAUSTED", 429).complete(req)).rejects.toThrow(/\[gemini\] HTTP 429/);
    await expect(mk({ promptFeedback: { blockReason: "SAFETY" } }).complete(req)).rejects.toThrow(/bloquée : SAFETY/);
    await expect(mk({ candidates: [{ content: { parts: [] }, finishReason: "MAX_TOKENS" }] }).complete(req)).rejects.toThrow(/MAX_TOKENS/);
    await expect(mk({ candidates: [{ content: { parts: [{ text: '{"summary":"dé' }] }, finishReason: "MAX_TOKENS" }] }).complete(req)).rejects.toThrow(/réponse tronquée/);
  });
});

describe("buildProviders : nouveaux fournisseurs", () => {
  const base = { PUBLIC_URL: "https://x.example", MASTER_KEY: randomBytes(32).toString("base64") };

  it("active chaque fournisseur seulement quand clé, modèle et URL requis sont là", () => {
    const order = ["mistral", "gemini", "openai", "openrouter", "ollama", "openai-compatible"];
    const partial = loadEnv({ ...base, OLLAMA_MODEL: "q", OPENAI_COMPAT_BASE_URL: "http://vllm:8000/v1" });
    expect(buildProviders(partial, { openaiApiKey: "k", openrouterApiKey: "k" }, order)).toEqual([]);
    const full = loadEnv({
      ...base, OPENAI_MODEL: "gpt", OPENROUTER_MODEL: "a/b",
      OLLAMA_BASE_URL: "http://gpu:11434/v1", OLLAMA_MODEL: "q", OPENAI_COMPAT_BASE_URL: "http://vllm:8000/v1", OPENAI_COMPAT_MODEL: "m",
    });
    const keys = { mistralApiKey: "k", geminiApiKey: "k", openaiApiKey: "k", openrouterApiKey: "k" };
    expect(buildProviders(full, keys, order).map((p) => p.id)).toEqual(order);
    // Modèles choisis sur le site : OpenAI et OpenRouter s'activent sans variable de modèle.
    const models = { openai: "gpt-x", openrouter: "a/b", ollama: "q", "openai-compatible": "m" };
    expect(buildProviders(loadEnv({ ...base, OLLAMA_BASE_URL: "http://gpu:11434/v1", OPENAI_COMPAT_BASE_URL: "http://vllm:8000/v1" }), { ...keys, models }, order).map((p) => p.id)).toEqual(order);
  });

  it("une clé saisie sur le site active le fournisseur ; le modèle du site remplace celui de .env", async () => {
    const f = mockFetch({ choices: [{ message: { content: "ok" } }] });
    vi.stubGlobal("fetch", f);
    try {
      const env = loadEnv(base);
      const [p] = buildProviders(env, { mistralApiKey: "site-key" }, ["mistral"]);
      await p!.complete(req);
      expect(sent(f).headers.authorization).toBe("Bearer site-key");
      expect(sent(f).body.model).toBe("mistral-large-latest");
      f.mockClear();
      await buildProviders(env, { mistralApiKey: "site-key", models: { mistral: "mistral-small-latest" } }, ["mistral"])[0]!.complete(req);
      expect(sent(f).body.model).toBe("mistral-small-latest");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("URL saisie sur le site : remplace celle de .env, jointe par publicFetch (jamais le fetch ordinaire)", async () => {
    const f = mockFetch({ choices: [{ message: { content: "ok" } }] });
    vi.stubGlobal("fetch", f);
    try {
      const env = loadEnv({ ...base, OLLAMA_BASE_URL: "http://10.0.0.2:11434/v1", OLLAMA_MODEL: "qwen" });
      const viaEnv = buildProviders(env, {}, ["ollama"])[0]!;
      await viaEnv.complete(req);
      expect(f).toHaveBeenCalledTimes(1);
      f.mockClear();
      // Adresse privée saisie sur le site : refusée avant toute connexion, comme une erreur réseau.
      const viaSite = buildProviders(env, { urls: { ollama: "https://192.168.1.5/v1" } }, ["ollama"])[0]!;
      await expect(viaSite.complete(req)).rejects.toThrow(/injoignable \(EADDRNOTPUBLIC\)/);
      expect(f).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("agentCredentials suit l'ordre du dépôt (PRV-08)", () => {
  it("premier fournisseur Claude de l'ordre donné", () => {
    const keys = { anthropicApiKey: "k", claudeOauthToken: "t", models: { "claude-api": "claude-x" } };
    expect(agentCredentials(keys, ["claude-subscription", "claude-api"])).toEqual({ oauthToken: "t", model: undefined });
    expect(agentCredentials(keys, ["gemini", "claude-api", "claude-subscription"])).toEqual({ apiKey: "k", model: "claude-x" });
    expect(agentCredentials(keys, ["gemini"])).toBeUndefined();
  });
});

describe("en-têtes supplémentaires des fournisseurs locaux (DOC-02)", () => {
  it("transmet OLLAMA_EXTRA_HEADERS, par exemple le jeton Cloudflare Access", async () => {
    const f = mockFetch({ choices: [{ message: { content: "ok" } }] });
    vi.stubGlobal("fetch", f);
    try {
      const env = loadEnv({
        PUBLIC_URL: "https://x.example", MASTER_KEY: randomBytes(32).toString("base64"),
        OLLAMA_BASE_URL: "https://ollama.example.com/v1", OLLAMA_MODEL: "qwen",
        OLLAMA_EXTRA_HEADERS: '{"CF-Access-Client-Id":"id","CF-Access-Client-Secret":"secret"}',
      });
      await buildProviders(env, {}, ["ollama"])[0]!.complete(req);
      expect(sent(f).headers).toMatchObject({ "cf-access-client-id": "id", "cf-access-client-secret": "secret", "content-type": "application/json" });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("OpenRouter : en-tête X-Title", () => {
  it("envoie le nom ASCII de l'application, l'omet sinon (fetch refuse les caractères hors Latin-1)", async () => {
    const f = mockFetch({ choices: [{ message: { content: "ok" } }] });
    vi.stubGlobal("fetch", f);
    try {
      const mk = (APP_NAME: string) =>
        buildProviders(loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: randomBytes(32).toString("base64"), APP_NAME, OPENROUTER_MODEL: "a/b" }), { openrouterApiKey: "k" }, ["openrouter"])[0]!;
      await mk("Revuo").complete(req);
      expect(sent(f).headers["x-title"]).toBe("Revuo");
      f.mockClear();
      await mk("Revuo – équipe").complete(req);
      expect(sent(f).headers["x-title"]).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("en-têtes configurés : noms normalisés avant fusion", () => {
  it("la clé API remplace un Authorization configuré, un Content-Type configuré remplace le défaut, sans doublon de casse", async () => {
    const f = mockFetch({ choices: [{ message: { content: "ok" } }] });
    const p = new OpenAiCompatibleProvider({
      id: "openai-compatible", baseUrl: "http://h/v1", model: "m", apiKey: "k",
      headers: { Authorization: "Basic xyz", "Content-Type": "application/json; charset=utf-8", "CF-Access-Client-Id": "id" },
      fetch: f as unknown as typeof fetch,
    });
    await p.complete(req);
    expect(sent(f).headers).toEqual({ authorization: "Bearer k", "content-type": "application/json; charset=utf-8", "cf-access-client-id": "id" });
  });
});

describe("URL de base avec paramètres", () => {
  it("ajoute /chat/completions au chemin et garde la chaîne de requête", async () => {
    const f = mockFetch({ choices: [{ message: { content: "ok" } }] });
    const p = new OpenAiCompatibleProvider({ id: "openai-compatible", baseUrl: "http://vllm:8000/v1/?tenant=revuo", model: "m", fetch: f as unknown as typeof fetch });
    await p.complete(req);
    expect(sent(f).url).toBe("http://vllm:8000/v1/chat/completions?tenant=revuo");
  });
});

