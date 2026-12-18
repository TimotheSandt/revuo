/**
 * WEB-16 : estimation de l'impact carbone d'un appel au modèle, d'après le modèle et les jetons enregistrés.
 *
 * Ordre de grandeur, pas une mesure : les fournisseurs ne publient ni la taille de leurs modèles ni leur matériel.
 * Méthode, hypothèses et sources détaillées dans docs/CARBONE.md ; toute modification des facteurs s'y reporte.
 *
 * Énergie (Wh) = PUE × surcoût serveur × (jetons d'entrée × e_in(P) + jetons de sortie × e_out(P)),
 * où P est le nombre de paramètres actifs du modèle, en milliards :
 * - entrée (prefill, limité par le calcul) : 2 × P × 10⁹ opérations par jeton, GPU H100 utilisé à 50 % ;
 * - sortie (décodage, limité par la mémoire) : mêmes opérations, GPU utilisé à 10 %. Pour un modèle dense de
 *   100 milliards de paramètres servi sur 4 H100, cela redonne la valeur d'EcoLogits (3,9 × 10⁻⁴ Wh par jeton).
 * Émissions (g CO₂e) = énergie (kWh) × intensité carbone moyenne de l'électricité mondiale.
 * Calcul fait à l'affichage : les revues déjà enregistrées en profitent, et un changement de facteur s'applique à tout l'historique.
 */

/** NVIDIA H100 SXM : 989 TFLOPS en BF16 dense, 700 W (fiche technique NVIDIA). */
const H100_FLOPS = 989e12;
const H100_WATTS = 700;
/** Taux d'utilisation du calcul : pré-remplissage (entrée) et décodage (sortie). Hypothèses, voir docs/CARBONE.md. */
const UTIL_PREFILL = 0.5;
const UTIL_DECODE = 0.1;
/** Part du serveur hors GPU (CPU, mémoire, réseau) : 1,2 kW pour 8 GPU de 700 W (instance de référence d'EcoLogits, p5.48xlarge). */
export const SERVER_OVERHEAD = 1 + 1200 / 8 / H100_WATTS;
/** Efficacité énergétique du centre de données (PUE), valeur par défaut d'EcoLogits. */
export const PUE = 1.2;
/** Intensité carbone moyenne de l'électricité mondiale en 2025, g CO₂e par kWh (Ember, Global Electricity Review 2026). */
export const GRID_G_PER_KWH = 458;

const whPerFlop = (util: number) => H100_WATTS / (H100_FLOPS * util) / 3600;
/** Wh par jeton et par milliard de paramètres actifs, hors PUE et serveur. */
export const WH_PER_INPUT_TOKEN_PER_B = 2e9 * whPerFlop(UTIL_PREFILL);
export const WH_PER_OUTPUT_TOKEN_PER_B = 2e9 * whPerFlop(UTIL_DECODE);

export interface ModelProfile {
  /** Paramètres actifs, en milliards. */
  activeB: number;
  /** D'où vient la valeur : taille publiée du modèle, lue dans son nom, ou classe estimée. */
  basis: string;
}

/** Classes des modèles fermés, dont la taille n'est pas publiée : paramètres actifs supposés (milliards). */
export const SIZE_CLASSES = {
  petit: 10,
  moyen: 40,
  grand: 100,
} as const;

/** Modèles ouverts courants, taille publiée par leur éditeur (paramètres actifs pour les mélanges d'experts). */
const KNOWN: readonly [RegExp, number, string][] = [
  [/gpt-oss[-:]?120b/, 5.1, "gpt-oss-120b, 5,1 Md actifs"],
  [/gpt-oss/, 3.6, "gpt-oss-20b, 3,6 Md actifs"],
  [/qwen3-coder[-:]?30b|qwen3-coder-flash/, 3.3, "Qwen3-Coder 30B-A3B, 3,3 Md actifs"],
  [/qwen3-coder/, 35, "Qwen3-Coder 480B-A35B, 35 Md actifs"],
  [/mistral-large/, 41, "Mistral Large 3, 41 Md actifs"],
  [/mistral-small|devstral-small|^devstral(:|$)/, 24, "24 Md de paramètres"],
  [/codestral/, 22, "Codestral, 22 Md de paramètres"],
];

