import { join } from "node:path";
import type { Env } from "../config/env.js";
import { AnthropicApiProvider } from "./anthropic-api.js";
import { ClaudeSubscriptionProvider } from "./claude-subscription.js";
import { GeminiProvider } from "./gemini.js";
import { OpenAiCompatibleProvider } from "./openai-compatible.js";
import { publicFetch } from "./public-fetch.js";
import type { Provider } from "./types.js";

export type { Billing, Provider, CompleteRequest, CompleteResult, Usage } from "./types.js";
export { completeWithFallback } from "./fallback.js";
export { PROVIDER_IDS, isProviderId, type ProviderId } from "./ids.js";

/** Identifiants des fournisseurs, saisis sur le site (chiffrés en base). */
export interface ProviderKeys {
  anthropicApiKey?: string;
  claudeOauthToken?: string;
  mistralApiKey?: string;
  geminiApiKey?: string;
  openaiApiKey?: string;
  openrouterApiKey?: string;
  ollamaApiKey?: string;
  openaiCompatApiKey?: string;
  /** Modèle choisi sur le site, par identifiant de fournisseur ; à défaut, celui de `.env`. */
  models?: Partial<Record<string, string>>;
  /**
   * URL saisie sur le site pour Ollama ou une API compatible : remplace celle de `.env`, n'est jointe que si elle est
   * publique et en HTTPS (`publicFetch`), avec ses propres en-têtes (`headers`).
   */
  urls?: Partial<Record<string, string>>;
  headers?: Partial<Record<string, Record<string, string>>>;
}

/** Fournisseurs dont l'URL peut être saisie sur le site par chaque compte. */
export const URL_PROVIDERS = ["ollama", "openai-compatible"] as const;

/**
 * Fournisseurs à clé : identifiant, libellé, ancienne variable de la clé dans `.env` (copiée en base au démarrage,
 * src/config/legacy.ts), et pour ceux qui en ont besoin la variable du modèle et de l'URL (lues seulement dans
 * l'environnement : une URL saisie sur le site ferait appeler au serveur une adresse arbitraire). `keyOptional` : serveur local sans clé.
 */
export const KNOWN_PROVIDERS = [
  { id: "claude-subscription", label: "Claude (abonnement, jeton `claude setup-token`)", key: "claudeOauthToken", legacyEnvVar: "CLAUDE_CODE_OAUTH_TOKEN", modelVar: "CLAUDE_MODEL" },
  { id: "claude-api", label: "Claude (clé API Anthropic)", key: "anthropicApiKey", legacyEnvVar: "ANTHROPIC_API_KEY", modelVar: "CLAUDE_MODEL" },
  { id: "mistral", label: "Mistral", key: "mistralApiKey", legacyEnvVar: "MISTRAL_API_KEY", modelVar: "MISTRAL_MODEL" },
  { id: "gemini", label: "Google Gemini", key: "geminiApiKey", legacyEnvVar: "GEMINI_API_KEY", modelVar: "GEMINI_MODEL" },
  { id: "openai", label: "OpenAI", key: "openaiApiKey", legacyEnvVar: "OPENAI_API_KEY", modelVar: "OPENAI_MODEL" },
  { id: "openrouter", label: "OpenRouter", key: "openrouterApiKey", legacyEnvVar: "OPENROUTER_API_KEY", modelVar: "OPENROUTER_MODEL" },
  { id: "ollama", label: "Ollama", key: "ollamaApiKey", legacyEnvVar: "OLLAMA_API_KEY", modelVar: "OLLAMA_MODEL", urlVar: "OLLAMA_BASE_URL", keyOptional: true },
  { id: "openai-compatible", label: "Autre API compatible OpenAI (vLLM, LM Studio…)", key: "openaiCompatApiKey", legacyEnvVar: "OPENAI_COMPAT_API_KEY", modelVar: "OPENAI_COMPAT_MODEL", urlVar: "OPENAI_COMPAT_BASE_URL", keyOptional: true },
] as const satisfies readonly {
  id: string;
  label: string;
  key: keyof ProviderKeys;
  legacyEnvVar: string;
  modelVar?: keyof Env;
  urlVar?: keyof Env;
  keyOptional?: boolean;
}[];

const priceOf = (input: number | undefined, output: number | undefined) =>
  input !== undefined && output !== undefined ? { input, output } : undefined;

/**
 * Identifiant Claude du mode agent : le premier fournisseur Claude de l'ordre donné qui a un identifiant, comme pour le mode simple,
 * avec le modèle choisi sur le site pour ce fournisseur (à défaut, `CLAUDE_MODEL`).
 */
export function agentCredentials(
  keys: ProviderKeys,
  order: readonly string[],
): ({ oauthToken: string } | { apiKey: string }) & { model?: string } | undefined {
  for (const id of order) {
    if (id === "claude-subscription") {
      if (keys.claudeOauthToken) return { oauthToken: keys.claudeOauthToken, model: keys.models?.[id] };
    } else if (id === "claude-api") {
      if (keys.anthropicApiKey) return { apiKey: keys.anthropicApiKey, model: keys.models?.[id] };
    }
  }
  return undefined;
}

/**
 * Construit les fournisseurs dont les identifiants (et le modèle, l'URL s'il en faut) sont présents,
 * dans l'ordre `order`. Un identifiant inconnu ou incomplet est ignoré.
 */
