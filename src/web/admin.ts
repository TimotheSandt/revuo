import type { FastifyInstance } from "fastify";
import { AccountError, type Role, type User, type UserStatus } from "../accounts/users.js";
import { csrfField, esc } from "./html.js";
import type { AuthedRequest, WebContext } from "./index.js";

const STATUS_LABELS: Record<UserStatus, string> = {
  pending: '<span class="error">En attente</span>',
  active: '<span class="ok">Actif</span>',
  suspended: '<span class="muted">Suspendu</span>',
  rejected: '<span class="muted">Refusé</span>',
};

/** Actions possibles depuis la page Comptes, et leur effet. */
const ACTIONS: Record<string, { label: string; change: { status?: UserStatus; role?: Role }; when: (u: User) => boolean; secondary?: boolean }> = {
  approve: { label: "Valider", change: { status: "active" }, when: (u) => u.status === "pending" },
  reject: { label: "Refuser", change: { status: "rejected" }, when: (u) => u.status === "pending", secondary: true },
  suspend: { label: "Suspendre", change: { status: "suspended" }, when: (u) => u.status === "active", secondary: true },
  reactivate: { label: "Réactiver", change: { status: "active" }, when: (u) => u.status === "suspended" || u.status === "rejected" },
  "make-admin": { label: "Rendre administrateur", change: { role: "admin" }, when: (u) => u.status === "active" && u.role === "member", secondary: true },
  "make-member": { label: "Retirer l'administration", change: { role: "member" }, when: (u) => u.role === "admin", secondary: true },
};

