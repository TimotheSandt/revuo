import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildManifest } from "../src/github/manifest.js";
import { Browser, csrfOf, enroll, makeApp, oauthLogin, PUBLIC_URL, secretOf, SoftAuthenticator, totpNow, wrongCode } from "./web-helpers.js";

describe("connexion GitHub (WEB-01)", () => {
  it("le manifeste déclare l'URL de retour OAuth", () => {
    expect(buildManifest({ APP_NAME: "Revuo", PUBLIC_URL }).callback_urls).toEqual([`${PUBLIC_URL}/auth/github/callback`]);
  });

  it("redirige vers GitHub avec client_id, redirect_uri et un état lié au navigateur", async () => {
    const { app } = makeApp();
    const b = new Browser(app);
    const r = await b.get("/auth/github");
    expect(r.statusCode).toBe(302);
    const u = new URL(String(r.headers.location));
    expect(u.origin + u.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(u.searchParams.get("client_id")).toBe("Iv1.client");
    expect(u.searchParams.get("redirect_uri")).toBe(`${PUBLIC_URL}/auth/github/callback`);
    expect(b.cookies.get("revuo_oauth")).toBe(u.searchParams.get("state"));
  });

  it("refuse un état inconnu, ou un état valide venant d'un autre navigateur", async () => {
    const { app } = makeApp();
    const a = new Browser(app);
    expect((await a.get("/auth/github/callback?code=good-code&state=forge")).statusCode).toBe(400);
    const start = await a.get("/auth/github");
    const state = new URL(String(start.headers.location)).searchParams.get("state")!;
    const victim = new Browser(app);
    const r = await victim.get(`/auth/github/callback?code=good-code&state=${state}`);
    expect(r.statusCode).toBe(400);
    expect(victim.cookies.has("revuo_sid")).toBe(false);
  });

  it("refuse un compte GitHub non autorisé et un code refusé par GitHub", async () => {
    const { app, setUser } = makeApp();
    setUser({ login: "intrus", id: 7 });
    const b = new Browser(app);
    expect((await oauthLogin(b)).statusCode).toBe(403);
    expect(b.cookies.has("revuo_sid")).toBe(false);
    setUser({ login: "timothe", id: 42 });
    expect((await oauthLogin(b, "bad-code")).statusCode).toBe(502);
  });

  it("ouvre une session sans second facteur : /app reste fermé", async () => {
    const { app } = makeApp();
    const b = new Browser(app);
    const r = await oauthLogin(b);
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toBe("/login/2fa");
    const cookie = r.cookies.find((c) => c.name === "revuo_sid")!;
    expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: "Lax", path: "/" });
    expect((await b.get("/app")).headers.location).toBe("/login/2fa");
    expect((await b.get("/login/2fa")).headers.location).toBe("/login/2fa/setup");
  });

  it("sans session, /app renvoie vers /login", async () => {
    const { app } = makeApp();
    const r = await new Browser(app).get("/app");
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toBe("/login");
  });

  it("la base ne contient que l'empreinte de l'identifiant de session", async () => {
    const { app, db } = makeApp();
    const b = new Browser(app);
    await oauthLogin(b);
    const sid = b.cookies.get("revuo_sid")!;
    const rows = db.prepare("SELECT id_hash FROM sessions").all() as { id_hash: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id_hash).not.toBe(sid);
  });
});