export function buildProviders(env: Env, keys: ProviderKeys, order: readonly string[]): Provider[] {
  const apiKey = keys.anthropicApiKey;
  const oauthToken = keys.claudeOauthToken;
  const mistralKey = keys.mistralApiKey;
  const geminiKey = keys.geminiApiKey;
  const openaiKey = keys.openaiApiKey;
  const openrouterKey = keys.openrouterApiKey;
  const model = (id: string, fallback: string | undefined) => keys.models?.[id] ?? fallback;
  /** Serveur à URL libre : celle du site (publique, vérifiée à chaque appel), sinon celle de `.env` (adresse interne permise). */
  const endpoint = (id: string, envUrl: string | undefined, envHeaders: Record<string, string> | undefined) => {
    const site = keys.urls?.[id];
    if (site) return { baseUrl: site, headers: keys.headers?.[id], fetch: publicFetch };
    return envUrl ? { baseUrl: envUrl, headers: envHeaders, fetch: undefined } : undefined;
  };
  const ollama = endpoint("ollama", env.OLLAMA_BASE_URL, env.OLLAMA_EXTRA_HEADERS);
  const compat = endpoint("openai-compatible", env.OPENAI_COMPAT_BASE_URL, env.OPENAI_COMPAT_EXTRA_HEADERS);
  const claudeModel = model("claude-api", env.CLAUDE_MODEL)!;
  const subscriptionModel = model("claude-subscription", env.CLAUDE_MODEL)!;
  const mistralModel = model("mistral", env.MISTRAL_MODEL)!;
  const geminiModel = model("gemini", env.GEMINI_MODEL)!;
  const openaiModel = model("openai", env.OPENAI_MODEL);
  const openrouterModel = model("openrouter", env.OPENROUTER_MODEL);
  const ollamaModel = model("ollama", env.OLLAMA_MODEL);
  const compatModel = model("openai-compatible", env.OPENAI_COMPAT_MODEL);
  const factories: Record<string, () => Provider | undefined> = {
    "claude-api": () =>
      apiKey
        ? new AnthropicApiProvider({
            apiKey,
            model: claudeModel,
            pricePerMTok: priceOf(env.CLAUDE_PRICE_INPUT_PER_MTOK, env.CLAUDE_PRICE_OUTPUT_PER_MTOK),
          })
        : undefined,
    "claude-subscription": () =>
      oauthToken
        ? new ClaudeSubscriptionProvider({
            oauthToken,
            model: subscriptionModel,
            workDir: join(env.DATA_DIR, "claude-home"),
          })
        : undefined,
    mistral: () =>
      mistralKey
        ? new OpenAiCompatibleProvider({
            id: "mistral",
            baseUrl: "https://api.mistral.ai/v1",
            apiKey: mistralKey,
            model: mistralModel,
            pricePerMTok: priceOf(env.MISTRAL_PRICE_INPUT_PER_MTOK, env.MISTRAL_PRICE_OUTPUT_PER_MTOK),
          })
        : undefined,
    gemini: () =>
      geminiKey
        ? new GeminiProvider({
            apiKey: geminiKey,
            model: geminiModel,
            pricePerMTok: priceOf(env.GEMINI_PRICE_INPUT_PER_MTOK, env.GEMINI_PRICE_OUTPUT_PER_MTOK),
          })
        : undefined,
    openai: () =>
      openaiKey && openaiModel
        ? new OpenAiCompatibleProvider({
            id: "openai",
            baseUrl: "https://api.openai.com/v1",
            apiKey: openaiKey,
            model: openaiModel,
            // Les modèles OpenAI récents refusent max_tokens.
            maxTokensField: "max_completion_tokens",
            pricePerMTok: priceOf(env.OPENAI_PRICE_INPUT_PER_MTOK, env.OPENAI_PRICE_OUTPUT_PER_MTOK),
          })
        : undefined,
    openrouter: () =>
      openrouterKey && openrouterModel
        ? new OpenAiCompatibleProvider({
            id: "openrouter",
            baseUrl: "https://openrouter.ai/api/v1",
            apiKey: openrouterKey,
            model: openrouterModel,
            // Identification facultative auprès d'OpenRouter ; omise si le nom n'est pas en ASCII (refusé par fetch).
            headers: /^[\x20-\x7e]+$/.test(env.APP_NAME) ? { "X-Title": env.APP_NAME } : undefined,
            pricePerMTok: priceOf(env.OPENROUTER_PRICE_INPUT_PER_MTOK, env.OPENROUTER_PRICE_OUTPUT_PER_MTOK),
          })
        : undefined,
    ollama: () =>
      ollama && ollamaModel
        ? new OpenAiCompatibleProvider({
            id: "ollama",
            baseUrl: ollama.baseUrl,
            apiKey: keys.ollamaApiKey,
            model: ollamaModel,
            headers: ollama.headers,
            fetch: ollama.fetch,
            // Modèle local : rien n'est facturé.
            defaultCost: 0,
          })
        : undefined,
    "openai-compatible": () =>
      compat && compatModel
        ? new OpenAiCompatibleProvider({
            id: "openai-compatible",
            baseUrl: compat.baseUrl,
            apiKey: keys.openaiCompatApiKey,
            model: compatModel,
            headers: compat.headers,
            fetch: compat.fetch,
            pricePerMTok: priceOf(env.OPENAI_COMPAT_PRICE_INPUT_PER_MTOK, env.OPENAI_COMPAT_PRICE_OUTPUT_PER_MTOK),
          })
        : undefined,
  };
  // Object.hasOwn : un identifiant comme « constructor » ne doit pas appeler une propriété héritée.
  return order.map((id) => (Object.hasOwn(factories, id) ? factories[id]!() : undefined)).filter(
    (p): p is Provider => p !== undefined,
  );
}
