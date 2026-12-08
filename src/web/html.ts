/** Échappement HTML : toute donnée insérée dans une page passe par ici. */
export const esc = (s: string | number | null | undefined): string =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export interface LayoutUser {
  login: string;
  csrf: string;
  admin?: boolean;
}

/** Champ caché portant le jeton CSRF de la session. */
export const csrfField = (csrf: string) => `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;

const NAV: [string, string][] = [
  ["/app", "Tableau de bord"],
  ["/app/repos", "Dépôts"],
  ["/app/reviews", "Historique"],
  ["/app/usage", "Coûts"],
  ["/app/providers", "Fournisseurs"],
  ["/app/sharing", "Partages"],
  ["/app/security", "Sécurité"],
];

const ADMIN_NAV: [string, string][] = [["/app/admin/users", "Comptes"]];

/** Gabarit commun des pages du site. Aucun script ni style en ligne (CSP stricte). */
export function layout(title: string, body: string, user?: LayoutUser, opts: { scripts?: string[] } = {}): string {
  const nav = user
    ? `<nav><strong>Revuo</strong>${[...NAV, ...(user.admin ? ADMIN_NAV : [])].map(([href, label]) => `<a href="${href}">${label}</a>`).join("")}` +
      `<form method="post" action="/logout" class="inline">${csrfField(user.csrf)}` +
      `<button type="submit" class="link">Déconnexion (${esc(user.login)})</button></form></nav>`
    : `<nav><strong>Revuo</strong></nav>`;
  const scripts = (opts.scripts ?? []).map((s) => `<script src="${esc(s)}" defer></script>`).join("");
  return (
    `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>${esc(title)} · Revuo</title>` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/static/app.css">${scripts}</head>` +
    `<body>${nav}<main><h1>${esc(title)}</h1>${body}</main></body></html>`
  );
}

export const CSS = `
:root{color-scheme:light dark;--fg:#1d1d1f;--bg:#fafafa;--muted:#666;--line:#ddd;--accent:#2563eb;--on-accent:#fff;--bad:#b91c1c;--ok:#15803d}
@media (prefers-color-scheme:dark){:root{--fg:#eee;--bg:#161618;--muted:#aaa;--line:#333;--accent:#60a5fa;--on-accent:#0b1220;--bad:#f87171;--ok:#4ade80}}
*{box-sizing:border-box}body{margin:0;font-family:system-ui,sans-serif;color:var(--fg);background:var(--bg);line-height:1.5}
nav{display:flex;flex-wrap:wrap;gap:1rem;align-items:center;padding:.75rem 1rem;border-bottom:1px solid var(--line)}
nav a{color:var(--fg);text-decoration:none}nav a:hover{color:var(--accent)}nav form{margin-left:auto}
main{max-width:60rem;margin:0 auto;padding:1rem}
table{border-collapse:collapse;width:100%;margin:1rem 0}th,td{border-bottom:1px solid var(--line);padding:.4rem .5rem;text-align:left;vertical-align:top}
input,select,textarea{font:inherit;padding:.35rem .5rem;border:1px solid var(--line);border-radius:4px;background:transparent;color:inherit;max-width:100%}
textarea{width:100%;min-height:6rem}label{display:block;margin:.6rem 0 .2rem;font-weight:600}
button{font:inherit;padding:.4rem .9rem;border-radius:4px;border:1px solid var(--accent);background:var(--accent);color:var(--on-accent);cursor:pointer}
button.link{background:none;border:none;color:var(--muted);padding:0}button.secondary{background:transparent;color:var(--accent)}
form.inline{display:inline}.muted{color:var(--muted)}.error{color:var(--bad)}.ok{color:var(--ok)}
.card{border:1px solid var(--line);border-radius:6px;padding:1rem;margin:1rem 0}code{font-size:.95em}
pre{white-space:pre-wrap;word-break:break-word}.num{text-align:right;font-variant-numeric:tabular-nums}
`;
