import type { DatabaseSync } from "node:sqlite";
import type { Env } from "../config/env.js";
import { InstanceSettings, usesInstance } from "./instance.js";

/**
 * REP-01 : « Tous les dépôts ». Activé (par défaut), tout dépôt où l'app est installée est relu, nouveaux dépôts compris,
 * sauf ceux désactivés un par un. Désactivé, seuls les dépôts ajoutés à la main (ligne dans `repo_settings`) et actifs sont relus.
 * Administrateurs et dépôts sans propriétaire : réglage de l'instance ; membres : le leur.
 */
export class RepoModeStore {
  private readonly instance: InstanceSettings;

  constructor(
    private readonly db: DatabaseSync,
    private readonly env: Pick<Env, "ADMIN_LOGINS" | "WEB_ALLOWED_LOGINS">,
  ) {
    this.instance = new InstanceSettings(db);
  }

  allRepos(userId: number | null): boolean {
    if (usesInstance(this.db, this.env, userId)) return this.instance.get("all_repos")?.[0] !== "off";
    const r = this.db.prepare("SELECT all_repos FROM users WHERE id = ?").get(userId) as { all_repos: number } | undefined;
    return r?.all_repos !== 0;
  }

  setAllRepos(userId: number | null, on: boolean): void {
    if (usesInstance(this.db, this.env, userId)) this.instance.set("all_repos", on ? null : ["off"]);
    else this.db.prepare("UPDATE users SET all_repos = ? WHERE id = ?").run(on ? 1 : 0, userId);
  }
}
