import { randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Env } from "../config/env.js";
import type { SecretStore } from "../db/index.js";

export function buildManifest(env: Pick<Env, "APP_NAME" | "PUBLIC_URL">) {
  const base = env.PUBLIC_URL.replace(/\/$/, "");
  return {
    name: env.APP_NAME,
    url: base,
    hook_attributes: { url: `${base}/webhooks/github`, active: true },
    redirect_url: `${base}/setup/callback`,
    // Connexion au site de configuration (OAuth de l'app GitHub).
    callback_urls: [`${base}/auth/github/callback`],
    request_oauth_on_install: false,
    public: false,
    // Permissions minimales : lire le code, écrire revues et commentaires.
    default_permissions: { metadata: "read", contents: "read", pull_requests: "write", issues: "write" },
    default_events: ["pull_request", "issue_comment", "pull_request_review_comment"],
  };
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const page = (title: string, body: string) =>
  `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>${esc(title)}</title>` +
  `<meta name="viewport" content="width=device-width,initial-scale=1"></head>` +
  `<body style="font-family:system-ui;max-width:40rem;margin:3rem auto;padding:0 1rem">${body}</body></html>`;

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface SetupDeps {
  env: Env;
  secrets: SecretStore;
  fetch?: typeof fetch;
  now?: () => number;
}

const STATE_TTL_MS = 10 * 60_000;

/** Pages de création de l'app GitHub par manifeste (flux « en un clic »). */
export function registerSetupRoutes(app: FastifyInstance, deps: SetupDeps): void {
  const f = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const states = new Map<string, number>();
  const configured = () => deps.secrets.get("github_app_id") !== undefined;

  app.get("/setup", async (req, reply) => {
    const { token, org } = req.query as { token?: string; org?: string };
    if (!deps.env.SETUP_TOKEN) return reply.code(404).send();
    if (!token || !safeEqual(token, deps.env.SETUP_TOKEN)) return reply.code(401).type("text/html").send(page("Refusé", "<p>Jeton invalide.</p>"));
    if (configured()) return reply.code(409).type("text/html").send(page("Déjà configuré", "<p>L'app GitHub est déjà créée.</p>"));
    if (org !== undefined && !/^[A-Za-z0-9-]{1,39}$/.test(org)) return reply.code(400).send({ error: "org invalide" });

    const state = randomBytes(24).toString("base64url");
    states.set(state, now() + STATE_TTL_MS);
    const target = org
      ? `https://github.com/organizations/${org}/settings/apps/new?state=${state}`
      : `https://github.com/settings/apps/new?state=${state}`;
    const manifest = JSON.stringify(buildManifest(deps.env));
    return reply.type("text/html").send(
      page(
        "Créer l'app GitHub",
        `<h1>Créer l'app « ${esc(deps.env.APP_NAME)} »</h1>` +
          `<p>Un clic envoie le manifeste à GitHub, qui crée l'app et vous renvoie ici.</p>` +
          `<form method="post" action="${esc(target)}">` +
          `<input type="hidden" name="manifest" value="${esc(manifest)}">` +
          `<button type="submit" style="font-size:1.1rem;padding:.6rem 1.2rem">Créer l'app sur GitHub</button></form>`,
      ),
    );
  });

  app.get("/setup/callback", async (req, reply) => {
    const { code, state } = req.query as { code?: string; state?: string };
    const expires = state ? states.get(state) : undefined;
    if (state) states.delete(state); // usage unique
    if (!code || !expires || expires < now()) {
      return reply.code(400).type("text/html").send(page("Erreur", "<p>État expiré ou invalide. Relancez /setup.</p>"));
    }
    if (configured()) return reply.code(409).type("text/html").send(page("Déjà configuré", "<p>L'app existe déjà.</p>"));

    const res = await f(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
      method: "POST",
      headers: { accept: "application/vnd.github+json", "user-agent": "revuo" },
    });
    if (!res.ok) {
      req.log.error({ status: res.status }, "conversion du manifeste refusée");
      return reply.code(502).type("text/html").send(page("Erreur GitHub", "<p>GitHub a refusé la conversion du manifeste.</p>"));
    }
    const data = (await res.json()) as {
      id: number; slug: string; pem: string; webhook_secret: string; client_id: string; client_secret: string;
    };
    // Une seule transaction : une interruption laisse la configuration complète ou absente, jamais à moitié.
    deps.secrets.setMany({
      github_app_id: String(data.id),
      github_app_slug: data.slug,
      github_app_pem: data.pem,
      github_webhook_secret: data.webhook_secret,
      github_client_id: data.client_id,
      github_client_secret: data.client_secret,
    });
    return reply.redirect(`https://github.com/apps/${encodeURIComponent(data.slug)}/installations/new`);
  });
}
