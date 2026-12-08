import { join } from "node:path";
import type { Env } from "../config/env.js";
import { AnthropicApiProvider } from "./anthropic-api.js";
import { ClaudeSubscriptionProvider } from "./claude-subscription.js";
import { GeminiProvider } from "./gemini.js";
import { OpenAiCompatibleProvider } from "./openai-compatible.js";
import type { Provider } from "./types.js";

export type { Billing, Provider, CompleteRequest, CompleteResult, Usage } from "./types.js";
export { completeWithFallback } from "./fallback.js";
export { PROVIDER_IDS, isProviderId, type ProviderId } from "./ids.js";

/** Identifiants des fournisseurs, saisis sur le site (prioritaires) ou lus dans l'environnement. */
export interface ProviderKeys {
  anthropicApiKey?: string;
  claudeOauthToken?: string;
  mistralApiKey?: string;
  geminiApiKey?: string;
  openaiApiKey?: string;
  openrouterApiKey?: string;
  ollamaApiKey?: string;
  openaiCompatApiKey?: string;
}

/**
 * Fournisseurs à clé : identifiant, libellé, variable d'environnement de repli, et pour ceux qui en ont besoin
 * la variable du modèle et de l'URL (lues seulement dans l'environnement). `keyOptional` : serveur local sans clé.
 */
export const KNOWN_PROVIDERS = [
  { id: "claude-subscription", label: "Claude (abonnement, jeton `claude setup-token`)", key: "claudeOauthToken", envVar: "CLAUDE_CODE_OAUTH_TOKEN" },
  { id: "claude-api", label: "Claude (clé API Anthropic)", key: "anthropicApiKey", envVar: "ANTHROPIC_API_KEY" },
  { id: "mistral", label: "Mistral", key: "mistralApiKey", envVar: "MISTRAL_API_KEY", modelVar: "MISTRAL_MODEL" },
  { id: "gemini", label: "Google Gemini", key: "geminiApiKey", envVar: "GEMINI_API_KEY", modelVar: "GEMINI_MODEL" },
  { id: "openai", label: "OpenAI", key: "openaiApiKey", envVar: "OPENAI_API_KEY", modelVar: "OPENAI_MODEL" },
  { id: "openrouter", label: "OpenRouter", key: "openrouterApiKey", envVar: "OPENROUTER_API_KEY", modelVar: "OPENROUTER_MODEL" },
  { id: "ollama", label: "Ollama", key: "ollamaApiKey", envVar: "OLLAMA_API_KEY", modelVar: "OLLAMA_MODEL", urlVar: "OLLAMA_BASE_URL", keyOptional: true },
  { id: "openai-compatible", label: "Autre API compatible OpenAI (vLLM, LM Studio…)", key: "openaiCompatApiKey", envVar: "OPENAI_COMPAT_API_KEY", modelVar: "OPENAI_COMPAT_MODEL", urlVar: "OPENAI_COMPAT_BASE_URL", keyOptional: true },
] as const satisfies readonly {
  id: string;
  label: string;
  key: keyof ProviderKeys;
  envVar: keyof Env;
  modelVar?: keyof Env;
  urlVar?: keyof Env;
  keyOptional?: boolean;
}[];

const priceOf = (input: number | undefined, output: number | undefined) =>
  input !== undefined && output !== undefined ? { input, output } : undefined;

/**
 * Identifiant Claude du mode agent : le premier fournisseur Claude de l'ordre donné (PROVIDER_ORDER par défaut) qui a un identifiant
 * (clé du site, sinon variable d'environnement), comme pour le mode simple.
 */
export function agentCredentials(
  env: Env,
  keys: ProviderKeys = {},
  order: readonly string[] = env.PROVIDER_ORDER,
): { oauthToken: string } | { apiKey: string } | undefined {
  for (const id of order) {
    if (id === "claude-subscription") {
      const oauthToken = keys.claudeOauthToken ?? env.CLAUDE_CODE_OAUTH_TOKEN;
      if (oauthToken) return { oauthToken };
    } else if (id === "claude-api") {
      const apiKey = keys.anthropicApiKey ?? env.ANTHROPIC_API_KEY;
      if (apiKey) return { apiKey };
    }
  }
  return undefined;
}

/**
 * Construit les fournisseurs dont les identifiants (et le modèle, l'URL s'il en faut) sont présents,
 * dans l'ordre `order` (par défaut PROVIDER_ORDER). Un identifiant inconnu ou incomplet est ignoré.
 */
