import type { DatabaseSync } from "node:sqlite";
import type { Env } from "../config/env.js";
import type { SecretStore } from "../db/index.js";
import { usesInstance } from "./instance.js";
import { ProviderError } from "../providers/types.js";
import { agentCredentials, buildProviders, isProviderId, KNOWN_PROVIDERS, type Billing, type Provider, type ProviderId, type ProviderKeys } from "../providers/index.js";
import { implicitOrder, instanceType } from "./provider-instances.js";
import { ShareStore, withinLimits } from "./shares.js";

/**
 * Jeu d'identifiants d'IA utilisable pour une revue. `keyOwnerId` null = identifiants de l'instance
 * (clés saisies par un administrateur, serveurs locaux de `.env`) ; `shareId` non null = identifiants partagés par un autre compte (USR-04).
 */
export interface CredentialSet {
  keyOwnerId: number | null;
  shareId: number | null;
  env: Env;
  keys: ProviderKeys;
  /** Fournisseurs de ce jeu (PRV-10), chacun avec ses seuls réglages ; les types non enregistrés y figurent aussi (réglages de `.env`). */
  instances: ProviderInstance[];
  /** Limite mensuelle qui s'applique à ce jeu (null : aucune, dépôts de l'instance). */
  quota?: { kind: "self"; userId: number } | { kind: "share"; shareId: number } | null;
}

/** Fournisseur d'un jeu : identifiant propre au compte, type, et réglages de ce seul fournisseur (rangés sous son type). */
export interface ProviderInstance {
  id: string;
  type: ProviderId;
  keys: ProviderKeys;
}

/** Fournisseur prêt à l'emploi, avec le jeu d'identifiants qui le paie (attribution des coûts et limites). */
export interface SourcedProvider extends Provider {
  readonly source: CredentialSet;
}

/**
 * Réglages d'un fournisseur saisis sur le site, tous chiffrés en base : clé, modèle, URL et en-têtes (Ollama, API compatible),
 * et nom libre donné à l'ajout (affichage seulement).
 */
export type ProviderItem = "key" | "model" | "url" | "headers" | "name" | "type";

/** Tous les réglages d'un fournisseur, pour le retirer d'un coup. */
export const PROVIDER_ITEMS: readonly ProviderItem[] = ["key", "model", "url", "headers", "name", "type"];

const itemPart = (item: ProviderItem) => (item === "key" ? "provider_key" : `provider_${item}`);
/** Réglages de l'instance saisis par un administrateur (WEB-09). */
export const instanceSecretName = (providerId: string, item: ProviderItem = "key") => `${itemPart(item)}:${providerId}`;
/** Réglages propres à un compte (USR-03). */
export const userSecretName = (userId: number, providerId: string, item: ProviderItem = "key") => `user:${userId}:${itemPart(item)}:${providerId}`;

/** Lit tous les réglages de fournisseurs d'une portée (instance ou compte). */
export function providerKeysFrom(secrets: SecretStore, name: (providerId: string, item: ProviderItem) => string): ProviderKeys {
  const keys: ProviderKeys = { models: {}, urls: {}, headers: {} };
  for (const p of KNOWN_PROVIDERS) {
    const k = secrets.get(name(p.id, "key"));
    if (k) keys[p.key] = k;
    const m = secrets.get(name(p.id, "model"));
    if (m) keys.models![p.id] = m;
    if ("urlVar" in p) {
      const u = secrets.get(name(p.id, "url"));
      if (u) keys.urls![p.id] = u;
      const h = secrets.get(name(p.id, "headers"));
      if (h) keys.headers![p.id] = JSON.parse(h) as Record<string, string>;
    }
  }
  for (const k of ["models", "urls", "headers"] as const) if (!Object.keys(keys[k]!).length) delete keys[k];
  return keys;
}

/** Réglages d'un seul fournisseur `id`, rangés sous son type (forme attendue par `buildProviders`). */
export function instanceKeysFrom(secrets: SecretStore, name: (providerId: string, item: ProviderItem) => string, id: string, type: ProviderId): ProviderKeys {
  const p = KNOWN_PROVIDERS.find((k) => k.id === type)!;
  const keys: ProviderKeys = {};
  const k = secrets.get(name(id, "key"));
  if (k) keys[p.key] = k;
  const m = secrets.get(name(id, "model"));
  if (m) keys.models = { [type]: m };
  if ("urlVar" in p) {
    const u = secrets.get(name(id, "url"));
    if (u) keys.urls = { [type]: u };
    const h = secrets.get(name(id, "headers"));
    if (h) keys.headers = { [type]: JSON.parse(h) as Record<string, string> };
  }
  return keys;
}

