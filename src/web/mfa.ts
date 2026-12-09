import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import QRCode from "qrcode";
import { sessionTtlSeconds } from "../config/env.js";
import { csrfField, esc } from "./html.js";
import { SESSION_COOKIE, type AuthedRequest, type WebContext } from "./index.js";
import { MfaStore } from "./mfa-store.js";
import { RateLimiter } from "./ratelimit.js";
import { newTotpSecret, otpauthUri, verifyTotp } from "./totp.js";

const CHALLENGE_TTL_MS = 5 * 60_000;

/** Petit cache en mémoire avec expiration, indexé par session. */
class Pending<T> {
  private readonly m = new Map<string, { v: T; exp: number }>();
  constructor(private readonly now: () => number) {}
  set(k: string, v: T, ttl: number) {
    for (const [key, e] of this.m) if (e.exp < this.now()) this.m.delete(key);
    this.m.set(k, { v, exp: this.now() + ttl });
  }
  take(k: string): T | undefined {
    const e = this.m.get(k);
    this.m.delete(k);
    return e && e.exp >= this.now() ? e.v : undefined;
  }
  peek(k: string): T | undefined {
    const e = this.m.get(k);
    return e && e.exp >= this.now() ? e.v : undefined;
  }
}

const passkeyScript = "/static/passkey.js";

