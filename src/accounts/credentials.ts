import type { DatabaseSync } from "node:sqlite";
import type { Env } from "../config/env.js";
import type { SecretStore } from "../db/index.js";
import { envAccounts } from "./users.js";
import { ProviderError } from "../providers/types.js";
import { agentCredentials, buildProviders, KNOWN_PROVIDERS, type Billing, type Provider, type ProviderKeys } from "../providers/index.js";
import { ShareStore, withinLimits } from "./shares.js";

/**
 * Jeu d'identifiants d'IA utilisable pour une revue. `keyOwnerId` null = identifiants de l'instance
 * (`.env` et clés saisies par un administrateur) ; `shareId` non null = identifiants partagés par un autre compte (USR-04).
 */
export interface CredentialSet {
  keyOwnerId: number | null;
  shareId: number | null;
  env: Env;
  keys: ProviderKeys;
  /** Limite mensuelle qui s'applique à ce jeu (null : aucune, dépôts de l'instance). */
  quota?: { kind: "self"; userId: number } | { kind: "share"; shareId: number } | null;
}

/** Fournisseur prêt à l'emploi, avec le jeu d'identifiants qui le paie (attribution des coûts et limites). */
export interface SourcedProvider extends Provider {
  readonly source: CredentialSet;
}

/** Clés de l'instance saisies sur le site (WEB-09) ; elles priment sur `.env`. */
export const instanceSecretName = (providerId: string) => `provider_key:${providerId}`;
/** Clés propres à un compte (USR-03). */
export const userSecretName = (userId: number, providerId: string) => `user:${userId}:provider_key:${providerId}`;

/**
 * Environnement vu par un compte membre : aucune clé de `.env`, et pas de serveur local de l'instance
 * (Ollama, API compatible) qui s'utiliserait sans clé. Les modèles par défaut restent ceux de `.env`.
 */
export function memberEnv(env: Env): Env {
  const e: Record<string, unknown> = { ...env };
  for (const p of KNOWN_PROVIDERS) {
    e[p.envVar] = undefined;
    if ("urlVar" in p) e[p.urlVar] = undefined;
  }
  return e as Env;
}

/** Environnement de l'instance sans ses serveurs locaux (Ollama, API compatible) : partagé à un membre, il garde les clés. */
export function withoutLocalServers(env: Env): Env {
  const e: Record<string, unknown> = { ...env };
  for (const p of KNOWN_PROVIDERS) if ("urlVar" in p) e[p.urlVar] = undefined;
  return e as Env;
}

