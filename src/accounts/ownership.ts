import type { DatabaseSync } from "node:sqlite";

export interface Installation {
  id: number;
  accountLogin: string;
  /** Compte du site propriétaire ; null = non rattachée (réservée aux administrateurs, identifiants de l'instance). */
  ownerId: number | null;
  /** Propriétaire choisi par un administrateur : jamais remplacé automatiquement. */
  assigned: boolean;
}

interface Row {
  id: number;
  account_login: string;
  owner_id: number | null;
  assigned: number;
}

const COLS = "id, account_login, owner_id, assigned";
const toInst = (r: Row): Installation => ({ id: r.id, accountLogin: r.account_login, ownerId: r.owner_id, assigned: r.assigned === 1 });

/**
 * USR-02 : rattachement des installations de l'app GitHub (donc des dépôts) aux comptes du site.
 * L'app n'est installée qu'une fois par compte ou organisation GitHub : le propriétaire d'un dépôt
 * (`owner/nom`) désigne son installation.
 */
export class OwnershipStore {
  constructor(private readonly db: DatabaseSync) {}

  /** Compte actif du site portant ce login, s'il existe. */
  private activeUser(login: string | undefined): number | null {
    if (!login) return null;
    const r = this.db.prepare("SELECT id FROM users WHERE login = ? AND status = 'active'").get(login.toLowerCase()) as { id: number } | undefined;
    return r?.id ?? null;
  }

  get(id: number): Installation | undefined {
    const r = this.db.prepare(`SELECT ${COLS} FROM installations WHERE id = ?`).get(id) as Row | undefined;
    return r ? toInst(r) : undefined;
  }

  byAccount(accountLogin: string): Installation | undefined {
    const r = this.db.prepare(`SELECT ${COLS} FROM installations WHERE account_login = ?`).get(accountLogin.toLowerCase()) as Row | undefined;
    return r ? toInst(r) : undefined;
  }

  list(): Installation[] {
    return (this.db.prepare(`SELECT ${COLS} FROM installations ORDER BY account_login`).all() as unknown as Row[]).map(toInst);
  }

  /**
   * Installation vue (webhook, liste des dépôts). À la création, le propriétaire est la personne qui a installé l'app
   * (`sender`) si elle a un compte actif, sinon le compte du site qui porte le nom du compte GitHub d'installation.
   * Un propriétaire déjà fixé n'est jamais changé ici.
   */
  record(id: number, accountLogin: string, senderLogin?: string): Installation {
    const account = accountLogin.toLowerCase();
    this.db
      .prepare(
        `INSERT INTO installations (id, account_login, owner_id) VALUES (?,?,?)
         ON CONFLICT(id) DO UPDATE SET account_login = excluded.account_login,
           owner_id = CASE WHEN installations.assigned = 1 THEN installations.owner_id ELSE coalesce(installations.owner_id, excluded.owner_id) END`,
      )
      .run(id, account, this.activeUser(senderLogin) ?? this.activeUser(account));
    return this.get(id)!;
  }

  remove(id: number): void {
    this.db.prepare("DELETE FROM installations WHERE id = ?").run(id);
  }

  /** Changement de propriétaire par un administrateur (null = détacher). */
  assign(id: number, ownerId: number | null): void {
    this.db.prepare("UPDATE installations SET owner_id = ?, assigned = 1 WHERE id = ?").run(ownerId, id);
  }

  /**
   * Propriétaire effectif d'une installation. Une installation non rattachée l'est au premier compte actif
   * qui porte le nom du compte GitHub d'installation (inscription postérieure à l'installation).
   */
  ownerOf(id: number, accountLogin: string): number | null {
    const known = this.get(id);
    // Compte GitHub renommé : le nouveau nom est enregistré (le propriétaire est conservé) pour que ses dépôts restent rattachés.
    const inst = known && known.accountLogin === accountLogin.toLowerCase() ? known : this.record(id, accountLogin);
    if (inst.ownerId !== null || inst.assigned) return inst.ownerId;
    const claim = this.activeUser(inst.accountLogin);
    if (claim !== null) this.db.prepare("UPDATE installations SET owner_id = ? WHERE id = ? AND owner_id IS NULL").run(claim, id);
    return claim;
  }

  /** Propriétaire effectif du dépôt `owner/nom` (undefined : installation inconnue). */
  ownerOfRepo(repo: string): number | null | undefined {
    const inst = this.byAccount(repo.split("/")[0] ?? "");
    return inst ? this.ownerOf(inst.id, inst.accountLogin) : undefined;
  }
}