/** Second facteur obligatoire : TOTP + codes de secours (WEB-03), passkeys WebAuthn (WEB-04). */
export function registerMfa(app: FastifyInstance, ctx: WebContext): MfaStore {
  const { deps, sessions, render } = ctx;
  const now = deps.now ?? Date.now;
  const store = new MfaStore(deps.db, deps.env.MASTER_KEY, now);
  const base = deps.env.PUBLIC_URL.replace(/\/$/, "");
  const origin = new URL(base).origin;
  const rpID = new URL(base).hostname;
  // Par compte : 10 essais de second facteur par quart d'heure, en plus de la limite par IP.
  const loginLimiter = new RateLimiter(10, 15 * 60_000, now);
  const challenges = new Pending<string>(now);
  const pendingTotp = new Pending<string>(now);
  const ttl = sessionTtlSeconds(deps.env);

  const authed = (req: FastifyRequest) => req as AuthedRequest;

  /**
   * Nouvel identifiant de session une fois le second facteur validé (pas de fixation de session).
   * Appelé dans une transaction : le cookie n'est posé qu'après sa validation (`setSession`).
   */
  const promote = (req: FastifyRequest) => {
    const r = authed(req);
    sessions.destroy(r.sessionId);
    return sessions.create(r.session.login, r.session.githubId, ttl * 1000, true);
  };
  const setSession = (req: FastifyRequest, reply: FastifyReply, p: { id: string; session: { login: string } }) => {
    void reply.setCookie(SESSION_COOKIE, p.id, { ...ctx.cookieOpts, maxAge: ttl });
    req.log.info({ login: p.session.login }, "second facteur validé");
  };

  const tooMany = (req: FastifyRequest, reply: FastifyReply): boolean => {
    if (ctx.mfaLimiter.take(req.ip) && loginLimiter.take(authed(req).session.login)) return false;
    void reply.code(429).header("retry-after", "900").type("text/plain").send("Trop de tentatives, réessayez plus tard.");
    return true;
  };

  const qr = (uri: string) => QRCode.toString(uri, { type: "svg", margin: 2, width: 220 });

  // Le serveur ne garde que les empreintes des codes : le fichier est fabriqué à partir des codes renvoyés par la page,
  // acceptés seulement s'ils sont tous des codes inutilisés du compte connecté.
  const backupCodesPage = (codes: string[], csrf: string) =>
    `<div class="card"><p><strong>Codes de secours</strong> : chacun ne sert qu'une fois, si vous perdez l'application TOTP et vos passkeys. ` +
    `Notez-les ou téléchargez-les maintenant, ils ne seront plus affichés.</p><pre>${codes.map(esc).join("\n")}</pre>` +
    `<form method="post" action="/app/security/backup-codes/download">${csrfField(csrf)}` +
    `<input type="hidden" name="codes" value="${esc(codes.join(" "))}">` +
    `<button type="submit" class="secondary">Télécharger (revuo-codes-secours.txt)</button></form></div>`;

  // ---------- Connexion : second facteur ----------

  app.get("/login/2fa", { preHandler: ctx.requirePrimary }, async (req, reply) => {
    const { session } = authed(req);
    if (session.mfaOk) return reply.redirect("/app");
    if (!store.hasFactor(session.login)) return reply.redirect("/login/2fa/setup");
    return twoFaPage(req, reply);
  });

  const twoFaPage = (req: FastifyRequest, reply: FastifyReply, error?: string) => {
    const { session } = authed(req);
    const totpOn = store.totp(session.login)?.confirmed === true;
    const keys = store.passkeys(session.login).length > 0;
    const body =
      (error ? `<p class="error">${esc(error)}</p>` : "") +
      `<p>Bonjour <strong>${esc(session.login)}</strong>, confirmez votre identité.</p>` +
      (keys
        ? `<div class="card"><button type="button" id="passkey-login" data-csrf="${esc(session.csrf)}">Utiliser une passkey</button>` +
          `<p class="error" id="passkey-error" hidden></p></div>`
        : "") +
      (totpOn
        ? `<form method="post" action="/login/2fa/totp" class="card">${csrfField(session.csrf)}` +
          `<label for="code">Code de l'application TOTP</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" required autofocus> ` +
          `<button type="submit">Valider</button></form>`
        : "") +
      `<details class="card"><summary>Utiliser un code de secours</summary><form method="post" action="/login/2fa/backup">${csrfField(session.csrf)}` +
      `<label for="bcode">Code de secours</label><input id="bcode" name="code" autocomplete="off" required> <button type="submit">Valider</button></form></details>` +
      `<form method="post" action="/logout">${csrfField(session.csrf)}<button type="submit" class="link">Annuler</button></form>`;
    return render(reply, "Second facteur", body, req, { scripts: keys ? [passkeyScript] : [], status: error ? 401 : 200 });
  };

  app.post("/login/2fa/totp", { preHandler: ctx.requirePrimary }, async (req, reply) => {
    const { session } = authed(req);
    if (session.mfaOk) return reply.redirect("/app");
    if (tooMany(req, reply)) return reply;
    const t = store.totp(session.login);
    const code = String((req.body as { code?: unknown }).code ?? "");
    const step = t?.confirmed ? verifyTotp(t.secret, code, now(), t.lastStep) : undefined;
    if (step === undefined) {
      req.log.warn({ login: session.login }, "code TOTP refusé");
      return twoFaPage(req, reply, "Code invalide ou déjà utilisé.");
    }
    // Une réinitialisation (CLI) a pu fermer la session entre-temps : contrôle et promotion dans la même transaction.
    const p = store.tx(() => {
      if (!sessions.alive(authed(req).sessionId) || !store.useTotpStep(session.login, step)) return undefined;
      return promote(req);
    });
    if (!p) return reply.redirect("/login");
    setSession(req, reply, p);
    return reply.redirect("/app");
  });

  app.post("/login/2fa/backup", { preHandler: ctx.requirePrimary }, async (req, reply) => {
    const { session } = authed(req);
    if (session.mfaOk) return reply.redirect("/app");
    if (tooMany(req, reply)) return reply;
    const code = String((req.body as { code?: unknown }).code ?? "");
    const res = store.tx(() => {
      if (!sessions.alive(authed(req).sessionId)) return "expired";
      if (!store.useBackupCode(session.login, code)) return "bad";
      return promote(req);
    });
    if (res === "expired") return reply.redirect("/login");
    if (res === "bad") {
      req.log.warn({ login: session.login }, "code de secours refusé");
      return twoFaPage(req, reply, "Code de secours invalide ou déjà utilisé.");
    }
    setSession(req, reply, res);
    req.log.warn({ login: session.login, remaining: store.remainingBackupCodes(session.login) }, "connexion par code de secours");
    return reply.redirect("/app/security");
  });

  app.post("/login/2fa/passkey/options", { preHandler: ctx.requirePrimary }, async (req, reply) => {
    const r = authed(req);
    if (tooMany(req, reply)) return reply;
    const keys = store.passkeys(r.session.login);
    if (keys.length === 0) return reply.code(400).send({ error: "aucune passkey" });
    const options = await generateAuthenticationOptions({
      rpID,
      // SimpleWebAuthn exige la vérification de l'utilisateur (PIN, biométrie) : on la demande explicitement.
      userVerification: "required",
      allowCredentials: keys.map((k) => ({ id: k.credentialId, transports: k.transports as AuthenticatorTransportFuture[] })),
    });
    challenges.set(`auth:${r.sessionId}`, options.challenge, CHALLENGE_TTL_MS);
    return reply.send(options);
  });

  app.post("/login/2fa/passkey/verify", { preHandler: ctx.requirePrimary }, async (req, reply) => {
    const r = authed(req);
    if (r.session.mfaOk) return reply.send({ ok: true, redirect: "/app" });
    const expected = challenges.take(`auth:${r.sessionId}`);
    const response = (req.body as { response?: AuthenticationResponseJSON }).response;
    const key = response ? store.passkeys(r.session.login).find((k) => k.credentialId === response.id) : undefined;
    if (!expected || !response || !key) return reply.code(400).send({ error: "passkey inconnue ou défi expiré" });
    try {
      const v = await verifyAuthenticationResponse({
        response,
        expectedChallenge: expected,
        expectedOrigin: origin,
        expectedRPID: rpID,
        credential: { id: key.credentialId, publicKey: key.publicKey as Uint8Array<ArrayBuffer>, counter: key.counter, transports: key.transports as AuthenticatorTransportFuture[] },
        requireUserVerification: true,
      });
      if (!v.verified) throw new Error("signature refusée");
      // Après l'attente de la vérification : la session et la passkey doivent toujours exister
      // (réinitialisation par le CLI entre-temps), et le compteur ne doit pas reculer.
      const p = store.tx(() => {
        if (!sessions.alive(r.sessionId)) return undefined;
        if (!store.touchPasskey(key.credentialId, v.authenticationInfo.newCounter)) return undefined;
        return promote(req);
      });
      if (!p) throw new Error("session révoquée, passkey retirée ou compteur non croissant");
      setSession(req, reply, p);
    } catch (e) {
      req.log.warn({ login: r.session.login, err: e instanceof Error ? e.message : e }, "passkey refusée");
      return reply.code(401).send({ error: "passkey refusée" });
    }
    return reply.send({ ok: true, redirect: "/app" });
  });

  // ---------- Première connexion : inscription TOTP obligatoire ----------

  app.get("/login/2fa/setup", { preHandler: ctx.requirePrimary }, async (req, reply) => {
    const { session } = authed(req);
    // Un compte qui a déjà un facteur ne peut pas en ajouter sans le valider d'abord.
    if (store.hasFactor(session.login)) return reply.redirect(session.mfaOk ? "/app/security" : "/login/2fa");
    // Secret en attente propre à cette session : une autre session du même compte en voit un autre.
    const key = `setup:${authed(req).sessionId}`;
    let secret = pendingTotp.peek(key);
    if (!secret) {
      secret = newTotpSecret();
      pendingTotp.set(key, secret, 15 * 60_000);
    }
    return setupPage(req, reply, secret);
  });

  const setupPage = async (req: FastifyRequest, reply: FastifyReply, secret: string, error?: string, action = "/login/2fa/setup") => {
    const { session } = authed(req);
    const uri = otpauthUri(secret, session.login, deps.env.APP_NAME);
    const body =
      (error ? `<p class="error">${esc(error)}</p>` : "") +
      `<p>Scannez ce code avec une application TOTP (Aegis, 2FAS, Google Authenticator, 1Password…), puis saisissez le code affiché.</p>` +
      `<div class="card">${await qr(uri)}<p class="muted">Saisie manuelle : <code>${esc(secret.replace(/(.{4})/g, "$1 ").trim())}</code></p></div>` +
      `<form method="post" action="${esc(action)}">${csrfField(session.csrf)}<label for="code">Code à 6 chiffres</label>` +
      `<input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" required autofocus> <button type="submit">Activer</button></form>`;
    return render(reply, "Activer le second facteur", body, req, { status: error ? 400 : 200 });
  };

  app.post("/login/2fa/setup", { preHandler: ctx.requirePrimary }, async (req, reply) => {
    const { session } = authed(req);
    if (store.hasFactor(session.login)) return reply.redirect("/login/2fa");
    if (tooMany(req, reply)) return reply;
    const key = `setup:${authed(req).sessionId}`;
    const secret = pendingTotp.peek(key);
    if (!secret) return reply.redirect("/login/2fa/setup");
    const step = verifyTotp(secret, String((req.body as { code?: unknown }).code ?? ""), now(), 0);
    if (step === undefined) return setupPage(req, reply, secret, "Code invalide, réessayez.");
    // Session vivante et compte toujours sans facteur, vérifiés dans la transaction qui active le secret de cette session.
    const done = store.tx(() => {
      if (!sessions.alive(authed(req).sessionId)) return "expired";
      if (store.hasFactor(session.login)) return "taken";
      store.replaceTotp(session.login, secret, step);
      const codes = store.regenerateBackupCodes(session.login);
      return { codes, ...promote(req) };
    });
    if (done === "expired") return reply.redirect("/login");
    if (done === "taken") return reply.redirect("/login/2fa");
    pendingTotp.take(key);
    setSession(req, reply, done);
    const { codes, session: s2 } = done;
    authed(req).session = s2;
    req.log.info({ login: session.login }, "TOTP activé");
    return render(reply, "Second facteur activé", `<p class="ok">L'application TOTP est activée.</p>${backupCodesPage(codes, s2.csrf)}<p><a href="/app">Continuer</a></p>`, req);
  });

  // ---------- Page Sécurité ----------

  const securityPage = async (req: FastifyRequest, reply: FastifyReply, notice = "") => {
    const { session } = authed(req);
    const t = store.totp(session.login);
    const keys = store.passkeys(session.login);
    const date = (ms: number | null) => (ms ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") : "jamais");
    const canRemoveKey = (t?.confirmed ?? false) || keys.length > 1;
    const body =
      notice +
      `<h2>Application TOTP</h2><p>${t?.confirmed ? '<span class="ok">Active</span>' : '<span class="muted">Inactive</span>'}</p>` +
      `<p><a href="/app/security/totp">${t?.confirmed ? "Remplacer l'application TOTP" : "Activer une application TOTP"}</a></p>` +
      `<h2>Passkeys</h2>` +
      (keys.length
        ? `<table><thead><tr><th>Nom</th><th>Ajoutée</th><th>Dernière utilisation</th><th></th></tr></thead><tbody>` +
          keys
            .map(
              (k) =>
                `<tr><td>${esc(k.name)}</td><td>${date(k.createdAt)}</td><td>${date(k.lastUsedAt)}</td><td>` +
                (canRemoveKey
                  ? `<form method="post" action="/app/security/passkeys/delete" class="inline">${csrfField(session.csrf)}<input type="hidden" name="id" value="${esc(k.credentialId)}"><button type="submit" class="secondary">Retirer</button></form>`
                  : `<span class="muted">dernier facteur</span>`) +
                `</td></tr>`,
            )
            .join("") +
          `</tbody></table>`
        : `<p class="muted">Aucune passkey.</p>`) +
      `<div class="card"><label for="passkey-name">Nom de la nouvelle passkey</label><input id="passkey-name" maxlength="60" placeholder="ex. MacBook, YubiKey"> ` +
      `<button type="button" id="passkey-add" data-csrf="${esc(session.csrf)}">Ajouter une passkey</button><p class="error" id="passkey-error" hidden></p></div>` +
      `<h2>Codes de secours</h2><p>${store.remainingBackupCodes(session.login)} code(s) restant(s).</p>` +
      `<form method="post" action="/app/security/backup-codes">${csrfField(session.csrf)}<button type="submit" class="secondary">Générer de nouveaux codes</button></form>` +
      `<p class="muted">Les anciens codes deviennent invalides.</p>`;
    return render(reply, "Sécurité", body, req, { scripts: [passkeyScript] });
  };

  app.get("/app/security", { preHandler: ctx.requireAuth }, async (req, reply) => securityPage(req, reply));

  app.post("/app/security/backup-codes", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const r = authed(req);
    // La session a pu être révoquée (reset-mfa) depuis le contrôle d'accès : vérifiée dans la transaction d'écriture.
    const codes = store.tx(() => (sessions.alive(r.sessionId) ? store.regenerateBackupCodes(r.session.login) : undefined));
    if (!codes) return reply.redirect("/login");
    req.log.info({ login: r.session.login }, "codes de secours régénérés");
    return securityPage(req, reply, backupCodesPage(codes, r.session.csrf));
  });

  app.post("/app/security/backup-codes/download", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { session } = authed(req);
    const raw = (req.body as Record<string, unknown> | undefined)?.codes;
    const codes = typeof raw === "string" ? raw.split(/\s+/).filter(Boolean) : [];
    // Que des codes valides et inutilisés de ce compte : la route ne renvoie jamais un texte choisi par la requête.
    if (codes.length === 0 || codes.length > 10 || !codes.every((c) => store.isUnusedBackupCode(session.login, c))) {
      return reply.code(400).type("text/plain").send("Codes de secours introuvables ou déjà utilisés : générez-en de nouveaux sur la page Sécurité.");
    }
    const text =
      `${deps.env.APP_NAME} : codes de secours de ${session.login} (${new URL(deps.env.PUBLIC_URL).host})\n` +
      `Créés le ${new Date().toISOString().slice(0, 10)}. Chaque code ne sert qu'une fois. Gardez ce fichier hors ligne.\n\n` +
      codes.join("\n") +
      "\n";
    return reply
      .header("content-disposition", 'attachment; filename="revuo-codes-secours.txt"')
      .header("cache-control", "no-store")
      .type("text/plain; charset=utf-8")
      .send(text);
  });

  app.post("/app/security/passkeys/delete", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const r = authed(req);
    const id = String((req.body as { id?: unknown }).id ?? "");
    // Contrôle du dernier facteur, retrait et fermeture des autres sessions : une seule transaction.
    const res = store.tx(() => {
      const lastFactor = store.totp(r.session.login)?.confirmed !== true && store.passkeys(r.session.login).length <= 1;
      if (lastFactor) return "last";
      if (!store.deletePasskey(r.session.login, id)) return "absent";
      sessions.destroyAllFor(r.session.login, r.sessionId);
      return "ok";
    });
    if (res === "last") return securityPage(req, reply, `<p class="error">Impossible de retirer le dernier facteur.</p>`);
    if (res === "ok") req.log.info({ login: r.session.login }, "passkey retirée");
    return reply.redirect("/app/security");
  });

  app.get("/app/security/totp", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const r = authed(req);
    let secret = pendingTotp.peek(r.sessionId);
    if (!secret) {
      secret = newTotpSecret();
      pendingTotp.set(r.sessionId, secret, 15 * 60_000);
    }
    return setupPage(req, reply, secret, undefined, "/app/security/totp");
  });

  app.post("/app/security/totp", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const r = authed(req);
    if (tooMany(req, reply)) return reply;
    const secret = pendingTotp.peek(r.sessionId);
    if (!secret) return reply.redirect("/app/security/totp");
    const step = verifyTotp(secret, String((req.body as { code?: unknown }).code ?? ""), now(), 0);
    if (step === undefined) return setupPage(req, reply, secret, "Code invalide, réessayez.", "/app/security/totp");
    const replaced = store.tx(() => {
      if (!sessions.alive(r.sessionId)) return false;
      store.replaceTotp(r.session.login, secret, step);
      sessions.destroyAllFor(r.session.login, r.sessionId);
      return true;
    });
    if (!replaced) return reply.redirect("/login");
    pendingTotp.take(r.sessionId);
    req.log.info({ login: r.session.login }, "application TOTP remplacée");
    return securityPage(req, reply, `<p class="ok">Nouvelle application TOTP active. Les autres sessions ont été fermées.</p>`);
  });

  app.post("/app/security/passkeys/options", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const r = authed(req);
    const options = await generateRegistrationOptions({
      rpName: deps.env.APP_NAME,
      rpID,
      userName: r.session.login,
      userID: new TextEncoder().encode(`gh:${r.session.githubId}`),
      attestationType: "none",
      excludeCredentials: store.passkeys(r.session.login).map((k) => ({ id: k.credentialId, transports: k.transports as AuthenticatorTransportFuture[] })),
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    });
    challenges.set(`reg:${r.sessionId}`, options.challenge, CHALLENGE_TTL_MS);
    return reply.send(options);
  });

  app.post("/app/security/passkeys/verify", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const r = authed(req);
    const expected = challenges.take(`reg:${r.sessionId}`);
    const body = req.body as { response?: RegistrationResponseJSON; name?: unknown };
    if (!expected || !body.response) return reply.code(400).send({ error: "défi expiré, recommencez" });
    try {
      const v = await verifyRegistrationResponse({
        response: body.response,
        expectedChallenge: expected,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
      });
      if (!v.verified) throw new Error("inscription refusée");
      const c = v.registrationInfo.credential;
      const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : "Passkey";
      // La session a pu être révoquée pendant la vérification : on ne l'ajoute que si elle existe encore.
      const added = store.tx(() => {
        if (!sessions.alive(r.sessionId)) return false;
        store.addPasskey(r.session.login, { credentialId: c.id, publicKey: c.publicKey, counter: c.counter, transports: c.transports ?? [], name });
        sessions.destroyAllFor(r.session.login, r.sessionId);
        return true;
      });
      if (!added) return reply.code(401).send({ error: "session expirée, reconnectez-vous" });
    } catch (e) {
      req.log.warn({ login: r.session.login, err: e instanceof Error ? e.message : e }, "inscription de passkey refusée");
      return reply.code(400).send({ error: "passkey refusée" });
    }
    req.log.info({ login: r.session.login }, "passkey ajoutée");
    return reply.send({ ok: true, redirect: "/app/security" });
  });

  app.get(passkeyScript, async (_req, reply) => reply.type("text/javascript").header("cache-control", "no-cache").send(PASSKEY_JS));

  return store;
}

