import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import fastifyCookie from "@fastify/cookie";
import fastifyFormbody from "@fastify/formbody";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { type Env, sessionTtlSeconds } from "../config/env.js";
import type { SecretStore } from "../db/index.js";
import { type User, UserStore } from "../accounts/users.js";
import { OwnershipStore } from "../accounts/ownership.js";
import { Credentials } from "../accounts/credentials.js";
import { ProviderOrderStore } from "../accounts/orders.js";
import { RepoModeStore } from "../accounts/repo-mode.js";
import type { Scope } from "../review/store.js";
import { CSS, CSS_VERSION, esc, layout } from "./html.js";

/** Fichiers de polices servis sous /static/fonts/ (noms repris par les @font-face de html.ts). */
const FONT_FILES: Record<string, string> = {
  "newsreader.woff2": "@fontsource-variable/newsreader/files/newsreader-latin-wght-normal.woff2",
  "jakarta.woff2": "@fontsource-variable/plus-jakarta-sans/files/plus-jakarta-sans-latin-wght-normal.woff2",
};
import { RateLimiter } from "./ratelimit.js";
import { type Session, SessionStore } from "./sessions.js";

export interface WebDeps {
  env: Env;
  secrets: SecretStore;
  db: DatabaseSync;
  fetch?: typeof fetch;
  now?: () => number;
  /** Dépôts où l'app GitHub est installée (page Dépôts). */
  listRepos?: () => Promise<{ fullName: string; private: boolean; installationId?: number }[]>;
  /** Relance une revue de PR (bouton de l'historique) ; absent : bouton masqué. */
  rerunReview?: (repo: string, pr: number, by: string) => "queued" | "disabled" | "no-installation";
}

export interface AuthedRequest extends FastifyRequest {
  session: Session;
  sessionId: string;
  /** Compte du site (rôle effectif, `.env` compris). */
  user: User;
}

export const SESSION_COOKIE = "revuo_sid";
const STATE_COOKIE = "revuo_oauth";
const STATE_TTL_MS = 10 * 60_000;

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Contexte partagé par les routes du site (auth, CSRF, rendu). */
export interface WebContext {
  deps: WebDeps;
  sessions: SessionStore;
  /** Comptes du site (USR-01). */
  users: UserStore;
  /** Rattachement des dépôts aux comptes (USR-02). */
  ownership: OwnershipStore;
  /** Identifiants d'IA de l'instance et des comptes (USR-03). */
  credentials: Credentials;
  /** Ordre de repli par défaut des fournisseurs, par compte et pour l'instance (remplace PROVIDER_ORDER). */
  orders: ProviderOrderStore;
  /** « Tous les dépôts » par compte et pour l'instance (REP-01). */
  repoModes: RepoModeStore;
  /** Revues visibles : celles des dépôts du compte, tout pour un administrateur. */
  scopeOf: (req: FastifyRequest) => Scope | undefined;
  /** Le compte connecté peut-il voir et régler ce dépôt ? */
  canSeeRepo: (req: FastifyRequest, repo: string) => boolean;
  /** Limiteur de la connexion GitHub (par IP). */
  authLimiter: RateLimiter;
  /** Limiteur des essais de second facteur (par IP), distinct de celui de la connexion GitHub. */
  mfaLimiter: RateLimiter;
  /** preHandler : session valide et second facteur validé. */
  requireAuth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  /** preHandler : session valide (second facteur pas encore validé). */
  requirePrimary: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  /** preHandler : comme requireAuth, et compte administrateur. */
  requireAdmin: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  /** Envoie une page HTML complète. */
  render: (reply: FastifyReply, title: string, body: string, req?: FastifyRequest, opts?: { scripts?: string[]; status?: number }) => FastifyReply;
  cookieOpts: { httpOnly: true; sameSite: "lax"; secure: boolean; path: string };
}