describe("sessions, CSRF, limitation de débit, en-têtes (WEB-02)", () => {
  it("pose les en-têtes de sécurité sur les pages", async () => {
    const { app } = makeApp();
    const r = await new Browser(app).get("/login");
    expect(r.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(r.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(r.headers["x-frame-options"]).toBe("DENY");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.body).not.toMatch(/<script>|style="/);
  });

  it("refuse un POST sans jeton CSRF, avec un mauvais jeton ou depuis une autre origine", async () => {
    const { app, clock } = makeApp();
    const b = new Browser(app);
    const { secret } = await enroll(b, clock);
    const page = await b.get("/app/security");
    const csrf = csrfOf(page.body);
    expect((await b.post("/app/security/backup-codes", {})).statusCode).toBe(403);
    expect((await b.post("/app/security/backup-codes", { _csrf: "faux" })).statusCode).toBe(403);
    expect((await b.post("/app/security/backup-codes", { _csrf: csrf }, { origin: "https://evil.example" })).statusCode).toBe(403);
    expect((await b.post("/app/security/backup-codes", { _csrf: csrf }, { origin: PUBLIC_URL })).statusCode).toBe(200);
    void secret;
  });

  it("télécharge les codes de secours en fichier, seulement des codes inutilisés du compte", async () => {
    const { app, clock } = makeApp();
    const b = new Browser(app);
    const { codes, response } = await enroll(b, clock);
    expect(codes).toHaveLength(10);
    expect(response.body).toContain('action="/app/security/backup-codes/download"');
    const csrf = csrfOf(response.body);
    const r = await b.post("/app/security/backup-codes/download", { _csrf: csrf, codes: codes.join(" ") });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-disposition"]).toBe('attachment; filename="revuo-codes-secours.txt"');
    expect(String(r.headers["content-type"])).toMatch(/^text\/plain/);
    expect(r.headers["cache-control"]).toBe("no-store");
    for (const c of codes) expect(r.body).toContain(c);
    // Texte arbitraire, code inventé ou sans jeton CSRF : refusé.
    expect((await b.post("/app/security/backup-codes/download", { _csrf: csrf, codes: "<script>x</script>" })).statusCode).toBe(400);
    expect((await b.post("/app/security/backup-codes/download", { _csrf: csrf, codes: `${codes[0]} aaaa-bbbb-cccc-dddd` })).statusCode).toBe(400);
    expect((await b.post("/app/security/backup-codes/download", { codes: codes.join(" ") })).statusCode).toBe(403);
    // Un code consommé ne peut plus être téléchargé.
    const security = await b.get("/app/security");
    const regen = await b.post("/app/security/backup-codes", { _csrf: csrfOf(security.body) });
    expect(regen.body).toContain('action="/app/security/backup-codes/download"');
    expect((await b.post("/app/security/backup-codes/download", { _csrf: csrf, codes: codes.join(" ") })).statusCode).toBe(400);
  });

  it("explique le refus quand un proxy masque l'origine (Origin: null)", async () => {
    const { app, clock } = makeApp();
    const b = new Browser(app);
    await enroll(b, clock);
    const csrf = csrfOf((await b.get("/app/security")).body);
    const r = await b.post("/app/security/backup-codes", { _csrf: csrf }, { origin: "null" });
    expect(r.statusCode).toBe(403);
    expect(r.body).toContain("Referrer-Policy: no-referrer");
  });

  it("pose Referrer-Policy same-origin, et aucun exemple de proxy ne la remplace par no-referrer", async () => {
    const { app } = makeApp();
    const r = await new Browser(app).get("/login");
    expect(r.headers["referrer-policy"]).toBe("same-origin");
    // Avec no-referrer, le navigateur envoie « Origin: null » sur les formulaires et la vérification CSRF échoue.
    for (const f of ["deploy/Caddyfile", "deploy/nginx/revuo.conf", "deploy/nginx/revuo-cloudflare.conf"]) {
      const active = readFileSync(f, "utf8").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
      expect(active, f).not.toMatch(/referrer-policy/i);
    }
  });

  it("la déconnexion détruit la session", async () => {
    const { app, clock } = makeApp();
    const b = new Browser(app);
    await enroll(b, clock);
    const csrf = csrfOf((await b.get("/app")).body);
    const sid = b.cookies.get("revuo_sid")!;
    expect((await b.post("/logout", { _csrf: csrf })).headers.location).toBe("/login");
    b.cookies.set("revuo_sid", sid);
    expect((await b.get("/app")).headers.location).toBe("/login");
  });

  it("expire la session après SESSION_TTL_HOURS", async () => {
    const { app, clock } = makeApp({ SESSION_TTL_HOURS: "1" });
    const b = new Browser(app);
    await enroll(b, clock);
    expect((await b.get("/app")).statusCode).toBe(200);
    clock.t += 3_600_001;
    expect((await b.get("/app")).headers.location).toBe("/login");
  });

  it("limite les tentatives de connexion par IP (20 par quart d'heure)", async () => {
    const { app } = makeApp();
    const b = new Browser(app);
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) codes.push((await b.get("/auth/github")).statusCode);
    expect(codes.slice(0, 20).every((c) => c === 302)).toBe(true);
    expect(codes[20]).toBe(429);
  });

  it("un X-Forwarded-For forgé ne contourne pas la limite par IP (adresse prise au rang du proxy)", async () => {
    const { app } = makeApp();
    const b = new Browser(app);
    const codes: number[] = [];
    // Le client invente la première adresse ; le proxy (Caddy) ajoute la vraie en dernier.
    for (let i = 0; i < 21; i++) codes.push((await b.get("/auth/github", { "x-forwarded-for": `10.0.0.${i}, 203.0.113.7` })).statusCode);
    expect(codes[20]).toBe(429);
    // Autre client réel : budget distinct.
    expect((await b.get("/auth/github", { "x-forwarded-for": "10.0.0.1, 198.51.100.2" })).statusCode).toBe(302);
  });

  it("derrière nginx sur l'hôte (passerelle Docker) : adresse du visiteur lue dans X-Forwarded-For ; ignorée d'une source publique", async () => {
    const { app } = makeApp();
    const hit = (remoteAddress: string, xff: string) =>
      app.inject({ method: "GET", url: "/auth/github", remoteAddress, headers: { "x-forwarded-for": xff } }).then((r) => r.statusCode);
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) codes.push(await hit("172.18.0.1", "203.0.113.50"));
    expect(codes[20]).toBe(429);
    expect(await hit("172.18.0.1", "198.51.100.60")).toBe(302); // autre visiteur, budget distinct
    // Source publique (proxy non déclaré, ex. Cloudflare sans TRUST_PROXY) : l'en-tête n'est pas cru, l'adresse de la source compte.
    const pub: number[] = [];
    for (let i = 0; i < 21; i++) pub.push(await hit("104.16.0.1", `198.51.100.${i}`));
    expect(pub[20]).toBe(429);
  });

  it("un départ accepté n'est pas bloqué à son retour (budgets distincts)", async () => {
    const { app } = makeApp();
    const b = new Browser(app);
    for (let i = 0; i < 19; i++) await b.get("/auth/github");
    const r = await oauthLogin(b); // 20e départ, puis retour
    expect(r.headers.location).toBe("/login/2fa");
  });

  it("GitHub injoignable : page d'échec avec lien pour recommencer", async () => {
    const { app } = makeApp();
    const r = await oauthLogin(new Browser(app), "network-down");
    expect(r.statusCode).toBe(502);
    expect(r.body).toContain("injoignable");
    expect(r.body).toContain('href="/login"');
  });

  it("durée de session fractionnaire : cookie à Max-Age entier", async () => {
    const { app } = makeApp({ SESSION_TTL_HOURS: "0.03125" });
    const b = new Browser(app);
    const r = await oauthLogin(b);
    expect(r.headers.location).toBe("/login/2fa");
    expect(String(r.headers["set-cookie"])).toMatch(/revuo_sid=[^;]+;.*Max-Age=113/);
    expect((await b.get("/login/2fa/setup")).statusCode).toBe(200); // le cookie est bien reçu : inscription du second facteur
  });

  it("indique quand aucun compte n'est autorisé", async () => {
    const { app } = makeApp({ WEB_ALLOWED_LOGINS: "" });
    expect((await new Browser(app).get("/login")).body).toContain("WEB_ALLOWED_LOGINS");
  });
});