export function buildProviders(env: Env, keys: ProviderKeys = {}, order: readonly string[] = env.PROVIDER_ORDER): Provider[] {
  const apiKey = keys.anthropicApiKey ?? env.ANTHROPIC_API_KEY;
  const oauthToken = keys.claudeOauthToken ?? env.CLAUDE_CODE_OAUTH_TOKEN;
  const mistralKey = keys.mistralApiKey ?? env.MISTRAL_API_KEY;
  const geminiKey = keys.geminiApiKey ?? env.GEMINI_API_KEY;
  const openaiKey = keys.openaiApiKey ?? env.OPENAI_API_KEY;
  const openrouterKey = keys.openrouterApiKey ?? env.OPENROUTER_API_KEY;
  const factories: Record<string, () => Provider | undefined> = {
    "claude-api": () =>
      apiKey
        ? new AnthropicApiProvider({
            apiKey,
            model: env.CLAUDE_MODEL,
            pricePerMTok: priceOf(env.CLAUDE_PRICE_INPUT_PER_MTOK, env.CLAUDE_PRICE_OUTPUT_PER_MTOK),
          })
        : undefined,
    "claude-subscription": () =>
      oauthToken
        ? new ClaudeSubscriptionProvider({
            oauthToken,
            model: env.CLAUDE_MODEL,
            workDir: join(env.DATA_DIR, "claude-home"),
          })
        : undefined,
    mistral: () =>
      mistralKey
        ? new OpenAiCompatibleProvider({
            id: "mistral",
            baseUrl: "https://api.mistral.ai/v1",
            apiKey: mistralKey,
            model: env.MISTRAL_MODEL,
            pricePerMTok: priceOf(env.MISTRAL_PRICE_INPUT_PER_MTOK, env.MISTRAL_PRICE_OUTPUT_PER_MTOK),
          })
        : undefined,
    gemini: () =>
      geminiKey
        ? new GeminiProvider({
            apiKey: geminiKey,
            model: env.GEMINI_MODEL,
            pricePerMTok: priceOf(env.GEMINI_PRICE_INPUT_PER_MTOK, env.GEMINI_PRICE_OUTPUT_PER_MTOK),
          })
        : undefined,
    openai: () =>
      openaiKey && env.OPENAI_MODEL
        ? new OpenAiCompatibleProvider({
            id: "openai",
            baseUrl: "https://api.openai.com/v1",
            apiKey: openaiKey,
            model: env.OPENAI_MODEL,
            // Les modèles OpenAI récents refusent max_tokens.
            maxTokensField: "max_completion_tokens",
            pricePerMTok: priceOf(env.OPENAI_PRICE_INPUT_PER_MTOK, env.OPENAI_PRICE_OUTPUT_PER_MTOK),
          })
        : undefined,
    openrouter: () =>
      openrouterKey && env.OPENROUTER_MODEL
        ? new OpenAiCompatibleProvider({
            id: "openrouter",
            baseUrl: "https://openrouter.ai/api/v1",
            apiKey: openrouterKey,
            model: env.OPENROUTER_MODEL,
            // Identification facultative auprès d'OpenRouter ; omise si le nom n'est pas en ASCII (refusé par fetch).
            headers: /^[\x20-\x7e]+$/.test(env.APP_NAME) ? { "X-Title": env.APP_NAME } : undefined,
            pricePerMTok: priceOf(env.OPENROUTER_PRICE_INPUT_PER_MTOK, env.OPENROUTER_PRICE_OUTPUT_PER_MTOK),
          })
        : undefined,
    ollama: () =>
      env.OLLAMA_BASE_URL && env.OLLAMA_MODEL
        ? new OpenAiCompatibleProvider({
            id: "ollama",
            baseUrl: env.OLLAMA_BASE_URL,
            apiKey: keys.ollamaApiKey ?? env.OLLAMA_API_KEY,
            model: env.OLLAMA_MODEL,
            headers: env.OLLAMA_EXTRA_HEADERS,
            // Modèle local : rien n'est facturé.
            defaultCost: 0,
          })
        : undefined,
    "openai-compatible": () =>
      env.OPENAI_COMPAT_BASE_URL && env.OPENAI_COMPAT_MODEL
        ? new OpenAiCompatibleProvider({
            id: "openai-compatible",
            baseUrl: env.OPENAI_COMPAT_BASE_URL,
            apiKey: keys.openaiCompatApiKey ?? env.OPENAI_COMPAT_API_KEY,
            model: env.OPENAI_COMPAT_MODEL,
            headers: env.OPENAI_COMPAT_EXTRA_HEADERS,
            pricePerMTok: priceOf(env.OPENAI_COMPAT_PRICE_INPUT_PER_MTOK, env.OPENAI_COMPAT_PRICE_OUTPUT_PER_MTOK),
          })
        : undefined,
  };
  // Object.hasOwn : un identifiant comme « constructor » ne doit pas appeler une propriété héritée.
  return order.map((id) => (Object.hasOwn(factories, id) ? factories[id]!() : undefined)).filter(
    (p): p is Provider => p !== undefined,
  );
}
