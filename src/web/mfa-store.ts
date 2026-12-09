import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { decrypt, encrypt } from "../config/crypto.js";
import { base32Encode } from "./totp.js";

export interface Passkey {
  credentialId: string;
  publicKey: Uint8Array;
  counter: number;
  transports: string[];
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const normalizeCode = (c: string) => c.replace(/[\s-]/g, "").toLowerCase();

/** Facteurs de second niveau : TOTP (secret chiffré), codes de secours (empreintes), passkeys. */
export class MfaStore {
  private depth = 0;

  constructor(
    private readonly db: DatabaseSync,
    private readonly masterKey: string,
    private readonly now: () => number = Date.now,
  ) {}

  totp(login: string): { secret: string; confirmed: boolean; lastStep: number } | undefined {
    const row = this.db.prepare("SELECT secret_encrypted, confirmed, last_step FROM mfa_totp WHERE login = ?").get(login) as
      | { secret_encrypted: string; confirmed: number; last_step: number }
      | undefined;
    return row ? { secret: decrypt(row.secret_encrypted, this.masterKey), confirmed: row.confirmed === 1, lastStep: row.last_step } : undefined;
  }

  /** Mémorise le dernier pas accepté (un code ne sert qu'une fois) ; false si un pas égal ou plus récent a déjà servi. */
  useTotpStep(login: string, step: number): boolean {
    return Number(this.db.prepare("UPDATE mfa_totp SET last_step = ? WHERE login = ? AND last_step < ?").run(step, login, step).changes) > 0;
  }

  deleteTotp(login: string): void {
    this.db.prepare("DELETE FROM mfa_totp WHERE login = ?").run(login);
  }

  /** Remplace les codes de secours ; retourne les 10 nouveaux codes en clair (affichés une seule fois). */
  regenerateBackupCodes(login: string): string[] {
    // 80 bits aléatoires par code (au-delà des 64 bits recommandés par le NIST SP 800-63B), en 4 groupes lisibles.
    const codes = Array.from({ length: 10 }, () => base32Encode(randomBytes(10)).toLowerCase().match(/.{4}/g)!.join("-"));
    this.tx(() => {
      this.db.prepare("DELETE FROM mfa_backup_codes WHERE login = ?").run(login);
      const st = this.db.prepare("INSERT INTO mfa_backup_codes (login, code_hash) VALUES (?, ?)");
      for (const c of codes) st.run(login, sha(normalizeCode(c)));
    });
    return codes;
  }

  /** Consomme un code de secours ; true s'il était valide et inutilisé. */
  useBackupCode(login: string, code: string): boolean {
    const r = this.db
      .prepare("UPDATE mfa_backup_codes SET used_at = ? WHERE login = ? AND code_hash = ? AND used_at IS NULL")
      .run(this.now(), login, sha(normalizeCode(code)));
    return Number(r.changes) > 0;
  }

  /** true si le code appartient à ce compte et n'a pas servi (sans le consommer). */
  isUnusedBackupCode(login: string, code: string): boolean {
    return (
      this.db.prepare("SELECT 1 FROM mfa_backup_codes WHERE login = ? AND code_hash = ? AND used_at IS NULL").get(login, sha(normalizeCode(code))) !==
      undefined
    );
  }

  remainingBackupCodes(login: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM mfa_backup_codes WHERE login = ? AND used_at IS NULL").get(login) as { n: number };
    return Number(row.n);
  }

  passkeys(login: string): Passkey[] {
    const rows = this.db
      .prepare("SELECT credential_id, public_key, counter, transports, name, created_at, last_used_at FROM mfa_passkeys WHERE login = ? ORDER BY created_at")
      .all(login) as { credential_id: string; public_key: string; counter: number; transports: string; name: string; created_at: number; last_used_at: number | null }[];
    return rows.map((r) => ({
      credentialId: r.credential_id,
      publicKey: new Uint8Array(Buffer.from(r.public_key, "base64url")),
      counter: Number(r.counter),
      transports: JSON.parse(r.transports) as string[],
      name: r.name,
      createdAt: Number(r.created_at),
      lastUsedAt: r.last_used_at === null ? null : Number(r.last_used_at),
    }));
  }

  addPasskey(login: string, p: { credentialId: string; publicKey: Uint8Array; counter: number; transports: string[]; name: string }): void {
    this.db
      .prepare("INSERT INTO mfa_passkeys (credential_id, login, public_key, counter, transports, name, created_at) VALUES (?,?,?,?,?,?,?)")
      .run(p.credentialId, login, Buffer.from(p.publicKey).toString("base64url"), p.counter, JSON.stringify(p.transports), p.name.slice(0, 60), this.now());
  }

  /**
   * Met à jour le compteur sans jamais le faire reculer (deux connexions simultanées).
   * false si la passkey n'existe plus ou si le compteur n'avance pas (0 → 0 accepté : authentificateurs sans compteur).
   */
  touchPasskey(credentialId: string, counter: number): boolean {
    const r = this.db
      .prepare("UPDATE mfa_passkeys SET counter = ?, last_used_at = ? WHERE credential_id = ? AND (counter < ? OR (counter = 0 AND ? = 0))")
      .run(counter, this.now(), credentialId, counter, counter);
    return Number(r.changes) > 0;
  }

  /** Remplace le secret TOTP par un secret déjà vérifié, en une écriture. */
  replaceTotp(login: string, secret: string, step: number): void {
    this.db
      .prepare(
        `INSERT INTO mfa_totp (login, secret_encrypted, confirmed, last_step) VALUES (?, ?, 1, ?)
         ON CONFLICT(login) DO UPDATE SET secret_encrypted = excluded.secret_encrypted, confirmed = 1, last_step = excluded.last_step`,
      )
      .run(login, encrypt(secret, this.masterKey), step);
  }

  /** Exécute `fn` dans une transaction immédiate (verrou d'écriture pris d'emblée, y compris face au CLI). */
  tx<T>(fn: () => T): T {
    // Réentrant : un appel imbriqué s'exécute dans la transaction englobante.
    if (this.depth > 0) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.depth++;
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    } finally {
      this.depth--;
    }
  }

  deletePasskey(login: string, credentialId: string): boolean {
    return Number(this.db.prepare("DELETE FROM mfa_passkeys WHERE login = ? AND credential_id = ?").run(login, credentialId).changes) > 0;
  }

  /** Au moins un facteur utilisable : TOTP confirmé ou passkey. */
  hasFactor(login: string): boolean {
    return this.totp(login)?.confirmed === true || this.passkeys(login).length > 0;
  }

  /** Efface tous les facteurs et sessions d'un compte (procédure de récupération) ; retourne les lignes supprimées par nature. */
  resetAll(login: string): { factors: number; sessions: number } {
    return this.tx(() => {
      const del = (t: string) => Number(this.db.prepare(`DELETE FROM ${t} WHERE login = ?`).run(login).changes);
      const factors = del("mfa_totp") + del("mfa_backup_codes") + del("mfa_passkeys");
      return { factors, sessions: del("sessions") };
    });
  }
}