/**
 * Environnement de l'instance sans ses serveurs locaux (Ollama, API compatible), qui s'utiliseraient sans clé :
 * celui d'un compte membre, et celui des identifiants de l'instance partagés à un membre. Les modèles restent ceux de `.env`.
 */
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

  instanceKeys(): ProviderKeys {
    return providerKeysFrom(this.secrets, instanceSecretName);
  }

  userKeys(userId: number): ProviderKeys {
    return providerKeysFrom(this.secrets, (id, item) => userSecretName(userId, id, item));
  }

  /**
   * Les administrateurs partagent les identifiants de l'instance (comportement d'avant les comptes) ;
   * un compte inconnu ou absent (installation non rattachée) aussi.
   */
  usesInstance(userId: number | null): boolean {
    return usesInstance(this.db, this.env, userId);
  }

  /** Jeu d'identifiants propre au compte (ou à l'instance pour un administrateur). */
  ownSet(userId: number | null): CredentialSet {
    return this.usesInstance(userId)
      ? { keyOwnerId: null, shareId: null, env: this.env, keys: this.instanceKeys(), instances: this.instances(null) }
      : { keyOwnerId: userId, shareId: null, env: withoutLocalServers(this.env), keys: this.userKeys(userId!), instances: this.instances(userId!) };
  }

  /** Fournisseurs d'une portée (null = instance), dans l'ordre implicite : types connus, puis fournisseurs supplémentaires. */
  instances(scope: number | null): ProviderInstance[] {
    const name = (id: string, item: ProviderItem) => (scope === null ? instanceSecretName(id, item) : userSecretName(scope, id, item));
    return implicitOrder(this.db, scope).flatMap((id) => {
      const type = instanceType(this.secrets, (x) => name(x, "type"), id);
      return type ? [{ id, type, keys: instanceKeysFrom(this.secrets, name, id, type) }] : [];
    });
  }

  /**
   * Fournisseurs d'un jeu dans l'ordre `order`. Dans ses propres identifiants, une entrée désigne un fournisseur par son
   * identifiant. Dans un partage reçu, les identifiants sont ceux d'un autre compte et ne veulent rien dire : une entrée
   * désigne alors tous les fournisseurs de ce partage du même type que le fournisseur cité (`types`).
   */
  private resolve(set: CredentialSet, order: readonly string[], types: ReadonlyMap<string, ProviderId>): ProviderInstance[] {
    const out: ProviderInstance[] = [];
    for (const entry of order) {
      const type = types.get(entry) ?? (isProviderId(entry) ? entry : undefined);
      const found = set.shareId === null ? set.instances.filter((i) => i.id === entry) : type ? set.instances.filter((i) => i.type === type) : [];
      for (const i of found) if (!out.includes(i)) out.push(i);
    }
    return out;
  }

  /** Types des fournisseurs du compte, pour lire son ordre dans les jeux partagés. */
  private typesOf(userId: number | null): Map<string, ProviderId> {
    return new Map(this.ownSet(userId).instances.map((i) => [i.id, i.type]));
  }

  /** Construit un fournisseur ; un fournisseur supplémentaire n'utilise jamais l'URL interne de `.env`. */
  private build(set: CredentialSet, i: ProviderInstance): Provider | undefined {
    const [p] = buildProviders(i.id === i.type ? set.env : withoutLocalServers(set.env), i.keys, [i.type]);
    return p && { id: i.id, complete: (req) => p.complete(req) };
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
    const types = this.typesOf(userId);
    return this.setsFor(userId).flatMap((set) =>
      this.resolve(set, order, types)
        .map((i) => this.build(set, i))
        .filter((p): p is Provider => p !== undefined)
        .map(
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
    const types = this.typesOf(userId);
    for (const set of this.setsFor(userId)) {
      // Premier fournisseur Claude de l'ordre, avec ses seuls réglages (PRV-10).
      const claude = this.resolve(set, order, types).find((i) => agentCredentials(i.keys, [i.type]));
      const creds = claude && agentCredentials(claude.keys, [claude.type]);
      if (creds) return { creds, source: set, billing: { keyOwnerId: set.keyOwnerId, shareId: set.shareId } };
    }
    return undefined;
  }
}
