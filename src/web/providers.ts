import type { FastifyInstance } from "fastify";
import { instanceSecretName, userSecretName } from "../accounts/credentials.js";
import type { SecretStore } from "../db/index.js";
import { KNOWN_PROVIDERS, type ProviderKeys } from "../providers/index.js";
import { csrfField, esc } from "./html.js";
import type { AuthedRequest, WebContext } from "./index.js";

/** Identifiants de l'instance saisis sur le site ; ils priment sur l'environnement. */
export function providerKeysFrom(secrets: SecretStore): ProviderKeys {
  const keys: ProviderKeys = {};
  for (const p of KNOWN_PROVIDERS) {
    const v = secrets.get(instanceSecretName(p.id));
    if (v) keys[p.key] = v;
  }
  return keys;
}

/**
 * Nom du secret d'une clé pour le compte connecté : clés de l'instance pour un administrateur,
 * clés du compte pour un membre (USR-03).
 */
const secretFor = (req: AuthedRequest, providerId: string) =>
  req.user.role === "admin" ? instanceSecretName(providerId) : userSecretName(req.user.id, providerId);

/** WEB-09 : saisie, remplacement et retrait des clés des fournisseurs. Une clé n'est jamais réaffichée. */
export function registerProviderPages(app: FastifyInstance, ctx: WebContext): void {
  const { deps, render } = ctx;

  const page = (req: AuthedRequest, notice = "") => {
    const csrf = req.session.csrf;
    const admin = req.user.role === "admin";
    const rows = KNOWN_PROVIDERS.map((p) => {
      // Serveur de l'instance (Ollama, API compatible) : son URL est dans .env, réservé aux administrateurs.
      if (!admin && "urlVar" in p) {
        return `<div class="card"><h2>${esc(p.label.replace(/`/g, ""))}</h2><p class="muted">Serveur de l'instance (URL dans <code>.env</code>) : réservé aux administrateurs.</p></div>`;
      }
      const inDb = deps.secrets.get(secretFor(req, p.id)) !== undefined;
      const inEnv = admin && Boolean(deps.env[p.envVar]);
      const status = inDb
        ? `<span class="ok">Enregistrée sur le site</span>${inEnv ? ` <span class="muted">(remplace ${p.envVar})</span>` : ""}`
        : inEnv
          ? `<span class="ok">Lue dans <code>${p.envVar}</code></span>`
          : `<span class="muted">Absente</span>`;
      const env = deps.env as unknown as Record<string, string | undefined>;
      const extra: string[] = [];
      if ("modelVar" in p) {
        const model = env[p.modelVar];
        extra.push(
          model
            ? `Modèle : <code>${esc(model)}</code> <span class="muted">(${p.modelVar})</span>`
            : admin
              ? `Modèle : <span class="error">absent, renseigner <code>${p.modelVar}</code></span>`
              : `Modèle : <span class="error">absent, un administrateur doit renseigner <code>${p.modelVar}</code></span>`,
        );
      }
      if ("urlVar" in p) {
        // L'URL n'est pas réaffichée : elle peut contenir un identifiant.
        extra.push(
          env[p.urlVar]
            ? `URL : <span class="ok">définie</span> <span class="muted">(${p.urlVar})</span>`
            : `URL : <span class="error">absente, renseigner <code>${p.urlVar}</code></span>`,
        );
      }
      if ("keyOptional" in p) extra.push(`<span class="muted">Clé facultative (serveur sans authentification).</span>`);
      return (
        `<div class="card"><h2>${esc(p.label.replace(/`/g, ""))}</h2><p>État de la clé : ${status.replace("Enregistrée sur le site", admin ? "Enregistrée sur le site" : "Enregistrée pour votre compte")}</p>` +
        extra.map((e) => `<p>${e}</p>`).join("") +
        `<form method="post" action="/app/providers/${p.id}">${csrfField(csrf)}` +
        `<label for="k-${p.id}">${inDb ? "Remplacer la clé" : "Enregistrer une clé"}</label>` +
        `<input id="k-${p.id}" name="key" type="password" autocomplete="off" spellcheck="false" required minlength="8" maxlength="1000"> ` +
        `<button type="submit">Enregistrer</button></form>` +
        (inDb
          ? `<form method="post" action="/app/providers/${p.id}/delete">${csrfField(csrf)}<button type="submit" class="secondary">Retirer la clé du site</button></form>`
          : "") +
        `</div>`
      );
    }).join("");
    const order = deps.env.PROVIDER_ORDER.map((id) => `<code>${esc(id)}</code>`).join(" → ");
    return (
      notice +
      (admin
        ? `<p>Identifiants de l'instance, utilisés pour les dépôts des administrateurs et ceux qui ne sont rattachés à aucun compte. ` +
          `Les clés sont chiffrées en base (AES-256-GCM) et ne sont jamais réaffichées. Une clé enregistrée ici remplace celle de l'environnement.</p>`
        : `<p>Vos identifiants, utilisés pour les revues de vos dépôts. Pour l'abonnement Claude, lancez <code>claude setup-token</code> sur votre machine et collez le jeton. ` +
          `Les clés sont chiffrées en base (AES-256-GCM) et ne sont jamais réaffichées.</p>`) +
      `<p>Ordre de repli (<code>PROVIDER_ORDER</code>) : ${order || '<span class="muted">vide</span>'}</p>` +
      rows
    );
  };

  app.get("/app/providers", { preHandler: ctx.requireAuth }, async (req, reply) => render(reply, "Fournisseurs d'IA", page(req as AuthedRequest), req));

  for (const p of KNOWN_PROVIDERS) {
    app.post(`/app/providers/${p.id}`, { preHandler: ctx.requireAuth }, async (req, reply) => {
      const key = String((req.body as { key?: unknown }).key ?? "").trim();
      if (key.length < 8 || key.length > 1000 || /\s/.test(key)) {
        return render(reply, "Fournisseurs d'IA", page(req as AuthedRequest, `<p class="error">Clé invalide.</p>`), req, { status: 400 });
      }
      const r = req as AuthedRequest;
      if (r.user.role !== "admin" && "urlVar" in p) return reply.code(403).type("text/plain").send("Réservé aux administrateurs");
      deps.secrets.set(secretFor(r, p.id), key);
      req.log.info({ provider: p.id, login: r.session.login, scope: r.user.role === "admin" ? "instance" : "compte" }, "clé de fournisseur enregistrée");
      return render(reply, "Fournisseurs d'IA", page(req as AuthedRequest, `<p class="ok">Clé enregistrée.</p>`), req);
    });
    app.post(`/app/providers/${p.id}/delete`, { preHandler: ctx.requireAuth }, async (req, reply) => {
      deps.secrets.delete(secretFor(req as AuthedRequest, p.id));
      req.log.info({ provider: p.id, login: (req as AuthedRequest).session.login }, "clé de fournisseur retirée");
      return reply.redirect("/app/providers");
    });
  }
}
