import type { DatabaseSync } from "node:sqlite";
import type { Env } from "../config/env.js";
import { envAccounts } from "./users.js";

/**
 * Réglages de l'instance enregistrés sur le site (remplacent `ALLOWED_AUTHORS` et `PROVIDER_ORDER` de `.env`) ;
 * `all_repos` : `["off"]` quand « Tous les dépôts » est désactivé pour l'instance (absent = activé) ;
 * `legacy_imported` : variables de `.env` déjà copiées en base, jamais recopiées (src/config/legacy.ts).
 */
export type InstanceSettingName = "allowed_authors" | "provider_order" | "legacy_imported" | "all_repos";

/** Réglages de l'instance (table `instance_settings`), valeurs en JSON. */
export class InstanceSettings {
  constructor(private readonly db: DatabaseSync) {}

  get(name: InstanceSettingName): string[] | undefined {
    const r = this.db.prepare("SELECT value FROM instance_settings WHERE name = ?").get(name) as { value: string } | undefined;
    return r ? (JSON.parse(r.value) as string[]) : undefined;
  }

  /** Enregistre la valeur ; null revient à la valeur par défaut. */
  set(name: InstanceSettingName, value: string[] | null): void {
    if (value === null) {
      this.db.prepare("DELETE FROM instance_settings WHERE name = ?").run(name);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO instance_settings (name, value) VALUES (?, ?)
         ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
      )
      .run(name, JSON.stringify(value));
  }
}

/**
 * Le compte utilise-t-il les réglages et identifiants de l'instance ? Oui pour un administrateur (rôle de `.env` prioritaire),
 * un compte inconnu ou l'absence de compte (installation non rattachée).
 */
export function usesInstance(db: DatabaseSync, env: Pick<Env, "ADMIN_LOGINS" | "WEB_ALLOWED_LOGINS">, userId: number | null): boolean {
  if (userId === null) return true;
  const r = db.prepare("SELECT login, role FROM users WHERE id = ?").get(userId) as { login: string; role: string } | undefined;
  if (!r) return true;
  return (envAccounts(env).get(r.login) ?? r.role) === "admin";
}
