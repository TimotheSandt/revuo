import { z } from "zod";
import { isProviderId, PROVIDER_IDS } from "../providers/ids.js";

const price = z.coerce.number().nonnegative().optional();
const urlOrUndefined = (v: string): URL | undefined => {
  try {
    return new URL(v);
  } catch {
    return undefined; // déjà signalé par .url()
  }
};
/** URL d'un fournisseur : http(s), sans identifiant intégré (refusé par fetch ; utiliser la clé ou les en-têtes). */
const optUrl = z
  .string()
  .trim()
  .url()
  .refine((v) => /^https?:$/.test(urlOrUndefined(v)?.protocol ?? "http:"), { message: "http ou https attendu" })
  .refine((v) => !urlOrUndefined(v)?.username && !urlOrUndefined(v)?.password, {
    message: "pas d'identifiant dans l'URL : utilisez la variable de clé ou d'en-têtes",
  })
  .optional();
/** En-têtes supplémentaires en JSON (ex. jeton de service Cloudflare Access) : objet de chaînes, noms d'en-tête valides. */
const headersJson = z
  .string()
  .optional()
  .transform((v, ctx) => {
    if (!v?.trim()) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(v);
    } catch {
      ctx.addIssue({ code: "custom", message: 'JSON attendu, ex. {"CF-Access-Client-Id":"…"}' });
      return z.NEVER;
    }
    const ok =
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      Object.entries(parsed).every(([k, val]) => /^[A-Za-z0-9-]{1,100}$/.test(k) && typeof val === "string" && !/[\r\n]/.test(val));
    if (!ok) {
      ctx.addIssue({ code: "custom", message: "objet JSON de chaînes, noms d'en-tête en lettres, chiffres et tirets" });
      return z.NEVER;
    }
    try {
      new Headers(parsed as Record<string, string>); // refuse ce que fetch refuserait (NUL, caractères hors Latin-1…)
    } catch {
      // Message sans la valeur, qui peut être un secret.
      ctx.addIssue({ code: "custom", message: "valeur d'en-tête refusée par fetch (caractère de contrôle ou hors Latin-1)" });
      return z.NEVER;
    }
    return parsed as Record<string, string>;
  });

const logins = z
  .string()
  .default("")
  .transform((v) => v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));

