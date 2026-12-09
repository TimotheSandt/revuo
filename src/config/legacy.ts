import type { DatabaseSync } from "node:sqlite";
import { instanceSecretName } from "../accounts/credentials.js";
import { InstanceSettings } from "../accounts/instance.js";
import type { SecretStore } from "../db/index.js";
import { KNOWN_PROVIDERS } from "../providers/index.js";
import { isProviderId, PROVIDER_IDS } from "../providers/ids.js";

/** Variables de `.env` retirées : clés d'IA, ordre et auteurs se règlent désormais sur le site. */
export const LEGACY_VARS = [...KNOWN_PROVIDERS.map((p) => p.legacyEnvVar), "PROVIDER_ORDER", "ALLOWED_AUTHORS"] as const;

const csv = (v: string | undefined, lower = false) =>
  (v ?? "")
    .split(",")
    .map((s) => (lower ? s.trim().toLowerCase() : s.trim()))
    .filter(Boolean);

export interface LegacyImport {
  /** Variables copiées en base à ce démarrage. */
  imported: string[];
  /** Variables encore présentes mais ignorées : déjà copiées à un démarrage précédent, ou valeur déjà saisie sur le site. */
  ignored: string[];
}

/**
 * Migration des installations antérieures : copie en base, une seule fois, les clés d'IA (chiffrées, identifiants de l'instance),
 * `PROVIDER_ORDER` (ordre de l'instance) et `ALLOWED_AUTHORS` (auteurs de l'instance) encore présents dans l'environnement.
 * Une valeur déjà présente en base n'est jamais écrasée, et une variable déjà copiée ne l'est plus jamais : une clé retirée
 * sur le site ne revient pas au redémarrage. Les valeurs ne sont jamais journalisées, seulement les noms.
 * Un identifiant inconnu dans `PROVIDER_ORDER` bloque le démarrage, comme avant.
 */
export function importLegacyEnv(source: NodeJS.ProcessEnv, db: DatabaseSync, secrets: SecretStore): LegacyImport {
  const out: LegacyImport = { imported: [], ignored: [] };
  const settings = new InstanceSettings(db);
  const order = csv(source.PROVIDER_ORDER);
  const unknown = order.filter((id) => !isProviderId(id));
  if (unknown.length) {
    throw new Error(
      `Configuration invalide : PROVIDER_ORDER: identifiant inconnu ; valeurs possibles : ${PROVIDER_IDS.join(", ")}. ` +
        "Cette variable n'est plus utilisée : corrigez-la pour qu'elle soit copiée en base, ou retirez-la et réglez l'ordre sur le site (page Fournisseurs).",
    );
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const done = new Set(settings.get("legacy_imported") ?? []);
    /** Copie `name` si la base n'a pas encore de valeur et si la variable n'a jamais été copiée. */
    const before = done.size;
    const take = (name: string, present: boolean, write: () => void) => {
      if (done.has(name) || present) {
        out.ignored.push(name);
        // Valeur déjà saisie sur le site : la variable est aussi marquée, pour qu'une clé retirée plus tard ne revienne pas.
        done.add(name);
      } else {
        write();
        out.imported.push(name);
        done.add(name);
      }
    };
    for (const p of KNOWN_PROVIDERS) {
      const v = source[p.legacyEnvVar]?.trim();
      if (v) take(p.legacyEnvVar, secrets.get(instanceSecretName(p.id)) !== undefined, () => secrets.set(instanceSecretName(p.id), v));
    }
    if (order.length) take("PROVIDER_ORDER", settings.get("provider_order") !== undefined, () => settings.set("provider_order", [...new Set(order)]));
    const authors = csv(source.ALLOWED_AUTHORS, true);
    if (authors.length) take("ALLOWED_AUTHORS", settings.get("allowed_authors") !== undefined, () => settings.set("allowed_authors", [...new Set(authors)]));
    if (done.size !== before) settings.set("legacy_imported", [...done]);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return out;
}
