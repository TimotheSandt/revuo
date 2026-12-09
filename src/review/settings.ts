import type { DatabaseSync } from "node:sqlite";
import type { Env } from "../config/env.js";
import { PROVIDER_IDS } from "../providers/ids.js";

export type PublishMode = "comment" | "request-changes";
export type ReviewStrategy = "simple" | "agent";

/** Dans l'ordre d'un dépôt, `*` = la suite de l'ordre par défaut du compte (fournisseurs pas encore cités), PRV-10. */
export const REST_OF_DEFAULT = "*";

/** Remplace `*` par les fournisseurs de `fallback` absents de `order`. */
export function expandOrder(order: string[], fallback: readonly string[]): string[] {
  const i = order.indexOf(REST_OF_DEFAULT);
  if (i < 0) return order;
  const rest = fallback.filter((id) => !order.includes(id));
  return [...order.slice(0, i), ...rest, ...order.slice(i + 1)];
}

/** Réglages effectifs d'un dépôt : surcharges du site, sinon valeurs globales de l'environnement. */
export interface RepoSettings {
  enabled: boolean;
  allowedAuthors: string[];
  targetBranches: string[];
  language: string;
  instructions?: string;
  publishMode: PublishMode;
  reviewStrategy: ReviewStrategy;
  /** Ordre de repli des fournisseurs (PRV-08). */
  providerOrder: string[];
}

/** Surcharges enregistrées pour un dépôt ; `null` = valeur globale. */
export interface RepoOverrides {
  enabled: boolean;
  allowedAuthors: string[] | null;
  targetBranches: string[] | null;
  language: string | null;
  instructions: string | null;
  publishMode: PublishMode | null;
  reviewStrategy: ReviewStrategy | null;
  providerOrder: string[] | null;
}

/**
 * Valeurs de `.env` pour un dépôt sans réglage propre. Auteurs et ordre des fournisseurs se règlent sur le site,
 * par compte (`defaults` de `RepoSettingsStore.effective`) : sans eux, aucun auteur et l'ordre implicite (tous les fournisseurs).
 */
export function globalSettings(env: Env): RepoSettings {
  return {
    enabled: true,
    allowedAuthors: [],
    targetBranches: env.TARGET_BRANCHES,
    language: env.REVIEW_LANGUAGE,
    instructions: env.REVIEW_INSTRUCTIONS,
    publishMode: env.REVIEW_MODE,
    reviewStrategy: env.REVIEW_STRATEGY,
    providerOrder: [...PROVIDER_IDS],
  };
}

interface Row {
  repo: string;
  enabled: number;
  allowed_authors: string | null;
  target_branches: string | null;
  language: string | null;
  instructions: string | null;
  publish_mode: string | null;
  review_strategy: string | null;
  provider_order: string | null;
}

const toOverrides = (r: Row): RepoOverrides => ({
  enabled: r.enabled === 1,
  allowedAuthors: r.allowed_authors === null ? null : (JSON.parse(r.allowed_authors) as string[]),
  targetBranches: r.target_branches === null ? null : (JSON.parse(r.target_branches) as string[]),
  language: r.language,
  instructions: r.instructions,
  publishMode: r.publish_mode as PublishMode | null,
  reviewStrategy: r.review_strategy as ReviewStrategy | null,
  providerOrder: r.provider_order === null ? null : (JSON.parse(r.provider_order) as string[]),
});

/** Réglages par dépôt (WEB-05/06), clé = nom complet en minuscules. */
export class RepoSettingsStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly env: Env,
  ) {}

  get(repo: string): RepoOverrides | undefined {
    const row = this.db.prepare("SELECT * FROM repo_settings WHERE repo = ?").get(repo.toLowerCase()) as Row | undefined;
    return row ? toOverrides(row) : undefined;
  }

  all(): Map<string, RepoOverrides> {
    const rows = this.db.prepare("SELECT * FROM repo_settings ORDER BY repo").all() as unknown as Row[];
    return new Map(rows.map((r) => [r.repo, toOverrides(r)]));
  }

  save(repo: string, o: RepoOverrides): void {
    const json = (v: string[] | null) => (v === null ? null : JSON.stringify(v));
    this.db
      .prepare(
        `INSERT INTO repo_settings (repo, enabled, allowed_authors, target_branches, language, instructions, publish_mode, review_strategy, provider_order, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?, datetime('now'))
         ON CONFLICT(repo) DO UPDATE SET enabled=excluded.enabled, allowed_authors=excluded.allowed_authors,
           target_branches=excluded.target_branches, language=excluded.language, instructions=excluded.instructions,
           publish_mode=excluded.publish_mode, review_strategy=excluded.review_strategy,
           provider_order=excluded.provider_order, updated_at=excluded.updated_at`,
      )
      .run(repo.toLowerCase(), o.enabled ? 1 : 0, json(o.allowedAuthors), json(o.targetBranches), o.language, o.instructions, o.publishMode, o.reviewStrategy, json(o.providerOrder));
  }

  reset(repo: string): void {
    this.db.prepare("DELETE FROM repo_settings WHERE repo = ?").run(repo.toLowerCase());
  }

  /**
   * Réglages effectifs pour un dépôt. `defaults` : valeurs propres au compte propriétaire (USR-05),
   * qui remplacent celles de l'environnement.
   */
  effective(repo: string, defaults: Partial<RepoSettings> = {}): RepoSettings {
    const g = { ...globalSettings(this.env), ...defaults };
    const o = this.get(repo);
    if (!o) return g;
    return {
      enabled: o.enabled,
      allowedAuthors: o.allowedAuthors ?? g.allowedAuthors,
      targetBranches: o.targetBranches ?? g.targetBranches,
      language: o.language ?? g.language,
      instructions: o.instructions ?? g.instructions,
      publishMode: o.publishMode ?? g.publishMode,
      reviewStrategy: o.reviewStrategy ?? g.reviewStrategy,
      providerOrder: o.providerOrder ? expandOrder(o.providerOrder, g.providerOrder) : g.providerOrder,
    };
  }
}