const schema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  /**
   * Adresses des proxys de confiance (syntaxe proxy-addr : IP, CIDR, loopback, linklocal, uniquelocal), séparées par des virgules.
   * X-Forwarded-For n'est lu qu'à travers ces sauts : une adresse forgée par le client est ignorée. Vide = en-tête ignoré.
   * Par défaut : Caddy dans le réseau Docker (adresses privées) ou un proxy local.
   */
  TRUST_PROXY: z.string().trim().default("loopback,uniquelocal"),
  PUBLIC_URL: z.string().url(),
  DATA_DIR: z.string().default("./data"),
  // 32 octets en base64 (openssl rand -base64 32)
  MASTER_KEY: z.string().refine((v) => Buffer.from(v, "base64").length === 32, {
    message: "MASTER_KEY doit être 32 octets en base64",
  }),
  APP_NAME: z.string().min(1).max(34).default("Revuo"),
  // Jeton protégeant la page /setup (création de l'app GitHub). Absent = page désactivée.
  SETUP_TOKEN: z.string().min(16).optional(),
  ANTHROPIC_API_KEY: z.string().min(1).optional(),
  // Jeton de `claude setup-token` (abonnement Claude)
  CLAUDE_CODE_OAUTH_TOKEN: z.string().min(1).optional(),
  CLAUDE_MODEL: z.string().default("claude-sonnet-5-5"),
  CLAUDE_PRICE_INPUT_PER_MTOK: z.coerce.number().nonnegative().optional(),
  CLAUDE_PRICE_OUTPUT_PER_MTOK: z.coerce.number().nonnegative().optional(),
  // Mistral (console.mistral.ai)
  MISTRAL_API_KEY: z.string().min(1).optional(),
  MISTRAL_MODEL: z.string().min(1).default("mistral-large-latest"),
  MISTRAL_PRICE_INPUT_PER_MTOK: price,
  MISTRAL_PRICE_OUTPUT_PER_MTOK: price,
  // Google Gemini (aistudio.google.com, offre gratuite incluse)
  GEMINI_API_KEY: z.string().min(1).optional(),
  GEMINI_MODEL: z.string().min(1).default("gemini-2.5-flash"),
  GEMINI_PRICE_INPUT_PER_MTOK: price,
  GEMINI_PRICE_OUTPUT_PER_MTOK: price,
  // OpenAI (platform.openai.com) : modèle obligatoire pour activer le fournisseur
  OPENAI_API_KEY: z.string().min(1).optional(),
  OPENAI_MODEL: z.string().min(1).optional(),
  OPENAI_PRICE_INPUT_PER_MTOK: price,
  OPENAI_PRICE_OUTPUT_PER_MTOK: price,
  // OpenRouter (openrouter.ai) : modèle obligatoire (ex. "mistralai/mistral-large"), coût lu dans la réponse
  OPENROUTER_API_KEY: z.string().min(1).optional(),
  OPENROUTER_MODEL: z.string().min(1).optional(),
  OPENROUTER_PRICE_INPUT_PER_MTOK: price,
  OPENROUTER_PRICE_OUTPUT_PER_MTOK: price,
  // Ollama : URL de l'API compatible OpenAI (ex. http://100.64.0.2:11434/v1 par Tailscale) et modèle
  OLLAMA_BASE_URL: optUrl,
  OLLAMA_MODEL: z.string().min(1).optional(),
  OLLAMA_API_KEY: z.string().min(1).optional(),
  // En-têtes ajoutés aux appels (JSON), ex. jeton de service Cloudflare Access (docs/TUNNELS.md)
  OLLAMA_EXTRA_HEADERS: headersJson,
  // Autre API compatible OpenAI (vLLM, LM Studio, hébergeur tiers) : URL, modèle, clé facultative
  OPENAI_COMPAT_BASE_URL: optUrl,
  OPENAI_COMPAT_MODEL: z.string().min(1).optional(),
  OPENAI_COMPAT_API_KEY: z.string().min(1).optional(),
  OPENAI_COMPAT_EXTRA_HEADERS: headersJson,
  OPENAI_COMPAT_PRICE_INPUT_PER_MTOK: price,
  OPENAI_COMPAT_PRICE_OUTPUT_PER_MTOK: price,
  // Ordre de repli des fournisseurs (identifiants de PROVIDER_IDS, séparés par des virgules)
  PROVIDER_ORDER: z
    .string()
    .default("claude-subscription,claude-api")
    .transform((v) => v.split(",").map((s) => s.trim()).filter(Boolean))
    .refine((ids) => ids.every(isProviderId), {
      message: `identifiant inconnu ; valeurs possibles : ${PROVIDER_IDS.join(", ")}`,
    }),
  // Branches cibles relues ("*" = toutes), séparées par des virgules
  TARGET_BRANCHES: z
    .string()
    .default("*")
    .transform((v) => v.split(",").map((s) => s.trim()).filter(Boolean)),
  REVIEW_LANGUAGE: z.string().default("français"),
  REVIEW_INSTRUCTIONS: z.string().optional(),
  // comment : ne bloque jamais la fusion ; request-changes : peut demander des changements
  REVIEW_MODE: z.enum(["comment", "request-changes"]).default("comment"),
  // simple : diff + fichiers liés en un appel ; agent : le modèle explore le dépôt en lecture seule (Claude uniquement)
  REVIEW_STRATEGY: z.enum(["simple", "agent"]).default("simple"),
  REVIEW_TIMEOUT_MS: z.coerce.number().int().positive().default(300_000),
  // Auteurs de PR autorisés (logins GitHub, séparés par des virgules)
  ALLOWED_AUTHORS: z
    .string()
    .default("")
    .transform((v) => v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)),
  // Comptes GitHub toujours autorisés à se connecter au site (séparés par des virgules).
  // Sans ADMIN_LOGINS, ils sont administrateurs (comportement d'avant les comptes).
  WEB_ALLOWED_LOGINS: logins,
  // Comptes administrateurs (valident les inscriptions, voient tous les dépôts).
  ADMIN_LOGINS: logins,
  // Inscription par GitHub : closed = seulement les comptes de .env, approval = validation par un administrateur, open = libre.
  SIGNUP_MODE: z.enum(["closed", "approval", "open"]).default("closed"),
  // Durée de vie d'une session du site
  SESSION_TTL_HOURS: z.coerce.number().positive().max(24 * 30).default(12),
});

export type Env = z.infer<typeof schema>;

/** Durée d'une session du site en secondes entières (Max-Age d'un cookie), au moins 1. */
export function sessionTtlSeconds(env: Pick<Env, "SESSION_TTL_HOURS">): number {
  return Math.max(1, Math.round(env.SESSION_TTL_HOURS * 3600));
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Configuration invalide : ${details}`);
  }
  return parsed.data;
}