/** Script navigateur des passkeys (aucune dépendance, servi depuis notre origine pour la CSP). */
const PASSKEY_JS = `
const toBuf = (s) => { const b = s.replace(/-/g, "+").replace(/_/g, "/"); const p = b + "=".repeat((4 - (b.length % 4)) % 4); return Uint8Array.from(atob(p), (c) => c.charCodeAt(0)).buffer; };
const toB64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
const post = async (url, csrf, body) => {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify(body || {}), credentials: "same-origin" });
  // Session expirée pendant l'invite : le serveur redirige vers la connexion.
  if (r.redirected) { location.href = r.url; throw new Error("Session expirée, reconnexion…"); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || ("Erreur " + r.status));
  return j;
};
const showError = (e) => { const el = document.getElementById("passkey-error"); if (el) { el.hidden = false; el.textContent = e.message || String(e); } };
const login = document.getElementById("passkey-login");
if (login) login.addEventListener("click", async () => {
  try {
    const csrf = login.dataset.csrf;
    const o = await post("/login/2fa/passkey/options", csrf);
    o.challenge = toBuf(o.challenge);
    (o.allowCredentials || []).forEach((c) => { c.id = toBuf(c.id); });
    const cred = await navigator.credentials.get({ publicKey: o });
    const r = cred.response;
    const res = await post("/login/2fa/passkey/verify", csrf, { response: {
      id: cred.id, rawId: toB64u(cred.rawId), type: cred.type, clientExtensionResults: cred.getClientExtensionResults(),
      authenticatorAttachment: cred.authenticatorAttachment || undefined,
      response: { clientDataJSON: toB64u(r.clientDataJSON), authenticatorData: toB64u(r.authenticatorData), signature: toB64u(r.signature), userHandle: r.userHandle ? toB64u(r.userHandle) : undefined },
    } });
    location.href = res.redirect;
  } catch (e) { showError(e); }
});
const add = document.getElementById("passkey-add");
if (add) add.addEventListener("click", async () => {
  try {
    const csrf = add.dataset.csrf;
    const o = await post("/app/security/passkeys/options", csrf);
    o.challenge = toBuf(o.challenge);
    o.user.id = toBuf(o.user.id);
    (o.excludeCredentials || []).forEach((c) => { c.id = toBuf(c.id); });
    const cred = await navigator.credentials.create({ publicKey: o });
    const r = cred.response;
    const name = (document.getElementById("passkey-name") || {}).value || "";
    const res = await post("/app/security/passkeys/verify", csrf, { name, response: {
      id: cred.id, rawId: toB64u(cred.rawId), type: cred.type, clientExtensionResults: cred.getClientExtensionResults(),
      authenticatorAttachment: cred.authenticatorAttachment || undefined,
      response: { clientDataJSON: toB64u(r.clientDataJSON), attestationObject: toB64u(r.attestationObject), transports: r.getTransports ? r.getTransports() : [] },
    } });
    location.href = res.redirect;
  } catch (e) { showError(e); }
});
`;
