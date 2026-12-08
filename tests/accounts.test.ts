import { describe, expect, it } from "vitest";
import { UserStore } from "../src/accounts/users.js";
import { loadEnv } from "../src/config/env.js";
import { openDb } from "../src/db/index.js";
import { Browser, csrfOf, enroll, makeApp, masterKey, oauthLogin, PUBLIC_URL } from "./web-helpers.js";

const storeWith = (over: Record<string, string>) => {
  const env = loadEnv({ PUBLIC_URL, MASTER_KEY: masterKey, ...over });
  return new UserStore(openDb(":memory:"), env);
};

describe("UserStore (USR-01)", () => {
  it("SIGNUP_MODE=closed : seuls les comptes de .env entrent", () => {
    const users = storeWith({ WEB_ALLOWED_LOGINS: "timothe" });
    expect(users.onLogin("Timothe", 42)).toMatchObject({ kind: "ok", user: { login: "timothe", role: "admin", status: "active" } });
    expect(users.onLogin("intrus", 7)).toEqual({ kind: "refused", reason: "closed" });
    expect(users.byLogin("intrus")).toBeUndefined();
  });

  it("SIGNUP_MODE=approval : compte en attente puis validé", () => {
    const users = storeWith({ ADMIN_LOGINS: "timothe", SIGNUP_MODE: "approval" });
    const first = users.onLogin("alice", 7);
    expect(first).toMatchObject({ kind: "pending", user: { role: "member", status: "pending" } });
    expect(users.pendingCount()).toBe(1);
    expect(users.onLogin("alice", 7).kind).toBe("pending");
    users.decide(first.kind === "pending" ? first.user.id : 0, { status: "active" }, "timothe");
    expect(users.onLogin("alice", 7)).toMatchObject({ kind: "ok", user: { status: "active", decidedBy: "timothe" } });
  });

  it("SIGNUP_MODE=open : compte actif immédiatement, membre", () => {
    const users = storeWith({ SIGNUP_MODE: "open" });
    expect(users.onLogin("bob", 8)).toMatchObject({ kind: "ok", user: { role: "member", status: "active" } });
  });

  it("compte suspendu ou refusé : connexion refusée, plus effectif", () => {
    const users = storeWith({ SIGNUP_MODE: "open" });
    const o = users.onLogin("bob", 8);
    const id = o.kind === "ok" ? o.user.id : 0;
    users.decide(id, { status: "suspended" }, "admin");
    expect(users.onLogin("bob", 8)).toEqual({ kind: "refused", reason: "suspended" });
    expect(users.effective("bob")).toBeUndefined();
    users.decide(id, { status: "rejected" }, "admin");
    expect(users.onLogin("bob", 8)).toEqual({ kind: "refused", reason: "rejected" });
  });

  it("ADMIN_LOGINS : rôle de .env prioritaire ; WEB_ALLOWED_LOGINS devient membre", () => {
    const users = storeWith({ ADMIN_LOGINS: "timothe", WEB_ALLOWED_LOGINS: "alice" });
    expect(users.onLogin("timothe", 42)).toMatchObject({ kind: "ok", user: { role: "admin" } });
    expect(users.onLogin("alice", 7)).toMatchObject({ kind: "ok", user: { role: "member" } });
    expect(() => users.decide(users.byLogin("alice")!.id, { status: "suspended" }, "timothe")).toThrow(/\.env/);
  });

  it("le login GitHub peut changer : l'identifiant numérique fait foi", () => {
    const users = storeWith({ SIGNUP_MODE: "open" });
    users.onLogin("bob", 8);
    expect(users.onLogin("bobby", 8)).toMatchObject({ kind: "ok", user: { login: "bobby", githubId: 8 } });
    expect(users.byLogin("bob")).toBeUndefined();
  });

  it("un login repris par un autre compte GitHub n'hérite ni du compte ni de ses facteurs", () => {
    const env = loadEnv({ PUBLIC_URL, MASTER_KEY: masterKey, SIGNUP_MODE: "approval" });
    const db = openDb(":memory:");
    const users = new UserStore(db, env);
    const old = users.onLogin("bob", 8);
    db.prepare("INSERT INTO mfa_totp (login, secret_encrypted) VALUES ('bob', 'x')").run();
    const now = users.onLogin("bob", 9);
    expect(now).toMatchObject({ kind: "pending", user: { login: "bob", githubId: 9 } });
    expect(now.kind === "pending" && old.kind === "pending" && now.user.id !== old.user.id).toBe(true);
    expect(users.byLogin("~8")).toMatchObject({ githubId: 8 });
    expect(db.prepare("SELECT login FROM mfa_totp").all()).toEqual([{ login: "~8" }]);
  });

  it("changement de login GitHub : le compte garde ses facteurs, ses sessions sont fermées", () => {
    const db = openDb(":memory:");
    const users = new UserStore(db, loadEnv({ PUBLIC_URL, MASTER_KEY: masterKey, SIGNUP_MODE: "open" }));
    users.onLogin("bob", 8);
    db.prepare("INSERT INTO mfa_totp (login, secret_encrypted) VALUES ('bob', 'x')").run();
    db.prepare("INSERT INTO sessions (id_hash, login, github_id, csrf, created_at, expires_at) VALUES ('s', 'bob', 8, 'c', 0, 9e12)").run();
    expect(users.onLogin("Robert", 8)).toMatchObject({ kind: "ok", user: { login: "robert" } });
    expect(db.prepare("SELECT login FROM mfa_totp").all()).toEqual([{ login: "robert" }]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
  });

  it("compte en attente ajouté à .env : enregistré actif", () => {
    const env = loadEnv({ PUBLIC_URL, MASTER_KEY: masterKey, SIGNUP_MODE: "approval" });
    const users = new UserStore(openDb(":memory:"), env);
    users.onLogin("alice", 7);
    env.WEB_ALLOWED_LOGINS.push("alice");
    users.onLogin("alice", 7);
    expect(users.byLogin("alice")).toMatchObject({ status: "active", decidedBy: "env" });
  });

  it("compte retiré de .env : inactif, puis réactivable par un administrateur", () => {
    const env = loadEnv({ PUBLIC_URL, MASTER_KEY: masterKey, WEB_ALLOWED_LOGINS: "timothe,alice", SIGNUP_MODE: "approval" });
    const users = new UserStore(openDb(":memory:"), env);
    users.onLogin("alice", 7);
    env.WEB_ALLOWED_LOGINS.splice(1);
    expect(users.effective("alice")).toBeUndefined();
    expect(users.onLogin("alice", 7)).toEqual({ kind: "refused", reason: "closed" });
    const alice = users.byLogin("alice")!;
    expect(users.envOrphan(alice)).toBe(true);
    users.decide(alice.id, { status: "active" }, "timothe");
    expect(users.effective("alice")).toMatchObject({ status: "active", role: "admin" });
  });
});

describe("inscription et validation sur le site (USR-01)", () => {
  it("nouveau compte en attente, validé par l'administrateur, puis connecté", async () => {
    const { app, clock, setUser, db } = makeApp({ ADMIN_LOGINS: "timothe", WEB_ALLOWED_LOGINS: "", SIGNUP_MODE: "approval" });
    const admin = new Browser(app);
    await enroll(admin, clock);

    setUser({ login: "Alice", id: 7 });
    const alice = new Browser(app);
    const pending = await oauthLogin(alice);
    expect(pending.statusCode).toBe(200);
    expect(pending.body).toContain("Un administrateur doit le valider");
    expect(alice.cookies.has("revuo_sid")).toBe(false);

    const list = await admin.get("/app/admin/users");
    expect(list.statusCode).toBe(200);
    expect(list.body).toContain("alice");
    expect(list.body).toContain("En attente");
    const id = (db.prepare("SELECT id FROM users WHERE login='alice'").get() as { id: number }).id;
    const ok = await admin.post(`/app/admin/users/${id}`, { _csrf: csrfOf(list.body), action: "approve" });
    expect(ok.body).toContain("alice : valider, c'est fait.");

    const r = await oauthLogin(alice);
    expect(r.headers.location).toBe("/login/2fa");
  });

  it("un membre n'a pas accès à la page Comptes ni au lien de navigation", async () => {
    const { app, clock, setUser } = makeApp({ ADMIN_LOGINS: "timothe", WEB_ALLOWED_LOGINS: "", SIGNUP_MODE: "open" });
    setUser({ login: "bob", id: 8 });
    const bob = new Browser(app);
    await enroll(bob, clock);
    const home = await bob.get("/app");
    expect(home.statusCode).toBe(200);
    expect(home.body).not.toContain("/app/admin/users");
    expect((await bob.get("/app/admin/users")).statusCode).toBe(403);
  });

  it("suspendre un compte ferme ses sessions ; CSRF exigé ; pas d'action sur soi-même", async () => {
    const { app, clock, setUser, db } = makeApp({ ADMIN_LOGINS: "timothe", WEB_ALLOWED_LOGINS: "", SIGNUP_MODE: "open" });
    const admin = new Browser(app);
    await enroll(admin, clock);
    setUser({ login: "bob", id: 8 });
    const bob = new Browser(app);
    await enroll(bob, clock);
    expect((await bob.get("/app")).statusCode).toBe(200);

    const bobId = (db.prepare("SELECT id FROM users WHERE login='bob'").get() as { id: number }).id;
    const adminId = (db.prepare("SELECT id FROM users WHERE login='timothe'").get() as { id: number }).id;
    expect((await admin.post(`/app/admin/users/${bobId}`, { action: "suspend" })).statusCode).toBe(403);
    const page = await admin.get("/app/admin/users");
    const self = await admin.post(`/app/admin/users/${adminId}`, { _csrf: csrfOf(page.body), action: "make-member" });
    expect(self.statusCode).toBe(400);
    const r = await admin.post(`/app/admin/users/${bobId}`, { _csrf: csrfOf(page.body), action: "suspend" });
    expect(r.statusCode).toBe(200);
    expect((await bob.get("/app")).headers.location).toBe("/login");
    setUser({ login: "bob", id: 8 });
    expect((await oauthLogin(new Browser(app))).statusCode).toBe(403);
    // Action inapplicable à l'état du compte.
    const again = await admin.post(`/app/admin/users/${bobId}`, { _csrf: csrfOf(page.body), action: "approve" });
    expect(again.statusCode).toBe(400);
  });

  it("la page de connexion décrit le mode d'inscription", async () => {
    const { app } = makeApp({ ADMIN_LOGINS: "timothe", SIGNUP_MODE: "approval" });
    expect((await new Browser(app).get("/login")).body).toContain("doit être validé par un administrateur");
    const open = makeApp({ WEB_ALLOWED_LOGINS: "", SIGNUP_MODE: "open" });
    expect((await new Browser(open.app).get("/login")).body).toContain("Connexion ou inscription");
    // Aucun compte dans .env : avertissement, mais le bouton reste pour les comptes activés sur le site.
    const empty = (await new Browser(makeApp({ WEB_ALLOWED_LOGINS: "", SIGNUP_MODE: "closed" }).app).get("/login")).body;
    expect(empty).toContain("Aucun compte n'est listé");
    expect(empty).toContain('href="/auth/github"');
  });

  it("session ouverte par l'ancien titulaire d'un login : refusée", async () => {
    const { app, clock, setUser, db } = makeApp({ ADMIN_LOGINS: "timothe", WEB_ALLOWED_LOGINS: "", SIGNUP_MODE: "open" });
    setUser({ login: "bob", id: 8 });
    const bob = new Browser(app);
    await enroll(bob, clock);
    db.prepare("UPDATE users SET github_id = 99 WHERE login = 'bob'").run();
    expect((await bob.get("/app")).headers.location).toBe("/login");
  });
});
