import type { DatabaseSync } from "node:sqlite";
import type { Env } from "../config/env.js";
import { InstanceSettings, usesInstance } from "./instance.js";

/**
 * USR-05 : auteurs autorisés par défaut pour les dépôts d'un compte, gérés sur le site.
 * Sans liste enregistrée : le login du compte ; pour un administrateur, la liste de l'instance si elle est renseignée.
 * Dépôts de l'instance (sans propriétaire) : la liste de l'instance, réglée par les administrateurs (page Dépôts).
 */
export class AuthorStore {
  private readonly instance: InstanceSettings;

  constructor(
    private readonly db: DatabaseSync,
    private readonly env: Pick<Env, "ADMIN_LOGINS" | "WEB_ALLOWED_LOGINS">,
  ) {
    this.instance = new InstanceSettings(db);
  }

  /** Liste enregistrée sur le site ; undefined = valeur par défaut. */
  saved(userId: number): string[] | undefined {
    const r = this.db.prepare("SELECT allowed_authors FROM users WHERE id = ?").get(userId) as { allowed_authors: string | null } | undefined;
    return r?.allowed_authors ? (JSON.parse(r.allowed_authors) as string[]) : undefined;
  }

  /** Enregistre la liste ; null revient à la valeur par défaut. */
  save(userId: number, authors: string[] | null): void {
    this.db.prepare("UPDATE users SET allowed_authors = ? WHERE id = ?").run(authors === null ? null : JSON.stringify(authors), userId);
  }

  /** Liste de l'instance (dépôts sans propriétaire, valeur par défaut des administrateurs) ; vide = aucune. */
  instanceList(): string[] {
    return this.instance.get("allowed_authors") ?? [];
  }

  /** Enregistre la liste de l'instance ; null ou vide l'efface. */
  saveInstance(authors: string[] | null): void {
    this.instance.set("allowed_authors", authors?.length ? authors : null);
  }

  /** Auteurs autorisés par défaut pour les dépôts de ce compte (null = instance). */
  defaultFor(ownerId: number | null): string[] {
    if (ownerId === null) return this.instanceList();
    const u = this.db.prepare("SELECT login, allowed_authors FROM users WHERE id = ?").get(ownerId) as
      | { login: string; allowed_authors: string | null }
      | undefined;
    if (!u) return this.instanceList();
    if (u.allowed_authors) return JSON.parse(u.allowed_authors) as string[];
    return this.fallback(ownerId, u.login);
  }

  /** Valeur par défaut d'un compte, sans tenir compte de sa liste enregistrée. */
  fallbackFor(userId: number): string[] {
    const u = this.db.prepare("SELECT login FROM users WHERE id = ?").get(userId) as { login: string } | undefined;
    return u ? this.fallback(userId, u.login) : this.instanceList();
  }

  private fallback(userId: number, login: string): string[] {
    const list = this.instanceList();
    return usesInstance(this.db, this.env, userId) && list.length ? list : [login];
  }
}
