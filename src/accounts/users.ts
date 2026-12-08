import type { DatabaseSync } from "node:sqlite";
import type { Env } from "../config/env.js";

export type Role = "admin" | "member";
export type UserStatus = "pending" | "active" | "suspended" | "rejected";

export interface User {
  id: number;
  login: string;
  githubId: number | null;
  role: Role;
  status: UserStatus;
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
}

interface Row {
  id: number;
  login: string;
  github_id: number | null;
  role: string;
  status: string;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

const toUser = (r: Row): User => ({
  id: r.id,
  login: r.login,
  githubId: r.github_id,
  role: r.role as Role,
  status: r.status as UserStatus,
  createdAt: r.created_at,
  decidedAt: r.decided_at,
  decidedBy: r.decided_by,
});

/** Comptes déclarés dans l'environnement : ils sont toujours actifs et ne peuvent pas être modifiés depuis le site. */
export function envAccounts(env: Pick<Env, "ADMIN_LOGINS" | "WEB_ALLOWED_LOGINS">): Map<string, Role> {
  const m = new Map<string, Role>();
  // Sans ADMIN_LOGINS, les comptes de WEB_ALLOWED_LOGINS restent administrateurs (comportement d'avant les comptes).
  const adminByDefault = env.ADMIN_LOGINS.length === 0;
  for (const l of env.WEB_ALLOWED_LOGINS) m.set(l, adminByDefault ? "admin" : "member");
  for (const l of env.ADMIN_LOGINS) m.set(l, "admin");
  return m;
}

export type LoginOutcome =
  | { kind: "ok"; user: User }
  | { kind: "pending"; user: User }
  | { kind: "refused"; reason: "closed" | "suspended" | "rejected" };

/** USR-01 : comptes du site (inscription par GitHub, validation par un administrateur). */
export class UserStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly env: Pick<Env, "ADMIN_LOGINS" | "WEB_ALLOWED_LOGINS" | "SIGNUP_MODE">,
  ) {}

  private row(sql: string, ...args: (string | number)[]): User | undefined {
    const r = this.db.prepare(sql).get(...args) as Row | undefined;
    return r ? toUser(r) : undefined;
  }

  byId(id: number): User | undefined {
    return this.row("SELECT * FROM users WHERE id = ?", id);
  }

  byLogin(login: string): User | undefined {
    return this.row("SELECT * FROM users WHERE login = ?", login.toLowerCase());
  }

  list(): User[] {
    return (this.db.prepare("SELECT * FROM users ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, login").all() as unknown as Row[]).map(toUser);
  }

  pendingCount(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM users WHERE status = 'pending'").get() as { n: number }).n);
  }

  /** Le compte est-il déclaré dans `.env` (et donc non modifiable depuis le site) ? */
  fromEnv(login: string): Role | undefined {
    return envAccounts(this.env).get(login.toLowerCase());
  }

  /**
   * Compte autorisé à utiliser le site maintenant. Un compte déclaré dans `.env` l'est toujours, avec le rôle de `.env` ;
   * un compte créé par `.env` puis retiré de `.env` ne l'est plus (comme avant les comptes).
   */
  effective(login: string): User | undefined {
    const u = this.byLogin(login);
    if (!u) return undefined;
    const envRole = this.fromEnv(login);
    if (envRole) return { ...u, role: envRole, status: "active" };
    if (u.status !== "active" || this.wasEnvOnly(u)) return undefined;
    return u;
  }

  /** Compte créé à partir de `.env` (decided_by = 'env') : il dépend de `.env`. */
  private wasEnvOnly(u: User): boolean {
    return u.decidedBy === "env";
  }

  /** Compte créé par `.env` puis retiré de `.env` : inactif tant qu'un administrateur ne l'a pas réactivé. */
  envOrphan(u: User): boolean {
    return this.wasEnvOnly(u) && !this.fromEnv(u.login);
  }

  /**
   * Connexion GitHub réussie : retrouve ou crée le compte selon SIGNUP_MODE.
   * L'identifiant GitHub numérique fait foi (un changement de login GitHub suit le compte).
   */
  onLogin(login: string, githubId: number): LoginOutcome {
    const l = login.toLowerCase();
    const envRole = this.fromEnv(l);
    this.db.exec("BEGIN IMMEDIATE");
    let u: User | undefined;
    try {
      u = this.row("SELECT * FROM users WHERE github_id = ?", githubId);
      const holder = this.byLogin(l);
      if (!u && holder && holder.githubId === null) {
        // Compte de .env créé avant sa première connexion : il reçoit son identifiant GitHub.
        this.db.prepare("UPDATE users SET github_id = ? WHERE id = ?").run(githubId, holder.id);
        u = this.byId(holder.id);
      } else if (holder && holder.id !== u?.id) {
        // Login libéré sur GitHub puis repris par un autre compte : l'ancien compte est mis de côté sous un nom
        // qui n'est pas un login GitHub valide, avec ses facteurs ; le nouveau titulaire n'en hérite rien.
        this.renameLogin(holder, `~${holder.githubId ?? `u${holder.id}`}`);
      }
      // Changement de login GitHub : le compte, ses facteurs de second facteur et ses sessions suivent l'identifiant numérique.
      if (u && u.login !== l) {
        this.renameLogin(u, l);
        u = this.byId(u.id);
      }
      if (envRole && u && u.status !== "active") {
        // Statut effectif enregistré : propriété des installations, partages et page Comptes voient un compte actif.
        this.db.prepare("UPDATE users SET status = 'active', decided_at = datetime('now'), decided_by = 'env' WHERE id = ?").run(u.id);
        u = this.byId(u.id);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    if (envRole) {
      if (!u) u = this.insert(l, githubId, envRole, "active", "env");
      return { kind: "ok", user: { ...u, role: envRole, status: "active" } };
    }
    if (!u) {
      if (this.env.SIGNUP_MODE === "closed") return { kind: "refused", reason: "closed" };
      const status: UserStatus = this.env.SIGNUP_MODE === "open" ? "active" : "pending";
      u = this.insert(l, githubId, "member", status, this.env.SIGNUP_MODE === "open" ? "signup" : null);
    }
    if (this.wasEnvOnly(u)) return { kind: "refused", reason: "closed" };
    if (u.status === "pending") return { kind: "pending", user: u };
    if (u.status === "suspended" || u.status === "rejected") return { kind: "refused", reason: u.status };
    return { kind: "ok", user: u };
  }

  /** Renomme un compte et ce qui est rangé sous son login (facteurs) ; ses sessions sont fermées. À appeler dans une transaction. */
  private renameLogin(u: User, to: string): void {
    this.db.prepare("UPDATE users SET login = ? WHERE id = ?").run(to, u.id);
    for (const table of ["mfa_totp", "mfa_backup_codes", "mfa_passkeys"]) {
      this.db.prepare(`UPDATE ${table} SET login = ? WHERE login = ?`).run(to, u.login);
    }
    this.db.prepare("DELETE FROM sessions WHERE login = ?").run(u.login);
  }

  private insert(login: string, githubId: number, role: Role, status: UserStatus, decidedBy: string | null): User {
    const r = this.db
      .prepare(
        `INSERT INTO users (login, github_id, role, status, decided_at, decided_by)
         VALUES (?,?,?,?, CASE WHEN ? IS NULL THEN NULL ELSE datetime('now') END, ?) RETURNING *`,
      )
      .get(login, githubId, role, status, decidedBy, decidedBy) as unknown as Row;
    return toUser(r);
  }

  /** Décision d'un administrateur. Refusée pour un compte déclaré dans `.env`. */
  decide(id: number, change: { status?: UserStatus; role?: Role }, by: string): User {
    const u = this.byId(id);
    if (!u) throw new AccountError("Compte introuvable.");
    // Un compte retiré de .env redevient un compte ordinaire dès qu'un administrateur décide pour lui.
    if (this.fromEnv(u.login)) throw new AccountError("Compte défini dans .env : modifiez .env.");
    const role = change.role ?? u.role;
    const status = change.status ?? u.status;
    this.db
      .prepare("UPDATE users SET role = ?, status = ?, decided_at = datetime('now'), decided_by = ? WHERE id = ?")
      .run(role, status, by.toLowerCase(), id);
    return this.byId(id)!;
  }
}

export class AccountError extends Error {}
