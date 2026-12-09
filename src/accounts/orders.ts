import type { DatabaseSync } from "node:sqlite";
import type { Env } from "../config/env.js";
import { InstanceSettings, usesInstance } from "./instance.js";
import { implicitOrder } from "./provider-instances.js";

/**
 * Ordre de repli par défaut des fournisseurs, réglé sur le site (page Fournisseurs) ; remplace `PROVIDER_ORDER`.
 * Administrateurs et dépôts sans propriétaire : l'ordre de l'instance. Membres : le leur.
 * Sans ordre enregistré : tous les fournisseurs, dans l'ordre de `PROVIDER_IDS` puis les fournisseurs supplémentaires
 * d'un même type (PRV-10) ; seuls ceux qui ont une clé servent.
 * L'ordre propre à un dépôt (page Dépôts) prime sur celui-ci.
 */
export class ProviderOrderStore {
  private readonly instance: InstanceSettings;

  constructor(
    private readonly db: DatabaseSync,
    private readonly env: Pick<Env, "ADMIN_LOGINS" | "WEB_ALLOWED_LOGINS">,
  ) {
    this.instance = new InstanceSettings(db);
  }

  /** Ordre enregistré pour ce compte (celui de l'instance pour un administrateur) ; undefined = ordre implicite. */
  saved(userId: number | null): string[] | undefined {
    if (usesInstance(this.db, this.env, userId)) return this.instance.get("provider_order");
    const r = this.db.prepare("SELECT provider_order FROM users WHERE id = ?").get(userId) as { provider_order: string | null } | undefined;
    return r?.provider_order ? (JSON.parse(r.provider_order) as string[]) : undefined;
  }

  /** Enregistre l'ordre du compte (de l'instance pour un administrateur) ; null ou vide revient à l'ordre implicite. */
  save(userId: number | null, order: string[] | null): void {
    const v = order?.length ? order : null;
    if (usesInstance(this.db, this.env, userId)) this.instance.set("provider_order", v);
    else this.db.prepare("UPDATE users SET provider_order = ? WHERE id = ?").run(v === null ? null : JSON.stringify(v), userId);
  }

  /** Enregistre un ordre vide : aucun fournisseur (après les avoir tous retirés de l'ordre sur le site). */
  saveEmpty(userId: number | null): void {
    if (usesInstance(this.db, this.env, userId)) this.instance.set("provider_order", []);
    else this.db.prepare("UPDATE users SET provider_order = '[]' WHERE id = ?").run(userId);
  }

  /** Ordre par défaut des dépôts de ce compte (null = instance). */
  defaultFor(ownerId: number | null): string[] {
    return this.saved(ownerId) ?? implicitOrder(this.db, usesInstance(this.db, this.env, ownerId) ? null : ownerId);
  }
}