/** USR-03 : identifiants d'IA de l'instance et de chaque compte. */
export class Credentials {
  readonly shares: ShareStore;
  /** Appels en cours par limite (USR-04) : réservés avant l'appel pour que des revues simultanées ne dépassent pas la limite. */
  private readonly inflight = new Map<string, number>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly env: Env,
    private readonly secrets: SecretStore,
    now: () => number = Date.now,
  ) {
    this.shares = new ShareStore(db, now);
  }

  private keysFrom(name: (providerId: string) => string): ProviderKeys {
    const keys: ProviderKeys = {};
    for (const p of KNOWN_PROVIDERS) {
      const v = this.secrets.get(name(p.id));
      if (v) keys[p.key] = v;
    }
    return keys;
  }

  instanceKeys(): ProviderKeys {
    return this.keysFrom(instanceSecretName);
  }

  userKeys(userId: number): ProviderKeys {
    return this.keysFrom((id) => userSecretName(userId, id));
  }

  /**
   * Les administrateurs partagent les identifiants de l'instance (comportement d'avant les comptes) ;
   * un compte inconnu ou absent (installation non rattachée) aussi.
   */
  usesInstance(userId: number | null): boolean {
    if (userId === null) return true;
    const r = this.db.prepare("SELECT login, role FROM users WHERE id = ?").get(userId) as { login: string; role: string } | undefined;
    if (!r) return true;
    return (envAccounts(this.env).get(r.login) ?? r.role) === "admin";
  }

  /** Jeu d'identifiants propre au compte (ou à l'instance pour un administrateur). */
  ownSet(userId: number | null): CredentialSet {
    return this.usesInstance(userId)
      ? { keyOwnerId: null, shareId: null, env: this.env, keys: this.instanceKeys() }
      : { keyOwnerId: userId, shareId: null, env: memberEnv(this.env), keys: this.userKeys(userId!) };
  }

  /**
   * Jeux d'identifiants essayés dans l'ordre pour les dépôts d'un compte : les siens tant que sa limite du mois
   * n'est pas atteinte, puis chaque partage reçu (du plus ancien au plus récent) dans la limite de ce partage.
   */
  setsFor(userId: number | null): CredentialSet[] {
    if (userId === null) return [{ ...this.ownSet(null), quota: null }];
    const sets: CredentialSet[] = [];
    if (withinLimits(this.shares.selfLimits(userId), this.shares.selfUsage(userId))) sets.push({ ...this.ownSet(userId), quota: { kind: "self", userId } });
    for (const s of this.shares.activeReceived(userId)) {
      if (!withinLimits(s, this.shares.shareUsage(s.id))) continue;
      const own = this.ownSet(s.ownerId);
      // Identifiants de l'instance partagés à un membre : ses clés, pas l'accès aux serveurs du réseau local de l'instance.
      const env = own.keyOwnerId === null && !this.usesInstance(userId) ? withoutLocalServers(own.env) : own.env;
      sets.push({ ...own, env, shareId: s.id, quota: { kind: "share", shareId: s.id } });
    }
    return sets;
  }

  private quotaKey(set: CredentialSet): string | undefined {
    if (!set.quota) return undefined;
    return set.quota.kind === "self" ? `self:${set.quota.userId}` : `share:${set.quota.shareId}`;
  }

  /**
   * Réserve un appel dans la limite du jeu, de façon atomique (vérification et réservation dans le même tour de boucle).
   * Les appels en cours comptent dans le nombre ; avec une limite de coût, un seul appel à la fois (son coût est inconnu d'avance).
   */
  reserve(set: CredentialSet): boolean {
    const key = this.quotaKey(set);
    if (!key || !set.quota) return true;
    const q = set.quota;
    const limits = q.kind === "self" ? this.shares.selfLimits(q.userId) : this.shares.get(q.shareId);
    if (!limits) return false; // partage retiré entre-temps
    const usage = q.kind === "self" ? this.shares.selfUsage(q.userId) : this.shares.shareUsage(q.shareId);
    const n = this.inflight.get(key) ?? 0;
    if (!withinLimits(limits, { calls: usage.calls + n, costUsd: usage.costUsd })) return false;
    if (limits.maxCostUsd !== null && n > 0) return false;
    this.inflight.set(key, n + 1);
    return true;
  }

  /** Libère la réservation après que l'appelant a enregistré la consommation (tour de boucle suivant). */
  release(set: CredentialSet): void {
    const key = this.quotaKey(set);
    if (!key) return;
    setImmediate(() => {
      const n = (this.inflight.get(key) ?? 1) - 1;
      if (n > 0) this.inflight.set(key, n);
      else this.inflight.delete(key);
    });
  }

  /** Exécute un appel payé par `set` dans sa limite ; refus (ProviderError) si elle est atteinte, pour passer au jeu suivant. */
  async guarded<T>(set: CredentialSet, providerId: string, fn: () => Promise<T>): Promise<T> {
    if (!this.reserve(set)) throw new ProviderError(providerId, "limite mensuelle atteinte pour ces identifiants");
    try {
      return await fn();
    } finally {
      this.release(set);
    }
  }

  /** Fournisseurs utilisables pour un compte, jeu par jeu, chacun dans l'ordre `order`. */
  providers(userId: number | null, order: readonly string[]): SourcedProvider[] {
    return this.setsFor(userId).flatMap((set) =>
      buildProviders(set.env, set.keys, order).map(
        (p): SourcedProvider => ({
          id: p.id,
          complete: (req) => this.guarded(set, p.id, () => p.complete(req)),
          source: set,
          billing: { keyOwnerId: set.keyOwnerId, shareId: set.shareId },
        }),
      ),
    );
  }

  /** Identifiant Claude du mode agent : le premier jeu qui en a un. L'appel passe par `guarded` (voir src/index.ts). */
  agent(
    userId: number | null,
    order: readonly string[],
  ): { creds: NonNullable<ReturnType<typeof agentCredentials>>; source: CredentialSet; billing: Billing } | undefined {
    for (const set of this.setsFor(userId)) {
      const creds = agentCredentials(set.env, set.keys, order);
      if (creds) return { creds, source: set, billing: { keyOwnerId: set.keyOwnerId, shareId: set.shareId } };
    }
    return undefined;
  }
}