/** USR-01 : validation des inscriptions et gestion des comptes (administrateurs). */
export function registerAdminPages(app: FastifyInstance, ctx: WebContext): void {
  const { users, render, deps } = ctx;

  const page = (req: AuthedRequest, notice = "") => {
    const csrf = req.session.csrf;
    const mode = deps.env.SIGNUP_MODE;
    const modeText =
      mode === "approval"
        ? "les nouveaux comptes attendent votre validation"
        : mode === "open"
          ? "tout compte GitHub peut s'inscrire sans validation"
          : "seuls les comptes de <code>.env</code> peuvent se connecter";
    const rows = users
      .list()
      .map((stored) => {
        // Retiré de .env : affiché comme suspendu, réactivable depuis le site.
        const u: User = users.envOrphan(stored) ? { ...stored, status: "suspended" } : stored;
        const envRole = users.fromEnv(u.login);
        const self = u.login === req.user.login;
        const role = envRole ?? u.role;
        const status = envRole ? "active" : u.status;
        const actions = envRole
          ? '<span class="muted">Défini dans <code>.env</code></span>'
          : self
            ? '<span class="muted">Votre compte</span>'
            : Object.entries(ACTIONS)
                .filter(([, a]) => a.when(u))
                .map(
                  ([key, a]) =>
                    `<form method="post" action="/app/admin/users/${u.id}" class="inline">${csrfField(csrf)}` +
                    `<input type="hidden" name="action" value="${key}"><button type="submit"${a.secondary ? ' class="secondary"' : ""}>${esc(a.label)}</button></form>`,
                )
                .join(" ");
        return (
          `<tr><td><a href="https://github.com/${esc(u.login)}">${esc(u.login)}</a></td>` +
          `<td>${role === "admin" ? "Administrateur" : "Membre"}</td><td>${STATUS_LABELS[status]}</td>` +
          `<td>${esc(u.createdAt)}</td><td>${actions}</td></tr>`
        );
      })
      .join("");
    return (
      notice +
      `<p>Inscription (<code>SIGNUP_MODE=${esc(mode)}</code>) : ${modeText}.</p>` +
      (rows
        ? `<table><thead><tr><th>Compte</th><th>Rôle</th><th>État</th><th>Créé le (UTC)</th><th>Actions</th></tr></thead><tbody>${rows}</tbody></table>`
        : `<p class="muted">Aucun compte.</p>`) +
      installations(csrf)
    );
  };

  /** USR-02 : propriétaire de chaque installation de l'app. */
  const installations = (csrf: string) => {
    const all = ctx.ownership.list();
    if (!all.length) return "";
    const active = users.list().filter((u) => u.status === "active" && !users.envOrphan(u));
    const rows = all
      .map((i) => {
        // Propriétaire devenu inactif : il reste affiché et sélectionné, sinon le formulaire enverrait « Instance » sans qu'on le choisisse.
        const current = i.ownerId !== null && !active.some((u) => u.id === i.ownerId) ? users.byId(i.ownerId) : undefined;
        const opts =
          `<option value="instance"${i.ownerId === null ? " selected" : ""}>Instance (administrateurs)</option>` +
          (current ? `<option value="${current.id}" selected>${esc(current.login)} (inactif)</option>` : "") +
          active.map((u) => `<option value="${u.id}"${u.id === i.ownerId ? " selected" : ""}>${esc(u.login)}</option>`).join("");
        return (
          `<tr><td><a href="https://github.com/${esc(i.accountLogin)}">${esc(i.accountLogin)}</a></td><td>` +
          `<form method="post" action="/app/admin/installations/${i.id}" class="inline">${csrfField(csrf)}` +
          `<select name="owner" aria-label="Propriétaire de ${esc(i.accountLogin)}">${opts}</select> <button type="submit" class="secondary">Rattacher</button></form></td></tr>`
        );
      })
      .join("");
    return (
      `<h2>Installations de l'app</h2><p class="muted">Les dépôts d'une installation appartiennent à son propriétaire : lui seul (et les administrateurs) les voit, ` +
      `et ses identifiants d'IA servent à leurs revues. Sans propriétaire, l'installation relève de l'instance.</p>` +
      `<table><thead><tr><th>Compte GitHub</th><th>Propriétaire</th></tr></thead><tbody>${rows}</tbody></table>`
    );
  };

  app.post("/app/admin/installations/:id", { preHandler: ctx.requireAdmin }, async (req, reply) => {
    const r = req as AuthedRequest;
    const inst = ctx.ownership.get(Number((req.params as { id: string }).id));
    const raw = String((req.body as { owner?: unknown }).owner ?? "");
    const owner = raw === "instance" ? null : /^\d+$/.test(raw) ? users.byId(Number(raw)) : undefined;
    // Le propriétaire actuel peut être renvoyé tel quel même s'il est devenu inactif ; un nouveau propriétaire doit être actif.
    const valid = owner === null || (owner !== undefined && (owner.id === inst?.ownerId || (owner.status === "active" && !users.envOrphan(owner))));
    if (!inst || !valid) {
      return render(reply, "Comptes", page(r, `<p class="error">Installation ou compte invalide.</p>`), req, { status: 400 });
    }
    ctx.ownership.assign(inst.id, owner?.id ?? null);
    req.log.info({ admin: r.user.login, installation: inst.id, owner: owner?.login ?? null }, "propriétaire d'installation modifié");
    return render(reply, "Comptes", page(r, `<p class="ok">${esc(inst.accountLogin)} rattachée à ${esc(owner?.login ?? "l'instance")}.</p>`), req);
  });

  app.get("/app/admin/users", { preHandler: ctx.requireAdmin }, async (req, reply) => render(reply, "Comptes", page(req as AuthedRequest), req));

  app.post("/app/admin/users/:id", { preHandler: ctx.requireAdmin }, async (req, reply) => {
    const r = req as AuthedRequest;
    const id = Number((req.params as { id: string }).id);
    const action = ACTIONS[String((req.body as { action?: unknown }).action ?? "")];
    const stored = Number.isInteger(id) ? users.byId(id) : undefined;
    const target: User | undefined = stored && users.envOrphan(stored) ? { ...stored, status: "suspended" } : stored;
    const fail = (msg: string, status = 400) => render(reply, "Comptes", page(r, `<p class="error">${esc(msg)}</p>`), req, { status });
    if (!target) return fail("Compte introuvable.", 404);
    if (!action || !action.when(target)) return fail("Action impossible pour ce compte.");
    // Un administrateur ne peut ni se suspendre ni se retirer l'administration : le site resterait sans administrateur.
    if (target.login === r.user.login) return fail("Impossible de modifier votre propre compte.");
    try {
      users.decide(target.id, action.change, r.user.login);
    } catch (e) {
      if (e instanceof AccountError) return fail(e.message);
      throw e;
    }
    // Un compte suspendu ou refusé perd ses sessions immédiatement.
    if (action.change.status && action.change.status !== "active") ctx.sessions.destroyAllFor(target.login);
    req.log.info({ admin: r.user.login, target: target.login, action: (req.body as { action: string }).action }, "décision sur un compte");
    return render(reply, "Comptes", page(r, `<p class="ok">${esc(target.login)} : ${esc(action.label.toLowerCase())}, c'est fait.</p>`), req);
  });
}