describe("journaux", () => {
  it("n'enregistrent jamais la chaîne de requête (code et état OAuth)", async () => {
    const { logRequest } = await import("../src/server.js");
    expect(logRequest({ method: "GET", url: "/auth/github/callback?code=secret&state=abc", id: "r1", ip: "1.2.3.4" })).toEqual({
      method: "GET", url: "/auth/github/callback", id: "r1", remoteAddress: "1.2.3.4",
    });
  });
});

describe("second facteur TOTP et codes de secours (WEB-03)", () => {
  it("première connexion : inscription TOTP obligatoire, codes de secours affichés, accès ouvert", async () => {
    const { app, clock, db } = makeApp();
    const b = new Browser(app);
    await oauthLogin(b);
    const before = b.cookies.get("revuo_sid");
    expect(before).toBeDefined(); // session primaire, avant le second facteur
    const { codes, response } = await enroll(b, clock, { login: false });
    expect(response.statusCode).toBe(200);
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    expect(b.cookies.get("revuo_sid")).not.toBe(before);
    expect((await b.get("/app")).statusCode).toBe(200);
    // Secret chiffré, codes stockés en empreinte.
    const row = db.prepare("SELECT secret_encrypted FROM mfa_totp").get() as { secret_encrypted: string };
    expect(row.secret_encrypted.startsWith("v1:")).toBe(true);
    const hashes = (db.prepare("SELECT code_hash FROM mfa_backup_codes").all() as { code_hash: string }[]).map((r) => r.code_hash);
    expect(hashes.some((h) => codes.some((c) => h.includes(c.replaceAll("-", ""))))).toBe(false);
  });

  it("refuse un mauvais code à l'inscription", async () => {
    const { app, clock } = makeApp();
    const b = new Browser(app);
    await oauthLogin(b);
    const page = await b.get("/login/2fa/setup");
    const r = await b.post("/login/2fa/setup", { _csrf: csrfOf(page.body), code: wrongCode(secretOf(page.body), clock.t) });
    expect(r.statusCode).toBe(400);
    expect((await b.get("/app")).statusCode).toBe(302);
  });

  it("connexion suivante : code TOTP exigé, rejeu refusé, session renouvelée", async () => {
    const { app, clock } = makeApp();
    const first = new Browser(app);
    const { secret } = await enroll(first, clock);
    clock.t += 60_000;
    const b = new Browser(app);
    await oauthLogin(b);
    // Pas de réinscription possible quand un facteur existe.
    expect((await b.get("/login/2fa/setup")).headers.location).toBe("/login/2fa");
    const page = await b.get("/login/2fa");
    expect(page.statusCode).toBe(200);
    const csrf = csrfOf(page.body);
    expect((await b.post("/login/2fa/totp", { _csrf: csrf, code: wrongCode(secret, clock.t) })).statusCode).toBe(401);
    const code = totpNow(secret, clock.t);
    const sidBefore = b.cookies.get("revuo_sid");
    const ok = await b.post("/login/2fa/totp", { _csrf: csrf, code });
    expect(ok.headers.location).toBe("/app");
    expect(b.cookies.get("revuo_sid")).not.toBe(sidBefore);
    expect((await b.get("/app")).statusCode).toBe(200);
    // Même code, autre navigateur : refusé.
    const c = new Browser(app);
    await oauthLogin(c);
    const p2 = await c.get("/login/2fa");
    expect((await c.post("/login/2fa/totp", { _csrf: csrfOf(p2.body), code })).statusCode).toBe(401);
  });

  it("un code de secours ne sert qu'une fois", async () => {
    const { app, clock } = makeApp();
    const { codes } = await enroll(new Browser(app), clock);
    const login = async () => {
      const b = new Browser(app);
      await oauthLogin(b);
      const p = await b.get("/login/2fa");
      return b.post("/login/2fa/backup", { _csrf: csrfOf(p.body), code: codes[0]!.toUpperCase() });
    };
    expect((await login()).headers.location).toBe("/app/security");
    expect((await login()).statusCode).toBe(401);
  });

  it("un retour OAuth d'un autre onglet n'efface pas l'état de la connexion en cours", async () => {
    const { app } = makeApp();
    const b = new Browser(app);
    const stateOf = async () => new URL(String((await b.get("/auth/github")).headers.location)).searchParams.get("state")!;
    const a = await stateOf();
    const s = await stateOf(); // le cookie d'état est maintenant celui de B
    expect((await b.get(`/auth/github/callback?code=good-code&state=${a}`)).statusCode).toBe(400);
    expect((await b.get(`/auth/github/callback?code=good-code&state=${s}`)).headers.location).toBe("/login/2fa");
  });

  it("à la première inscription, chaque session a son propre secret TOTP", async () => {
    const { app, clock } = makeApp();
    const a = new Browser(app);
    const b = new Browser(app);
    await oauthLogin(a);
    await oauthLogin(b);
    const pa = await a.get("/login/2fa/setup");
    const pb = await b.get("/login/2fa/setup");
    expect(secretOf(pa.body)).not.toBe(secretOf(pb.body));
    await enroll(a, clock, { login: false });
    // B confirme ensuite son propre secret : refusé, le compte a déjà un facteur.
    const r = await b.post("/login/2fa/setup", { _csrf: csrfOf(pb.body), code: totpNow(secretOf(pb.body), clock.t) });
    expect(r.headers.location).toBe("/login/2fa");
  });

  it("limite les essais de second facteur par compte", async () => {
    const { app, clock } = makeApp();
    const { secret } = await enroll(new Browser(app), clock);
    const b = new Browser(app);
    await oauthLogin(b);
    const csrf = csrfOf((await b.get("/login/2fa")).body);
    const codes: number[] = [];
    const bad = wrongCode(secret, clock.t);
    for (let i = 0; i < 11; i++) codes.push((await b.post("/login/2fa/totp", { _csrf: csrf, code: bad })).statusCode);
    // L'inscription a consommé un essai du compte : 9 refus (401), puis la limite (429).
    expect(codes).toEqual([...Array(9).fill(401), 429, 429]);
  });

  it("remplacer l'application TOTP ferme les autres sessions", async () => {
    const { app, clock } = makeApp();
    const a = new Browser(app);
    const { secret } = await enroll(a, clock);
    clock.t += 60_000;
    const other = new Browser(app);
    await oauthLogin(other);
    await other.post("/login/2fa/totp", { _csrf: csrfOf((await other.get("/login/2fa")).body), code: totpNow(secret, clock.t) });
    expect((await other.get("/app")).statusCode).toBe(200);
    const page = await a.get("/app/security/totp");
    const secret2 = secretOf(page.body);
    expect(secret2).not.toBe(secret);
    const r = await a.post("/app/security/totp", { _csrf: csrfOf(page.body), code: totpNow(secret2, clock.t) });
    expect(r.body).toContain("Nouvelle application TOTP active");
    expect((await other.get("/app")).statusCode).toBe(302);
    expect((await a.get("/app")).statusCode).toBe(200);
  });
});