/** Enregistre le site de configuration : connexion GitHub, sessions, CSRF, limitation de débit. */
export function registerWeb(app: FastifyInstance, deps: WebDeps): WebContext {
  const now = deps.now ?? Date.now;
  const f = deps.fetch ?? fetch;
  const base = deps.env.PUBLIC_URL.replace(/\/$/, "");
  const origin = new URL(base).origin;
  const sessions = new SessionStore(deps.db, now);
  const users = new UserStore(deps.db, deps.env);
  const ownership = new OwnershipStore(deps.db);
  const credentials = new Credentials(deps.db, deps.env, deps.secrets, now);
  const orders = new ProviderOrderStore(deps.db, deps.env);
  const repoModes = new RepoModeStore(deps.db, deps.env);
  const scopeOf = (req: FastifyRequest): Scope | undefined => {
    const u = (req as AuthedRequest).user;
    return u.role === "admin" ? undefined : { ownerId: u.id };
  };
  const canSeeRepo = (req: FastifyRequest, repo: string): boolean => {
    const u = (req as AuthedRequest).user;
    return u.role === "admin" || ownership.ownerOfRepo(repo) === u.id;
  };
  const authLimiter = new RateLimiter(20, 15 * 60_000, now);
  // Budget distinct pour les retours OAuth : un départ accepté n'est jamais bloqué à son retour.
  const callbackLimiter = new RateLimiter(20, 15 * 60_000, now);
  const mfaLimiter = new RateLimiter(20, 15 * 60_000, now);
  const cookieOpts = { httpOnly: true as const, sameSite: "lax" as const, secure: base.startsWith("https://"), path: "/" };
  const states = new Map<string, number>();

  void app.register(fastifyCookie);
  void app.register(fastifyFormbody, { bodyLimit: 256 * 1024 });

  // En-têtes de sécurité sur toutes les pages HTML.
  app.addHook("onSend", async (_req, reply, payload) => {
    const type = String(reply.getHeader("content-type") ?? "");
    if (type.startsWith("text/html")) {
      reply.header(
        "content-security-policy",
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https://avatars.githubusercontent.com; form-action 'self' https://github.com; frame-ancestors 'none'; base-uri 'none'",
      );
      reply.header("x-frame-options", "DENY");
      reply.header("referrer-policy", "same-origin");
      reply.header("cache-control", "no-store");
    }
    reply.header("x-content-type-options", "nosniff");
    return payload;
  });

  const sessionOf = (req: FastifyRequest) => {
    const id = req.cookies[SESSION_COOKIE];
    const session = sessions.get(id);
    if (!session || !id) return undefined;
    // Un compte suspendu, ou retiré de .env, perd aussitôt ses sessions.
    const user = users.effective(session.login);
    if (!user) {
      sessions.destroyAllFor(session.login);
      return undefined;
    }
    // Session ouverte par un autre compte GitHub qui portait ce login : elle ne vaut rien pour le titulaire actuel.
    if (user.githubId !== null && user.githubId !== session.githubId) {
      sessions.destroy(id);
      return undefined;
    }
    return { id, session, user };
  };

  /** Toute requête qui modifie l'état doit porter le jeton CSRF de la session et venir de notre origine. */
  const checkCsrf = (req: FastifyRequest, session: Session): boolean => {
    if (req.method === "GET" || req.method === "HEAD") return true;
    const o = req.headers.origin;
    if (o !== undefined && o !== origin) return false;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const token = typeof body._csrf === "string" ? body._csrf : String(req.headers["x-csrf-token"] ?? "");
    return token !== "" && safeEqual(token, session.csrf);
  };

  /** Réponse au refus CSRF. « Origin: null » vient presque toujours d'un proxy qui ajoute « Referrer-Policy: no-referrer ». */
  const refuseCsrf = (req: FastifyRequest, reply: FastifyReply) => {
    if (req.headers.origin === "null") {
      req.log.warn("requête refusée : Origin null, un proxy ajoute sans doute Referrer-Policy: no-referrer");
      return reply
        .code(403)
        .type("text/plain")
        .send(
          "Jeton CSRF invalide : le navigateur a masqué l'origine de la requête (Origin: null). " +
            "Un proxy ajoute probablement l'en-tête « Referrer-Policy: no-referrer » : retirez-le, Revuo pose déjà « same-origin ».",
        );
    }
    return reply.code(403).type("text/plain").send("Jeton CSRF invalide");
  };

  const guard = (needMfa: boolean, needAdmin = false) => async (req: FastifyRequest, reply: FastifyReply) => {
    const s = sessionOf(req);
    if (!s) return reply.redirect("/login");
    if (needMfa && !s.session.mfaOk) return reply.redirect("/login/2fa");
    if (!checkCsrf(req, s.session)) return refuseCsrf(req, reply);
    (req as AuthedRequest).session = s.session;
    (req as AuthedRequest).sessionId = s.id;
    (req as AuthedRequest).user = s.user;
    if (needAdmin && s.user.role !== "admin") return reply.code(403).type("text/plain").send("Réservé aux administrateurs");
  };

  const render: WebContext["render"] = (reply, title, body, req, opts = {}) => {
    const s = req ? (req as Partial<AuthedRequest>).session : undefined;
    const u = req ? (req as Partial<AuthedRequest>).user : undefined;
    const user = s?.mfaOk ? { login: s.login, csrf: s.csrf, admin: u?.role === "admin", path: req?.url.split("?")[0] } : undefined;
    return reply.code(opts.status ?? 200).type("text/html; charset=utf-8").send(layout(title, body, user, opts));
  };

  const limited = (req: FastifyRequest, reply: FastifyReply, limiter = authLimiter): boolean => {
    if (limiter.take(req.ip)) return false;
    void reply.code(429).header("retry-after", "900").type("text/plain").send("Trop de tentatives, réessayez plus tard.");
    return true;
  };

  // Polices du site (licence SIL OFL), servies depuis les paquets npm : aucun appel à un service tiers.
  const fonts: Record<string, Buffer> = {};
  const requireFont = createRequire(import.meta.url);
  for (const [name, file] of Object.entries(FONT_FILES)) {
    try {
      fonts[name] = readFileSync(requireFont.resolve(file));
    } catch {
      // Police absente : le site retombe sur les polices système (voir --serif et --sans).
    }
  }
  app.get("/static/fonts/:name", async (request, reply) => {
    const buf = fonts[(request.params as { name: string }).name];
    if (!buf) return reply.code(404).type("text/plain").send("Police inconnue");
    return reply.type("font/woff2").header("cache-control", "public, max-age=604800, immutable").send(buf);
  });

  // Adresse versionnée (`?v=` = CSS_VERSION) : longue durée si la version demandée est la bonne, sinon pas de cache.
  app.get("/static/app.css", async (request, reply) => {
    const v = (request.query as { v?: unknown }).v;
    const cache = v === CSS_VERSION ? "public, max-age=31536000, immutable" : "no-cache";
    return reply.type("text/css").header("cache-control", cache).send(CSS);
  });

  app.get("/", async (_req, reply) => reply.redirect("/app"));

  app.get("/login", async (req, reply) => {
    if (sessionOf(req)?.session.mfaOk) return reply.redirect("/app");
    const ready = deps.secrets.get("github_client_id") !== undefined;
    const mode = deps.env.SIGNUP_MODE;
    const envListed = deps.env.WEB_ALLOWED_LOGINS.length > 0 || deps.env.ADMIN_LOGINS.length > 0;
    const intro =
      mode === "open"
        ? "Connexion ou inscription avec votre compte GitHub, puis second facteur."
        : mode === "approval"
          ? "Connexion avec votre compte GitHub, puis second facteur. Un nouveau compte doit être validé par un administrateur."
          : "Accès réservé aux comptes autorisés, avec second facteur.";
    // Le bouton reste affiché : un compte activé sur le site entre même si .env ne liste personne ; le retour de GitHub décide.
    const notice =
      !envListed && mode === "closed"
        ? `<p class="error">Aucun compte n'est listé dans <code>.env</code> : renseignez <code>ADMIN_LOGINS</code> (ou <code>WEB_ALLOWED_LOGINS</code>) pour le premier administrateur.</p>`
        : "";
    const body = !ready
      ? `<p>L'app GitHub n'est pas encore créée : ouvrez <code>/setup</code> (voir la doc d'installation).</p>`
      : `${notice}<p>${intro}</p><p><a class="button" href="/auth/github">Se connecter avec GitHub</a></p>`;
    return render(reply, "Connexion", body);
  });

  app.get("/auth/github", async (req, reply) => {
    if (limited(req, reply)) return reply;
    const clientId = deps.secrets.get("github_client_id");
    if (!clientId) return reply.redirect("/login");
    for (const [k, exp] of states) if (exp < now()) states.delete(k);
    const state = randomBytes(24).toString("base64url");
    states.set(state, now() + STATE_TTL_MS);
    // L'état est aussi lié au navigateur : un lien de connexion forgé ne peut pas ouvrir une session chez quelqu'un d'autre.
    void reply.setCookie(STATE_COOKIE, state, { ...cookieOpts, maxAge: STATE_TTL_MS / 1000 });
    const url = new URL("https://github.com/login/oauth/authorize");
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", `${base}/auth/github/callback`);
    url.searchParams.set("state", state);
    url.searchParams.set("allow_signup", "false");
    return reply.redirect(url.toString());
  });

  app.get("/auth/github/callback", async (req, reply) => {
    if (limited(req, reply, callbackLimiter)) return reply;
    const { code, state } = req.query as { code?: string; state?: string };
    const cookieState = req.cookies[STATE_COOKIE];
    const exp = state ? states.get(state) : undefined;
    const fail = (msg: string, status = 400) => render(reply, "Connexion refusée", `<p class="error">${esc(msg)}</p><p><a href="/login">Recommencer</a></p>`, undefined, { status });
    // Le cookie d'état n'est effacé que s'il appartient à ce retour : un retour d'un autre onglet ne casse pas la connexion en cours.
    if (!state || !cookieState || !safeEqual(cookieState, state)) return fail("État de connexion invalide ou expiré.");
    states.delete(state);
    void reply.clearCookie(STATE_COOKIE, { path: "/" });
    if (!code || !exp || exp < now()) return fail("État de connexion invalide ou expiré.");
    const clientId = deps.secrets.get("github_client_id");
    const clientSecret = deps.secrets.get("github_client_secret");
    if (!clientId || !clientSecret) return fail("App GitHub non configurée.", 503);

    // Erreur réseau vers GitHub : page d'échec avec lien « Recommencer » (l'état OAuth est déjà consommé).
    const unreachable = (e: unknown) => {
      req.log.warn({ err: e instanceof Error ? e.message : e }, "GitHub injoignable pendant la connexion");
      return fail("GitHub est injoignable, réessayez.", 502);
    };
    let tokRes: Response;
    try {
      tokRes = await f("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json", "user-agent": "revuo" },
        body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: `${base}/auth/github/callback` }),
      });
    } catch (e) {
      return unreachable(e);
    }
    const tok = (await tokRes.json().catch(() => ({}))) as { access_token?: string };
    if (!tokRes.ok || !tok.access_token) {
      req.log.warn({ status: tokRes.status }, "échange du code OAuth refusé");
      return fail("GitHub a refusé la connexion.", 502);
    }
    let userRes: Response;
    try {
      userRes = await f("https://api.github.com/user", {
        headers: { authorization: `Bearer ${tok.access_token}`, accept: "application/vnd.github+json", "user-agent": "revuo" },
      });
    } catch (e) {
      return unreachable(e);
    }
    const user = (await userRes.json().catch(() => ({}))) as { login?: string; id?: number };
    // Le jeton utilisateur ne sert qu'à connaître l'identité : il n'est jamais conservé.
    if (!userRes.ok || !user.login || typeof user.id !== "number") return fail("Profil GitHub illisible.", 502);
    const login = user.login.toLowerCase();
    const outcome = users.onLogin(login, user.id);
    if (outcome.kind === "refused") {
      req.log.warn({ login, reason: outcome.reason }, "connexion refusée");
      return fail(outcome.reason === "closed" ? "Ce compte GitHub n'est pas autorisé." : "Ce compte est désactivé.", 403);
    }
    if (outcome.kind === "pending") {
      req.log.info({ login }, "connexion d'un compte en attente de validation");
      return render(
        reply,
        "Compte en attente",
        `<p>Votre compte <strong>${esc(login)}</strong> est enregistré. Un administrateur doit le valider avant votre première connexion.</p><p><a href="/login">Retour</a></p>`,
      );
    }
    const ttl = sessionTtlSeconds(deps.env);
    const { id } = sessions.create(login, user.id, ttl * 1000, false);
    void reply.setCookie(SESSION_COOKIE, id, { ...cookieOpts, maxAge: ttl });
    req.log.info({ login }, "connexion GitHub réussie");
    return reply.redirect("/login/2fa");
  });

  app.post("/logout", async (req, reply) => {
    const s = sessionOf(req);
    if (s) {
      if (!checkCsrf(req, s.session)) return refuseCsrf(req, reply);
      sessions.destroy(s.id);
    }
    void reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return reply.redirect("/login");
  });

  const ctx: WebContext = {
    deps,
    sessions,
    users,
    ownership,
    credentials,
    orders,
    repoModes,
    scopeOf,
    canSeeRepo,
    authLimiter,
    mfaLimiter,
    requireAuth: guard(true),
    requirePrimary: guard(false),
    requireAdmin: guard(true, true),
    render,
    cookieOpts,
  };

  return ctx;
}
