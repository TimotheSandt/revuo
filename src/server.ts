import type { DatabaseSync } from "node:sqlite";
import Fastify, { type FastifyInstance } from "fastify";
import type { Env } from "./config/env.js";
import type { SecretStore } from "./db/index.js";
import { registerSetupRoutes } from "./github/manifest.js";
import { verifySignature } from "./github/signature.js";
import { registerWeb, type WebDeps } from "./web/index.js";
import { registerAdminPages } from "./web/admin.js";
import { registerHistoryPages } from "./web/history.js";
import { registerMfa } from "./web/mfa.js";
import { registerProviderPages } from "./web/providers.js";
import { registerRepoPages } from "./web/repos.js";
import { registerSharingPages } from "./web/sharing.js";

export interface WebhookEvent {
  event: string;
  deliveryId: string;
  payload: unknown;
}

export interface ServerDeps {
  env: Env;
  secrets: SecretStore;
  onWebhook: (e: WebhookEvent) => void | Promise<void>;
  fetch?: typeof fetch;
  /** Base de données : active le site de configuration (/login, /app). */
  db?: DatabaseSync;
  now?: () => number;
  listRepos?: WebDeps["listRepos"];
  rerunReview?: WebDeps["rerunReview"];
}

/** Requête journalisée sans sa chaîne de requête : le code et l'état OAuth du callback n'entrent jamais dans les logs. */
export function logRequest(req: { method: string; url: string; id?: unknown; ip?: string }) {
  return { method: req.method, url: req.url.split("?")[0], id: req.id, remoteAddress: req.ip };
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const app = Fastify({
    // Seuls les sauts ajoutés par nos proxys comptent : une valeur X-Forwarded-For forgée par le client est ignorée.
    trustProxy: deps.env.TRUST_PROXY || false,
    bodyLimit: 10 * 1024 * 1024,
    logger: { level: process.env.LOG_LEVEL ?? "info", redact: ["req.headers.authorization"], serializers: { req: logRequest } },
  });

  // Corps brut conservé : la signature HMAC porte sur les octets exacts.
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (req, body, done) => {
    (req as unknown as { rawBody: Buffer }).rawBody = body as Buffer;
    try {
      done(null, body.length ? JSON.parse(body.toString("utf8")) : {});
    } catch (e) {
      done(e as Error);
    }
  });

  registerSetupRoutes(app, { env: deps.env, secrets: deps.secrets, fetch: deps.fetch });

  if (deps.db) {
    const web = registerWeb(app, { env: deps.env, secrets: deps.secrets, db: deps.db, fetch: deps.fetch, now: deps.now, listRepos: deps.listRepos, rerunReview: deps.rerunReview });
    registerMfa(app, web);
    registerRepoPages(app, web);
    registerProviderPages(app, web);
    registerHistoryPages(app, web);
    registerAdminPages(app, web);
    registerSharingPages(app, web);
  }

  app.get("/healthz", async () => ({ status: "ok" }));

  app.post("/webhooks/github", async (req, reply) => {
    const secret = deps.secrets.get("github_webhook_secret");
    if (!secret) return reply.code(503).send({ error: "app GitHub non configurée" });
    const raw = (req as unknown as { rawBody?: Buffer }).rawBody;
    const sig = req.headers["x-hub-signature-256"];
    if (!raw || !verifySignature(secret, raw, typeof sig === "string" ? sig : undefined)) {
      return reply.code(401).send({ error: "signature invalide" });
    }
    const event = String(req.headers["x-github-event"] ?? "");
    const deliveryId = String(req.headers["x-github-delivery"] ?? "");
    // Réponse immédiate : GitHub coupe à 10 s, le traitement part en arrière-plan.
    void Promise.resolve(deps.onWebhook({ event, deliveryId, payload: req.body })).catch((err) =>
      req.log.error({ err, deliveryId }, "échec du traitement du webhook"),
    );
    return reply.code(202).send({ accepted: true });
  });

  return app;
}
