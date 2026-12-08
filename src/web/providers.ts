import type { FastifyInstance } from "fastify";
import type { SecretStore } from "../db/index.js";
import { KNOWN_PROVIDERS, type ProviderKeys } from "../providers/index.js";
import { csrfField, esc } from "./html.js";
import type { AuthedRequest, WebContext } from "./index.js";

const secretName = (id: string) => `provider_key:${id}`;

/** Identifiants saisis sur le site ; ils priment sur l'environnement. */
export function providerKeysFrom(secrets: SecretStore): ProviderKeys {
  const keys: ProviderKeys = {};
  for (const p of KNOWN_PROVIDERS) {
    const v = secrets.get(secretName(p.id));
    if (v) keys[p.key] = v;
  }
  return keys;
}

/** WEB-09 : saisie, remplacement et retrait des clés des fournisseurs. Une clé n'est jamais réaffichée. */
export function registerProviderPages(app: FastifyInstance, ctx: WebContext): void {
  const { deps, render } = ctx;

  const page = (req: AuthedRequest, notice = "") => {
    const csrf = req.session.csrf;
    const rows = KNOWN_PROVIDERS.map((p) => {
      const inDb = deps.secrets.get(secretName(p.id)) !== undefined;
      const inEnv = Boolean(deps.env[p.envVar]);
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
            : `Modèle : <span class="error">absent, renseigner <code>${p.modelVar}</code></span>`,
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
        `<div class="card"><h2>${esc(p.label.replace(/`/g, ""))}</h2><p>État de la clé : ${status}</p>` +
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
      `<p>Les clés sont chiffrées en base (AES-256-GCM) et ne sont jamais réaffichées. Une clé enregistrée ici remplace celle de l'environnement.</p>` +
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
      deps.secrets.set(secretName(p.id), key);
      req.log.info({ provider: p.id, login: (req as AuthedRequest).session.login }, "clé de fournisseur enregistrée");
      return render(reply, "Fournisseurs d'IA", page(req as AuthedRequest, `<p class="ok">Clé enregistrée.</p>`), req);
    });
    app.post(`/app/providers/${p.id}/delete`, { preHandler: ctx.requireAuth }, async (req, reply) => {
      deps.secrets.delete(secretName(p.id));
      req.log.info({ provider: p.id, login: (req as AuthedRequest).session.login }, "clé de fournisseur retirée");
      return reply.redirect("/app/providers");
    });
  }
}
