import type { DatabaseSync } from "node:sqlite";
import type { Env } from "../config/env.js";
import { envAccounts } from "./users.js";

/**
 * USR-05 : auteurs autorisés par défaut pour les dépôts d'un compte, gérés sur le site.
 * Sans liste enregistrée : le login du compte ; pour un administrateur ou un dépôt de l'instance,
 * `ALLOWED_AUTHORS` de `.env` s'il est renseigné (comportement d'avant les comptes).
 */
export class AuthorStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly env: Pick<Env, "ALLOWED_AUTHORS" | "ADMIN_LOGINS" | "WEB_ALLOWED_LOGINS">,
  ) {}

  /** Liste enregistrée sur le site ; undefined = valeur par défaut. */
  saved(userId: number): string[] | undefined {
    const r = this.db.prepare("SELECT allowed_authors FROM users WHERE id = ?").get(userId) as { allowed_authors: string | null } | undefined;
    return r?.allowed_authors ? (JSON.parse(r.allowed_authors) as string[]) : undefined;
  }

  /** Enregistre la liste ; null revient à la valeur par défaut. */
  save(userId: number, authors: string[] | null): void {
    this.db.prepare("UPDATE users SET allowed_authors = ? WHERE id = ?").run(authors === null ? null : JSON.stringify(authors), userId);
  }

  /** Auteurs autorisés par défaut pour les dépôts de ce compte (null = instance). */
  defaultFor(ownerId: number | null): string[] {
    if (ownerId === null) return this.env.ALLOWED_AUTHORS;
    const u = this.db.prepare("SELECT login, role, allowed_authors FROM users WHERE id = ?").get(ownerId) as
      | { login: string; role: string; allowed_authors: string | null }
      | undefined;
    if (!u) return this.env.ALLOWED_AUTHORS;
    if (u.allowed_authors) return JSON.parse(u.allowed_authors) as string[];
    return this.fallback(u);
  }

  /** Valeur par défaut d'un compte, sans tenir compte de sa liste enregistrée. */
  fallbackFor(userId: number): string[] {
    const u = this.db.prepare("SELECT login, role FROM users WHERE id = ?").get(userId) as { login: string; role: string } | undefined;
    return u ? this.fallback(u) : this.env.ALLOWED_AUTHORS;
  }

  private fallback(u: { login: string; role: string }): string[] {
    const admin = (envAccounts(this.env).get(u.login) ?? u.role) === "admin";
    return admin && this.env.ALLOWED_AUTHORS.length ? this.env.ALLOWED_AUTHORS : [u.login];
  }
}
