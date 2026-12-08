import type { DatabaseSync } from "node:sqlite";

/** Limites mensuelles (mois civil UTC) ; null = sans limite. */
export interface Limits {
  maxCalls: number | null;
  maxCostUsd: number | null;
}

/** Consommation du mois en cours. Un appel sans coût connu (abonnement Claude) ne compte que dans `calls`. */
export interface MonthUsage {
  calls: number;
  costUsd: number;
}

export interface Share extends Limits {
  id: number;
  ownerId: number;
  ownerLogin: string;
  granteeId: number;
  granteeLogin: string;
  createdAt: string;
}

interface ShareRow {
  id: number;
  owner_id: number;
  owner_login: string;
  grantee_id: number;
  grantee_login: string;
  max_calls: number | null;
  max_cost_usd: number | null;
  created_at: string;
}

const toShare = (r: ShareRow): Share => ({
  id: r.id,
  ownerId: r.owner_id,
  ownerLogin: r.owner_login,
  granteeId: r.grantee_id,
  granteeLogin: r.grantee_login,
  maxCalls: r.max_calls,
  maxCostUsd: r.max_cost_usd,
  createdAt: r.created_at,
});

const SHARE_SELECT = `SELECT s.id, s.owner_id, o.login AS owner_login, s.grantee_id, g.login AS grantee_login, s.max_calls, s.max_cost_usd, s.created_at
  FROM key_shares s JOIN users o ON o.id = s.owner_id JOIN users g ON g.id = s.grantee_id`;

/** Début du mois civil UTC de `now`, au format des dates SQLite (« AAAA-MM-JJ HH:MM:SS »). */
export function monthStart(now: number): string {
  const d = new Date(now);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01 00:00:00`;
}

/** Une limite est atteinte quand la consommation du mois l'égale ou la dépasse. */
export function withinLimits(l: Limits, u: MonthUsage): boolean {
  return (l.maxCalls === null || u.calls < l.maxCalls) && (l.maxCostUsd === null || u.costUsd < l.maxCostUsd);
}

export class ShareError extends Error {}

/** USR-04 : partage d'identifiants d'IA vers des comptes choisis, limites pour soi et par partage. */
export class ShareStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number = Date.now,
  ) {}

  get(id: number): Share | undefined {
    const r = this.db.prepare(`${SHARE_SELECT} WHERE s.id = ?`).get(id) as ShareRow | undefined;
    return r ? toShare(r) : undefined;
  }

  /** Partages consentis par un compte. */
  given(ownerId: number): Share[] {
    return (this.db.prepare(`${SHARE_SELECT} WHERE s.owner_id = ? ORDER BY g.login`).all(ownerId) as unknown as ShareRow[]).map(toShare);
  }

  /** Partages reçus par un compte, dans l'ordre où ils sont essayés (le plus ancien d'abord). */
  received(granteeId: number): Share[] {
    return (this.db.prepare(`${SHARE_SELECT} WHERE s.grantee_id = ? ORDER BY s.id`).all(granteeId) as unknown as ShareRow[]).map(toShare);
  }

  /** Partages reçus utilisables : compte qui partage toujours actif. */
  activeReceived(granteeId: number): Share[] {
    return (
      this.db
        .prepare(`${SHARE_SELECT} WHERE s.grantee_id = ? AND o.status = 'active' ORDER BY s.id`)
        .all(granteeId) as unknown as ShareRow[]
    ).map(toShare);
  }

  /** Crée ou met à jour le partage de `ownerId` vers `granteeLogin`. */
  upsert(ownerId: number, granteeLogin: string, limits: Limits): Share {
    const g = this.db.prepare("SELECT id, status FROM users WHERE login = ?").get(granteeLogin.toLowerCase()) as { id: number; status: string } | undefined;
    if (!g || g.status !== "active") throw new ShareError("Aucun compte actif ne porte ce login.");
    if (g.id === ownerId) throw new ShareError("Vous utilisez déjà vos propres identifiants.");
    const r = this.db
      .prepare(
        `INSERT INTO key_shares (owner_id, grantee_id, max_calls, max_cost_usd) VALUES (?,?,?,?)
         ON CONFLICT(owner_id, grantee_id) DO UPDATE SET max_calls = excluded.max_calls, max_cost_usd = excluded.max_cost_usd
         RETURNING id`,
      )
      .get(ownerId, g.id, limits.maxCalls, limits.maxCostUsd) as { id: number };
    return this.get(r.id)!;
  }

  /** Retire un partage ; seul le compte qui partage (ou celui qui reçoit, pour y renoncer) le peut. */
  remove(id: number, byUserId: number): boolean {
    return Number(this.db.prepare("DELETE FROM key_shares WHERE id = ? AND (owner_id = ? OR grantee_id = ?)").run(id, byUserId, byUserId).changes) > 0;
  }

  selfLimits(userId: number): Limits {
    const r = this.db.prepare("SELECT max_calls, max_cost_usd FROM users WHERE id = ?").get(userId) as { max_calls: number | null; max_cost_usd: number | null } | undefined;
    return { maxCalls: r?.max_calls ?? null, maxCostUsd: r?.max_cost_usd ?? null };
  }

  setSelfLimits(userId: number, l: Limits): void {
    this.db.prepare("UPDATE users SET max_calls = ?, max_cost_usd = ? WHERE id = ?").run(l.maxCalls, l.maxCostUsd, userId);
  }

  private usage(where: string, arg: number): MonthUsage {
    const r = this.db
      .prepare(`SELECT COUNT(*) AS calls, coalesce(SUM(cost_usd), 0) AS cost FROM reviews WHERE provider IS NOT NULL AND started_at >= ? AND ${where}`)
      .get(monthStart(this.now()), arg) as { calls: number; cost: number };
    return { calls: Number(r.calls), costUsd: Number(r.cost) };
  }

  /** Consommation du mois des dépôts d'un compte avec ses propres identifiants. */
  selfUsage(userId: number): MonthUsage {
    return this.usage("owner_id = ? AND share_id IS NULL", userId);
  }

  /** Consommation du mois à travers un partage. */
  shareUsage(shareId: number): MonthUsage {
    return this.usage("share_id = ?", shareId);
  }
}