describe("passkeys WebAuthn (WEB-04)", () => {
  async function addPasskey(b: Browser, auth: SoftAuthenticator) {
    const csrf = csrfOf((await b.get("/app/security")).body);
    const opts = (await b.req("POST", "/app/security/passkeys/options", { json: {}, headers: { "x-csrf-token": csrf } })).json() as { challenge: string; rp: { id: string } };
    expect(opts.rp.id).toBe("revuo.example.com");
    return b.req("POST", "/app/security/passkeys/verify", { json: { name: "Clé de test", response: auth.register(opts.challenge) }, headers: { "x-csrf-token": csrf } });
  }

  async function passkeyLogin(app: Browser["app"], auth: SoftAuthenticator, origin?: string) {
    const b = new Browser(app);
    await oauthLogin(b);
    const page = await b.get("/login/2fa");
    expect(page.body).toContain("passkey-login");
    const csrf = csrfOf(page.body);
    const opts = (await b.req("POST", "/login/2fa/passkey/options", { json: {}, headers: { "x-csrf-token": csrf } })).json() as { challenge: string };
    const r = await b.req("POST", "/login/2fa/passkey/verify", { json: { response: auth.assert(opts.challenge, origin) }, headers: { "x-csrf-token": csrf } });
    return { b, r };
  }

  it("ajoute une passkey puis s'en sert comme second facteur", async () => {
    const { app, clock, db } = makeApp();
    const a = new Browser(app);
    await enroll(a, clock);
    const auth = new SoftAuthenticator("revuo.example.com", PUBLIC_URL);
    const add = await addPasskey(a, auth);
    expect(add.json()).toEqual({ ok: true, redirect: "/app/security" });
    expect((await a.get("/app/security")).body).toContain("Clé de test");
    const { b, r } = await passkeyLogin(app, auth);
    expect(r.json()).toEqual({ ok: true, redirect: "/app" });
    expect((await b.get("/app")).statusCode).toBe(200);
    expect((db.prepare("SELECT counter FROM mfa_passkeys").get() as { counter: number }).counter).toBe(1);
  });

  it("refuse une assertion venant d'une autre origine, ou un défi rejoué", async () => {
    const { app, clock } = makeApp();
    const a = new Browser(app);
    await enroll(a, clock);
    const auth = new SoftAuthenticator("revuo.example.com", PUBLIC_URL);
    await addPasskey(a, auth);
    const { r } = await passkeyLogin(app, auth, "https://evil.example");
    expect(r.statusCode).toBe(401);
    // Défi consommé : rejouer une assertion valide échoue.
    const b = new Browser(app);
    await oauthLogin(b);
    const csrf = csrfOf((await b.get("/login/2fa")).body);
    const opts = (await b.req("POST", "/login/2fa/passkey/options", { json: {}, headers: { "x-csrf-token": csrf } })).json() as { challenge: string };
    const assertion = auth.assert(opts.challenge);
    expect((await b.req("POST", "/login/2fa/passkey/verify", { json: { response: assertion }, headers: { "x-csrf-token": csrf } })).statusCode).toBe(200);
    const c = new Browser(app);
    await oauthLogin(c);
    const csrf2 = csrfOf((await c.get("/login/2fa")).body);
    expect((await c.req("POST", "/login/2fa/passkey/verify", { json: { response: assertion }, headers: { "x-csrf-token": csrf2 } })).statusCode).toBe(400);
    // Même session : un échec de vérification consomme aussi le défi ; l'assertion valide qui suit est refusée.
    const d = new Browser(app);
    await oauthLogin(d);
    const csrf3 = csrfOf((await d.get("/login/2fa")).body);
    const verify = (response: unknown) => d.req("POST", "/login/2fa/passkey/verify", { json: { response }, headers: { "x-csrf-token": csrf3 } });
    const o3 = (await d.req("POST", "/login/2fa/passkey/options", { json: {}, headers: { "x-csrf-token": csrf3 } })).json() as { challenge: string };
    expect((await verify(auth.assert(o3.challenge, "https://evil.example"))).statusCode).toBe(401);
    expect((await verify(auth.assert(o3.challenge))).statusCode).toBe(400);
    expect((await d.get("/app")).statusCode).toBe(302); // jamais promue
  });

  it("refuse l'inscription sans jeton CSRF", async () => {
    const { app, clock } = makeApp();
    const a = new Browser(app);
    await enroll(a, clock);
    expect((await a.req("POST", "/app/security/passkeys/options", { json: {} })).statusCode).toBe(403);
  });

  it("ne laisse pas retirer le dernier facteur", async () => {
    const { app, clock, db } = makeApp();
    const a = new Browser(app);
    await enroll(a, clock);
    const auth = new SoftAuthenticator("revuo.example.com", PUBLIC_URL);
    await addPasskey(a, auth);
    db.prepare("DELETE FROM mfa_totp").run();
    const page = await a.get("/app/security");
    expect(page.body).toContain("dernier facteur");
    const r = await a.post("/app/security/passkeys/delete", { _csrf: csrfOf(page.body), id: auth.credId.toString("base64url") });
    expect(r.body).toContain("Impossible de retirer le dernier facteur");
    expect(db.prepare("SELECT COUNT(*) AS n FROM mfa_passkeys").get()).toEqual({ n: 1 });
  });
});

