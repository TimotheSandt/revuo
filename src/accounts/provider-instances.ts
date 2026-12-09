import type { DatabaseSync } from "node:sqlite";
import type { SecretStore } from "../db/index.js";
import { isProviderId, PROVIDER_IDS, type ProviderId } from "../providers/ids.js";

/**
 * PRV-10 : plusieurs fournisseurs du même type par compte. Chaque fournisseur a un identifiant propre au compte :
 * le premier d'un type porte l'identifiant du type (`ollama`, comme avant, ce qui garde les réglages et ordres existants),
 * les suivants `ollama-2`, `ollama-3`… Son type est enregistré avec ses réglages (`provider_type:<id>`) ; pour un
 * identifiant qui est un type, il va de soi.
 */
export const INSTANCE_ID = /^[a-z][a-z0-9-]{0,40}$/;

/** Réglages d'un fournisseur dans la table `secrets` : `provider_<réglage>:<id>`, préfixé de `user:<n>:` pour un compte. */
const NAME = /^(?:user:\d+:)?provider_(?:key|model|url|headers|name|type):(.+)$/;

/** Préfixe des réglages d'une portée : null = instance. */
const prefixOf = (userId: number | null) => (userId === null ? "provider_" : `user:${userId}:provider_`);

/**
 * Identifiants des fournisseurs enregistrés dans une portée, dans l'ordre de création (premier réglage écrit).
 * Seuls les noms des secrets sont lus, jamais leurs valeurs.
 */
export function storedInstanceIds(db: DatabaseSync, userId: number | null): string[] {
  const prefix = prefixOf(userId);
  const rows = db.prepare("SELECT name FROM secrets WHERE substr(name, 1, ?) = ? ORDER BY rowid").all(prefix.length, prefix) as { name: string }[];
  const ids: string[] = [];
  for (const { name } of rows) {
    const id = NAME.exec(name)?.[1];
    if (id && INSTANCE_ID.test(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** Type d'un fournisseur : celui enregistré, sinon l'identifiant lui-même s'il est un type. */
export function instanceType(secrets: SecretStore, secretName: (id: string) => string, id: string): ProviderId | undefined {
  const stored = secrets.get(secretName(id));
  if (stored !== undefined) return isProviderId(stored) ? stored : undefined;
  return isProviderId(id) ? id : undefined;
}

/** Nouvel identifiant pour un fournisseur de ce type : le type s'il est libre, sinon `<type>-2`, `<type>-3`… */
export function newInstanceId(type: ProviderId, taken: readonly string[]): string {
  if (!taken.includes(type)) return type;
  for (let n = 2; ; n++) if (!taken.includes(`${type}-${n}`)) return `${type}-${n}`;
}

/**
 * Ordre implicite d'une portée sans ordre enregistré : tous les types (ordre historique), puis les fournisseurs
 * supplémentaires dans l'ordre de leur création.
 */
export function implicitOrder(db: DatabaseSync, userId: number | null): string[] {
  const extra = storedInstanceIds(db, userId).filter((id) => !(PROVIDER_IDS as readonly string[]).includes(id));
  return [...PROVIDER_IDS, ...extra];
}
