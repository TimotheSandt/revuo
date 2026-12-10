import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { decrypt, encrypt } from "../config/crypto.js";

/** Migration : SQL, ou fonction pour une étape qui doit vérifier l'état de la base. */
type Migration = string | ((db: DatabaseSync) => void);

/** Ajoute une colonne si elle manque (migration rejouable sans erreur). */
function addColumnIfMissing(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

const MIGRATIONS: Migration[] = [
  `CREATE TABLE secrets (
     name TEXT PRIMARY KEY,
     value_encrypted TEXT NOT NULL,
     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  `CREATE TABLE reviews (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     repo TEXT NOT NULL,
     pr_number INTEGER NOT NULL,
     head_sha TEXT NOT NULL,
     trigger TEXT NOT NULL,
     status TEXT NOT NULL,
     provider TEXT,
     model TEXT,
     input_tokens INTEGER,
     output_tokens INTEGER,
     cost_usd REAL,
     summary TEXT,
     error TEXT,
     started_at TEXT NOT NULL DEFAULT (datetime('now')),
     finished_at TEXT
   );
   CREATE INDEX idx_reviews_pr ON reviews(repo, pr_number);
   CREATE TABLE findings (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     review_id INTEGER NOT NULL REFERENCES reviews(id),
     path TEXT NOT NULL,
     line INTEGER NOT NULL,
     severity TEXT NOT NULL,
     title TEXT NOT NULL,
     placed INTEGER NOT NULL
   );
   CREATE TABLE deliveries (
     id TEXT PRIMARY KEY,
     received_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  `CREATE TABLE sessions (
     id_hash TEXT PRIMARY KEY,
     login TEXT NOT NULL,
     github_id INTEGER NOT NULL,
     csrf TEXT NOT NULL,
     mfa_ok INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL
   );
   CREATE INDEX idx_sessions_login ON sessions(login);
   CREATE TABLE mfa_totp (
     login TEXT PRIMARY KEY,
     secret_encrypted TEXT NOT NULL,
     confirmed INTEGER NOT NULL DEFAULT 0,
     last_step INTEGER NOT NULL DEFAULT 0
   );
   CREATE TABLE mfa_backup_codes (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     login TEXT NOT NULL,
     code_hash TEXT NOT NULL,
     used_at INTEGER
   );
   CREATE TABLE mfa_passkeys (
     credential_id TEXT PRIMARY KEY,
     login TEXT NOT NULL,
     public_key TEXT NOT NULL,
     counter INTEGER NOT NULL,
     transports TEXT NOT NULL DEFAULT '[]',
     name TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     last_used_at INTEGER
   )`,
  `CREATE TABLE repo_settings (
     repo TEXT PRIMARY KEY,
     enabled INTEGER NOT NULL DEFAULT 1,
     allowed_authors TEXT,
     target_branches TEXT,
     language TEXT,
     instructions TEXT,
     publish_mode TEXT,
     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  // kind : 'review' (revue publiée) ou 'question' (réponse à une mention), pour le suivi des coûts.
  `ALTER TABLE reviews ADD COLUMN kind TEXT NOT NULL DEFAULT 'review';
   CREATE INDEX idx_reviews_started ON reviews(started_at)`,
  `ALTER TABLE repo_settings ADD COLUMN review_strategy TEXT`,
  // done = 0 : livraison en cours de traitement ; oubliée au redémarrage si le processus s'est arrêté avant la fin.
  (db) => addColumnIfMissing(db, "deliveries", "done", "INTEGER NOT NULL DEFAULT 1"),
  // PRV-08 : ordre de repli des fournisseurs propre au dépôt (tableau JSON d'identifiants), NULL = PROVIDER_ORDER.
  (db) => addColumnIfMissing(db, "repo_settings", "provider_order", "TEXT"),
  // USR-01 : comptes du site. github_id fait foi ; decided_by = 'env' pour un compte créé depuis .env.
  `CREATE TABLE users (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     login TEXT NOT NULL UNIQUE,
     github_id INTEGER UNIQUE,
     role TEXT NOT NULL CHECK (role IN ('admin','member')),
     status TEXT NOT NULL CHECK (status IN ('pending','active','suspended','rejected')),
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     decided_at TEXT,
     decided_by TEXT
   )`,
  // USR-02 : installations de l'app rattachées à un compte (NULL = instance, réservée aux administrateurs),
  // et compte propriétaire du dépôt au moment de chaque revue (cloisonnement de l'historique et des coûts).
  `CREATE TABLE installations (
     id INTEGER PRIMARY KEY,
     account_login TEXT NOT NULL,
     owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
     -- 1 : propriétaire choisi par un administrateur (jamais remplacé automatiquement, même NULL)
     assigned INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   );
   CREATE INDEX idx_installations_account ON installations(account_login);
   ALTER TABLE reviews ADD COLUMN owner_id INTEGER;
   CREATE INDEX idx_reviews_owner ON reviews(owner_id)`,
  // USR-04 : partage d'identifiants vers un compte choisi, limites mensuelles (NULL = sans limite) pour soi et par partage ;
  // chaque appel garde le compte dont les identifiants l'ont payé (NULL = instance) et le partage utilisé.
  `CREATE TABLE key_shares (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     grantee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     max_calls INTEGER CHECK (max_calls IS NULL OR max_calls >= 0),
     max_cost_usd REAL CHECK (max_cost_usd IS NULL OR max_cost_usd >= 0),
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     UNIQUE (owner_id, grantee_id),
     CHECK (owner_id <> grantee_id)
   );
   ALTER TABLE users ADD COLUMN max_calls INTEGER;
   ALTER TABLE users ADD COLUMN max_cost_usd REAL;
   ALTER TABLE reviews ADD COLUMN key_owner_id INTEGER;
   ALTER TABLE reviews ADD COLUMN share_id INTEGER;
   CREATE INDEX idx_reviews_share ON reviews(share_id)`,
  // USR-05 : auteurs autorisés par défaut pour les dépôts du compte (tableau JSON de logins), NULL = valeur par défaut.
  `ALTER TABLE users ADD COLUMN allowed_authors TEXT`,
  // Réglages de l'instance sur le site (auteurs des dépôts sans propriétaire, ordre des fournisseurs), qui remplacent
  // ALLOWED_AUTHORS et PROVIDER_ORDER de .env ; ordre par défaut propre à un compte membre (NULL = ordre implicite).
  `CREATE TABLE instance_settings (
     name TEXT PRIMARY KEY,
     value TEXT NOT NULL,
     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
   );
   ALTER TABLE users ADD COLUMN provider_order TEXT`,
  // REP-01 : « Tous les dépôts » du compte (1 = tout dépôt installé est relu, 0 = seulement ceux ajoutés à la main).
  `ALTER TABLE users ADD COLUMN all_repos INTEGER NOT NULL DEFAULT 1`,
  // WEB-12 : texte complet et suggestion de chaque remarque, affichés sur la page d'une revue (NULL pour les revues antérieures) ; index pour compter les remarques par gravité dans les listes.
  `ALTER TABLE findings ADD COLUMN body TEXT;
   ALTER TABLE findings ADD COLUMN suggestion TEXT;
   CREATE INDEX idx_findings_review ON findings(review_id, severity)`,
];

/**
 * Colonnes vérifiées à chaque démarrage. Une base créée par une branche du jalon 3 antérieure à l'intégration de dev
 * a enregistré `provider_order` sous l'identifiant 6, désormais pris par `deliveries.done` : cet identifiant étant marqué fait,
 * `deliveries.done` n'aurait jamais été ajoutée.
 */
const REQUIRED_COLUMNS: [table: string, column: string, definition: string][] = [
  ["deliveries", "done", "INTEGER NOT NULL DEFAULT 1"],
  ["repo_settings", "provider_order", "TEXT"],
];

export function openDb(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  // Attente d'un verrou en écriture (ex. CLI reset-mfa pendant que le serveur écrit) au lieu d'un échec immédiat.
  const db = new DatabaseSync(path, { timeout: 5_000 });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  db.exec("CREATE TABLE IF NOT EXISTS migrations (id INTEGER PRIMARY KEY)");
  const done = new Set(
    (db.prepare("SELECT id FROM migrations").all() as { id: number }[]).map((r) => r.id),
  );
  MIGRATIONS.forEach((step, id) => {
    if (done.has(id)) return;
    db.exec("BEGIN");
    try {
      if (typeof step === "string") db.exec(step);
      else step(db);
      db.prepare("INSERT INTO migrations (id) VALUES (?)").run(id);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  });
  for (const [table, column, definition] of REQUIRED_COLUMNS) addColumnIfMissing(db, table, column, definition);
  return db;
}

/** Stockage de secrets chiffrés au repos. */
export class SecretStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly masterKey: string,
  ) {}

  set(name: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO secrets (name, value_encrypted) VALUES (?, ?)
         ON CONFLICT(name) DO UPDATE SET value_encrypted = excluded.value_encrypted, updated_at = datetime('now')`,
      )
      .run(name, encrypt(value, this.masterKey));
  }

  /** Écrit plusieurs secrets ensemble : tous ou aucun (ex. identifiants de l'app GitHub). */
  setMany(entries: Record<string, string>): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const [name, value] of Object.entries(entries)) this.set(name, value);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  delete(name: string): void {
    this.db.prepare("DELETE FROM secrets WHERE name = ?").run(name);
  }

  get(name: string): string | undefined {
    const row = this.db.prepare("SELECT value_encrypted FROM secrets WHERE name = ?").get(name) as
      | { value_encrypted: string }
      | undefined;
    return row ? decrypt(row.value_encrypted, this.masterKey) : undefined;
  }
}