describe("corrections de revue", () => {
  it("un compte retiré de WEB_ALLOWED_LOGINS perd sa session", async () => {
    const { app, clock, env } = makeApp();
    const b = new Browser(app);
    await enroll(b, clock);
    expect((await b.get("/app")).statusCode).toBe(200);
    env.WEB_ALLOWED_LOGINS.splice(0);
    expect((await b.get("/app")).headers.location).toBe("/login");
  });

  it("le budget de la connexion GitHub n'entame pas celui du second facteur", async () => {
    const { app, clock } = makeApp();
    const { secret } = await enroll(new Browser(app), clock);
    clock.t += 60_000;
    const b = new Browser(app);
    await oauthLogin(b);
    for (let i = 0; i < 18; i++) await b.get("/auth/github");
    const p = await b.get("/login/2fa");
    const r = await b.post("/login/2fa/totp", { _csrf: csrfOf(p.body), code: totpNow(secret, clock.t) });
    expect(r.headers.location).toBe("/app");
  });

  it("le compteur d'une passkey ne recule jamais (0 → 0 accepté)", async () => {
    const { db } = makeApp();
    const { MfaStore } = await import("../src/web/mfa-store.js");
    const s = new MfaStore(db, (await import("./web-helpers.js")).masterKey);
    s.addPasskey("timothe", { credentialId: "c1", publicKey: new Uint8Array([1]), counter: 10, transports: [], name: "k" });
    expect(s.touchPasskey("c1", 12)).toBe(true);
    expect(s.touchPasskey("c1", 11)).toBe(false);
    expect(s.touchPasskey("c1", 12)).toBe(false);
    expect(s.touchPasskey("absente", 99)).toBe(false);
    s.addPasskey("timothe", { credentialId: "c0", publicKey: new Uint8Array([1]), counter: 0, transports: [], name: "k0" });
    expect(s.touchPasskey("c0", 0)).toBe(true);
  });

  it("refuse une assertion de passkey dont le compteur n'avance pas", async () => {
    const { app, clock } = makeApp();
    const a = new Browser(app);
    await enroll(a, clock);
    const auth = new SoftAuthenticator("revuo.example.com", PUBLIC_URL);
    const csrf = csrfOf((await a.get("/app/security")).body);
    const o = (await a.req("POST", "/app/security/passkeys/options", { json: {}, headers: { "x-csrf-token": csrf } })).json() as { challenge: string };
    await a.req("POST", "/app/security/passkeys/verify", { json: { response: auth.register(o.challenge) }, headers: { "x-csrf-token": csrf } });
    const login = async () => {
      const b = new Browser(app);
      await oauthLogin(b);
      const c = csrfOf((await b.get("/login/2fa")).body);
      const opts = (await b.req("POST", "/login/2fa/passkey/options", { json: {}, headers: { "x-csrf-token": c } })).json() as { challenge: string };
      return b.req("POST", "/login/2fa/passkey/verify", { json: { response: auth.assert(opts.challenge) }, headers: { "x-csrf-token": c } });
    };
    expect((await login()).statusCode).toBe(200);
    auth.counter -= 1; // authentificateur cloné : même compteur que la dernière fois
    expect((await login()).statusCode).toBe(401);
  });

  it("la réinitialisation du CLI compte ce qu'elle supprime, en une transaction", async () => {
    const { app, clock, db } = makeApp();
    const owner = new Browser(app);
    await enroll(owner, clock);
    expect((await owner.get("/app")).statusCode).toBe(200);
    const { MfaStore } = await import("../src/web/mfa-store.js");
    const s = new MfaStore(db, (await import("./web-helpers.js")).masterKey);
    expect(s.resetAll("inconnu")).toEqual({ factors: 0, sessions: 0 });
    const r = s.resetAll("timothe");
    expect(r.factors).toBe(11); // TOTP + 10 codes
    expect(r.sessions).toBeGreaterThanOrEqual(1);
    expect(s.hasFactor("timothe")).toBe(false);
    expect((await owner.get("/app")).headers.location).toBe("/login"); // même cookie : session révoquée
    // Compte avec une session primaire seulement : aucune suppression de facteur annoncée.
    await oauthLogin(new Browser(app));
    expect(s.resetAll("timothe")).toEqual({ factors: 0, sessions: 1 });
  });
});

