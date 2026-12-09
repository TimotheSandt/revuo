import { describe, expect, it } from "vitest";
import { instanceSecretName } from "../src/accounts/credentials.js";
import { AuthorStore } from "../src/accounts/authors.js";
import { ProviderOrderStore } from "../src/accounts/orders.js";
import { loadEnv } from "../src/config/env.js";
import { importLegacyEnv } from "../src/config/legacy.js";
import { openDb, SecretStore } from "../src/db/index.js";
import { PROVIDER_IDS } from "../src/providers/index.js";
import { isPublicAddress, publicFetch, publicLookup, publicUrlProblem } from "../src/providers/public-fetch.js";
import { masterKey } from "./web-helpers.js";

function setup() {
  const db = openDb(":memory:");
  const env = loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: masterKey, ADMIN_LOGINS: "timothe" });
  const secrets = new SecretStore(db, masterKey);
  const add = (login: string, role = "member") =>
    Number(db.prepare("INSERT INTO users (login, github_id, role, status) VALUES (?,?,?, 'active')").run(login, Math.floor(Math.random() * 1e9), role).lastInsertRowid);
  return { db, env, secrets, add };
}

describe("migration des variables retirées de .env", () => {
  it("copie une fois clés, ordre et auteurs en base, sans jamais écraser ni recopier", () => {
    const t = setup();
    const legacy = { ANTHROPIC_API_KEY: "sk-env", CLAUDE_CODE_OAUTH_TOKEN: " jeton-env ", PROVIDER_ORDER: "gemini, claude-api,gemini", ALLOWED_AUTHORS: " Timothe, ami ,," };
    t.secrets.set(instanceSecretName("claude-subscription"), "jeton-site");
    const r = importLegacyEnv(legacy, t.db, t.secrets);
    expect(r.imported.sort()).toEqual(["ALLOWED_AUTHORS", "ANTHROPIC_API_KEY", "PROVIDER_ORDER"]);
    expect(r.ignored).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]); // déjà saisi sur le site : jamais écrasé
    expect(t.secrets.get(instanceSecretName("claude-api"))).toBe("sk-env");
    expect(t.secrets.get(instanceSecretName("claude-subscription"))).toBe("jeton-site");
    expect(new ProviderOrderStore(t.db, t.env).defaultFor(null)).toEqual(["gemini", "claude-api"]);
    expect(new AuthorStore(t.db, t.env).defaultFor(null)).toEqual(["timothe", "ami"]);
    // Clé retirée sur le site : la variable encore présente ne la fait pas revenir au redémarrage.
    t.secrets.delete(instanceSecretName("claude-api"));
    const again = importLegacyEnv(legacy, t.db, t.secrets);
    expect(again.imported).toEqual([]);
    expect(again.ignored.sort()).toEqual(["ALLOWED_AUTHORS", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "PROVIDER_ORDER"]);
    expect(t.secrets.get(instanceSecretName("claude-api"))).toBeUndefined();
    // Jeton ignoré au premier démarrage (déjà sur le site), retiré ensuite du site : il ne revient pas non plus.
    t.secrets.delete(instanceSecretName("claude-subscription"));
    expect(importLegacyEnv(legacy, t.db, t.secrets).imported).toEqual([]);
    expect(t.secrets.get(instanceSecretName("claude-subscription"))).toBeUndefined();
    // Les valeurs ne sont jamais en clair en base.
    expect(JSON.stringify(t.db.prepare("SELECT * FROM secrets").all())).not.toContain("sk-env");
  });

  it("rien à faire sans ancienne variable ; identifiant inconnu dans PROVIDER_ORDER : démarrage refusé", () => {
    const t = setup();
    expect(importLegacyEnv({}, t.db, t.secrets)).toEqual({ imported: [], ignored: [] });
    expect(() => importLegacyEnv({ PROVIDER_ORDER: "claude-api,mistrall" }, t.db, t.secrets)).toThrow(/PROVIDER_ORDER.*identifiant inconnu/);
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM instance_settings").get()).toEqual({ n: 0 });
  });
});

describe("ordre par défaut des fournisseurs", () => {
  it("instance pour les administrateurs et les dépôts sans propriétaire, le sien pour un membre, sinon tous", () => {
    const t = setup();
    const orders = new ProviderOrderStore(t.db, t.env);
    const admin = t.add("timothe"); // administrateur par ADMIN_LOGINS
    const bob = t.add("bob");
    expect(orders.defaultFor(null)).toEqual([...PROVIDER_IDS]);
    orders.save(admin, ["gemini"]);
    expect(orders.defaultFor(null)).toEqual(["gemini"]);
    expect(orders.defaultFor(admin)).toEqual(["gemini"]);
    expect(orders.defaultFor(bob)).toEqual([...PROVIDER_IDS]);
    orders.save(bob, ["ollama", "claude-subscription"]);
    expect(orders.defaultFor(bob)).toEqual(["ollama", "claude-subscription"]);
    expect(orders.defaultFor(null)).toEqual(["gemini"]);
    orders.save(bob, []);
    expect(orders.saved(bob)).toBeUndefined();
  });
});

describe("URL saisie sur le site : adresses publiques seulement (SSRF)", () => {
  it("isPublicAddress", () => {
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) expect(isPublicAddress(ip), ip).toBe(true);
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "100.100.1.1", "169.254.169.254", "0.0.0.0", "224.0.0.1", "::1", "::", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:7f00:1", "64:ff9b::a00:1", "pas une ip"]) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
  });

  it("publicUrlProblem", () => {
    expect(publicUrlProblem("https://ollama.exemple.fr/v1")).toBeUndefined();
    expect(publicUrlProblem("https://8.8.8.8/v1")).toBeUndefined();
    expect(publicUrlProblem("http://ollama.exemple.fr/v1")).toMatch(/HTTPS/);
    expect(publicUrlProblem("https://u:p@ollama.exemple.fr/v1")).toMatch(/identifiant/);
    for (const u of ["https://localhost/v1", "https://gpu/v1", "https://nas.local/v1", "https://x.internal/v1", "https://127.0.0.1/v1", "https://[::1]/v1", "https://[fd00::2]/v1", "pas une url"]) {
      expect(publicUrlProblem(u), u).toBeDefined();
    }
  });

  it("la résolution au moment de la connexion refuse un nom qui pointe vers une adresse locale", async () => {
    const err = await new Promise<NodeJS.ErrnoException | null>((resolve) => publicLookup("localhost", {}, (e) => resolve(e)));
    expect(err?.code).toBe("EADDRNOTPUBLIC");
  });

  it("publicFetch refuse avant toute connexion une URL non publique, comme une erreur réseau", async () => {
    for (const u of ["http://ollama.exemple.fr/v1", "https://127.0.0.1/v1", "https://169.254.169.254/latest/meta-data"]) {
      await expect(publicFetch(u, { method: "POST", body: "{}" })).rejects.toMatchObject({ cause: { code: "EADDRNOTPUBLIC" } });
    }
  });
});