/** Profil d'un modèle d'après son nom, tel qu'enregistré avec la revue (préfixe « fournisseur/ » d'OpenRouter compris). */
export function modelProfile(model: string | null | undefined): ModelProfile {
  const m = (model ?? "").toLowerCase();
  for (const [re, b, why] of KNOWN) if (re.test(m)) return { activeB: b, basis: why };
  // Taille dans le nom : « …-a3b » (paramètres actifs d'un mélange d'experts), sinon « …:32b », « -70b ».
  const active = /(?:^|[^a-z0-9])a(\d+(?:\.\d+)?)b(?![a-z0-9])/.exec(m) ?? /[-:_](\d+(?:\.\d+)?)b(?![a-z0-9])/.exec(m.replace(/a\d+(?:\.\d+)?b/, ""));
  const fromName = active ? Number(active[1]) : NaN;
  if (Number.isFinite(fromName) && fromName > 0 && fromName < 2000) return { activeB: fromName, basis: `${fromName} Md de paramètres (nom du modèle)` };
  // Mots entiers : « gemini » contient « mini ».
  const word = (w: string) => new RegExp(`(?:^|[^a-z])(?:${w})(?![a-z])`).test(m);
  if (word("haiku|mini|nano|lite|small|tiny")) return { activeB: SIZE_CLASSES.petit, basis: "petit modèle (classe estimée)" };
  if (word("sonnet|flash|medium")) return { activeB: SIZE_CLASSES.moyen, basis: "modèle moyen (classe estimée)" };
  if (word("opus|fable|pro|large|gpt|codex|o\\d+|claude|gemini|grok|deepseek")) return { activeB: SIZE_CLASSES.grand, basis: "grand modèle (classe estimée)" };
  return { activeB: SIZE_CLASSES.moyen, basis: "modèle inconnu, classe moyenne par défaut" };
}

export interface CarbonEstimate {
  energyWh: number;
  co2eG: number;
  profile: ModelProfile;
}

/** Estimation d'un appel ; null sans appel au modèle (aucun jeton). */
export function estimateCarbon(model: string | null | undefined, inputTokens: number | null | undefined, outputTokens: number | null | undefined): CarbonEstimate | null {
  const i = Math.max(0, inputTokens ?? 0);
  const o = Math.max(0, outputTokens ?? 0);
  if (i + o === 0) return null;
  const profile = modelProfile(model);
  const energyWh = PUE * SERVER_OVERHEAD * profile.activeB * (i * WH_PER_INPUT_TOKEN_PER_B + o * WH_PER_OUTPUT_TOKEN_PER_B);
  return { energyWh, co2eG: (energyWh / 1000) * GRID_G_PER_KWH, profile };
}

/** « 5,9 g CO₂e », « 1,24 kg CO₂e », « 0,042 g CO₂e ». */
export function formatCo2e(g: number): string {
  const fr = (x: number, d: number) => x.toLocaleString("fr-FR", { minimumFractionDigits: d, maximumFractionDigits: d });
  if (g >= 1000) return `${fr(g / 1000, 2)} kg CO₂e`;
  return `${fr(g, g < 0.1 ? 3 : g < 10 ? 2 : g < 100 ? 1 : 0)} g CO₂e`;
}

/** « 12,5 Wh », « 1,32 kWh ». */
export function formatWh(wh: number): string {
  const fr = (x: number, d: number) => x.toLocaleString("fr-FR", { minimumFractionDigits: d, maximumFractionDigits: d });
  return wh >= 1000 ? `${fr(wh / 1000, 2)} kWh` : `${fr(wh, wh < 1 ? 3 : wh < 10 ? 2 : 1)} Wh`;
}
