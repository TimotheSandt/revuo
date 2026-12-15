import { createSign } from "node:crypto";
import { diffFromFiles, type PullFile } from "../review/diff.js";

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** JWT RS256 d'authentification de l'app GitHub (valable 9 minutes). */
export function createAppJwt(appId: string, privateKeyPem: string, nowMs = Date.now()): string {
  const iat = Math.floor(nowMs / 1000) - 60;
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat, exp: iat + 600, iss: appId }));
  const data = `${header}.${payload}`;
  const sig = createSign("RSA-SHA256").update(data).sign(privateKeyPem);
  return `${data}.${b64url(sig)}`;
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    message: string,
  ) {
    super(message);
  }
}

/** Message lisible d'une réponse d'erreur de GitHub (champ `message` du JSON), s'il y en a un. */
export function githubErrorMessage(body: string): string | undefined {
  try {
    const j = JSON.parse(body) as { message?: unknown };
    return typeof j.message === "string" && j.message.trim() ? j.message.trim().slice(0, 300) : undefined;
  } catch {
    return undefined; // page HTML d'une panne, corps vide…
  }
}

/** Erreur d'un appel à l'API : méthode, chemin, code et, quand GitHub en donne un, son message. */
function apiError(status: number, body: string, what: string): GitHubError {
  const m = githubErrorMessage(body);
  return new GitHubError(status, body, `${what} : ${status}${m ? ` (GitHub : ${m})` : ""}`);
}

/** Pages de 100 fichiers d'une PR : l'API n'en rend pas plus de 3 000. */
const MAX_FILE_PAGES = 30;

export interface GitHubClientOptions {
  appId: string;
  privateKey: string;
  fetch?: typeof fetch;
  baseUrl?: string;
  now?: () => number;
  /** Délai maximal d'un appel à l'API (ms). Un appel sans réponse ne bloque pas la file de revue. */
  timeoutMs?: number;
}

export const GITHUB_TIMEOUT_MS = 30_000;

/** Client minimal de l'API GitHub, authentifié en tant qu'app puis en tant qu'installation. */
export class GitHubClient {
  private readonly f: typeof fetch;
  private readonly base: string;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly tokens = new Map<number, { token: string; expiresAt: number }>();

  constructor(private readonly opts: GitHubClientOptions) {
    this.f = opts.fetch ?? fetch;
    this.base = opts.baseUrl ?? "https://api.github.com";
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? GITHUB_TIMEOUT_MS;
  }

  /** Signal d'expiration commun à tous les appels (la lecture du corps comprise). */
  private signal(): AbortSignal {
    return AbortSignal.timeout(this.timeoutMs);
  }

  async installationToken(installationId: number): Promise<string> {
    const cached = this.tokens.get(installationId);
    if (cached && cached.expiresAt - this.now() > 60_000) return cached.token;
    const jwt = createAppJwt(this.opts.appId, this.opts.privateKey, this.now());
    const res = await this.f(`${this.base}/app/installations/${installationId}/access_tokens`, {
      method: "POST",
      headers: this.headers(jwt),
      signal: this.signal(),
    });
    const text = await res.text();
    if (!res.ok) throw apiError(res.status, text, "jeton d'installation refusé");
    const json = JSON.parse(text) as { token: string; expires_at: string };
    this.tokens.set(installationId, { token: json.token, expiresAt: Date.parse(json.expires_at) });
    return json.token;
  }

  private headers(token: string, accept = "application/vnd.github+json"): Record<string, string> {
    return {
      authorization: `Bearer ${token}`,
      accept,
      "x-github-api-version": "2022-11-28",
      "user-agent": "revuo",
    };
  }

  /** Appel REST authentifié en tant qu'installation. Retourne le texte brut. */
  async request(
    installationId: number,
    method: string,
    path: string,
    opts: { body?: unknown; accept?: string } = {},
  ): Promise<string> {
    const token = await this.installationToken(installationId);
    const headers = this.headers(token, opts.accept);
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    const res = await this.f(`${this.base}${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: this.signal(),
    });
    const text = await res.text();
    if (!res.ok) throw apiError(res.status, text, `${method} ${path}`);
    return text;
  }

  /** Interroge l'API en tant qu'app (ex. /app). */
  async appRequest(path: string): Promise<unknown> {
    const jwt = createAppJwt(this.opts.appId, this.opts.privateKey, this.now());
    const res = await this.f(`${this.base}${path}`, { headers: this.headers(jwt), signal: this.signal() });
    const text = await res.text();
    if (!res.ok) throw apiError(res.status, text, `GET ${path}`);
    return JSON.parse(text);
  }

  /** Dépôts accessibles à l'app, toutes installations confondues. */
  async listInstallationRepos(): Promise<{ fullName: string; installationId: number; private: boolean }[]> {
    const installs: { id: number }[] = [];
    for (let page = 1; ; page++) {
      const batch = (await this.appRequest(`/app/installations?per_page=100&page=${page}`)) as { id: number }[];
      installs.push(...batch);
      if (batch.length < 100) break;
    }
    const out: { fullName: string; installationId: number; private: boolean }[] = [];
    for (const inst of installs) {
      // Jusqu'à la dernière page (incomplète ou vide), sans plafond arbitraire.
      // Une installation supprimée (404) ou suspendue (403 dont le corps le dit) est ignorée.
      // Toute autre erreur remonte, dont un 403 de dépassement de quota : la liste serait incomplète.
      const mine: typeof out = [];
      try {
        for (let page = 1; ; page++) {
          const r = JSON.parse(await this.request(inst.id, "GET", `/installation/repositories?per_page=100&page=${page}`)) as {
            repositories: { full_name: string; private: boolean }[];
          };
          mine.push(...r.repositories.map((x) => ({ fullName: x.full_name, installationId: inst.id, private: x.private })));
          if (r.repositories.length < 100) break;
        }
      } catch (e) {
        if (e instanceof GitHubError && (e.status === 404 || (e.status === 403 && /suspend/i.test(e.body)))) continue;
        throw e;
      }
      out.push(...mine);
    }
    return out;
  }

  forInstallation(installationId: number): InstallationApi {
    return new InstallationApi(this, installationId);
  }
}

export interface PullRequestInfo {
  number: number;
  title: string;
  body: string | null;
  draft: boolean;
  state: string;
  user: { login: string; type: string };
  base: { ref: string };
  head: { sha: string; ref: string };
}

export interface ReviewComment {
  path: string;
  line: number;
  side: "RIGHT";
  body: string;
}

/** Opérations GitHub utiles à la revue, pour une installation donnée. */
export class InstallationApi {
  constructor(
    private readonly client: GitHubClient,
    readonly installationId: number,
  ) {}

  private json<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.client.request(this.installationId, method, path, { body }).then((t) => JSON.parse(t) as T);
  }

  getPull(repo: string, number: number): Promise<PullRequestInfo> {
    return this.json("GET", `/repos/${repo}/pulls/${number}`);
  }

  /**
   * Diff unifié de la PR. GitHub refuse le format diff (406) au-delà de 300 fichiers ou 20 000 lignes :
   * le diff est alors reconstruit à partir de la liste des fichiers et de leurs extraits (`patch`).
   */
  async getDiff(repo: string, number: number): Promise<string> {
    try {
      return await this.client.request(this.installationId, "GET", `/repos/${repo}/pulls/${number}`, {
        accept: "application/vnd.github.diff",
      });
    } catch (e) {
      if (!(e instanceof GitHubError && e.status === 406)) throw e;
      return diffFromFiles(await this.listPullFiles(repo, number));
    }
  }

  /** Fichiers modifiés par la PR, avec leur extrait de diff (absent pour un binaire ou un fichier trop gros). */
  async listPullFiles(repo: string, number: number): Promise<PullFile[]> {
    const out: PullFile[] = [];
    for (let page = 1; page <= MAX_FILE_PAGES; page++) {
      const batch = await this.json<PullFile[]>("GET", `/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`);
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  compareDiff(repo: string, base: string, head: string): Promise<string> {
    return this.client.request(this.installationId, "GET", `/repos/${repo}/compare/${base}...${head}`, {
      accept: "application/vnd.github.diff",
    });
  }

  /** Contenu texte d'un fichier à une révision ; undefined s'il n'existe pas. */
  async getFile(repo: string, path: string, ref: string): Promise<string | undefined> {
    try {
      return await this.client.request(
        this.installationId,
        "GET",
        `/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`,
        { accept: "application/vnd.github.raw+json" },
      );
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return undefined;
      throw e;
    }
  }

  async listTree(repo: string, ref: string): Promise<string[]> {
    const t = await this.json<{ tree: { path: string; type: string }[] }>(
      "GET",
      `/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
    );
    return t.tree.filter((n) => n.type === "blob").map((n) => n.path);
  }

  createReview(
    repo: string,
    number: number,
    review: { commitId: string; body: string; event: "COMMENT" | "REQUEST_CHANGES"; comments: ReviewComment[] },
  ): Promise<{ id: number }> {
    return this.json("POST", `/repos/${repo}/pulls/${number}/reviews`, {
      commit_id: review.commitId,
      body: review.body,
      event: review.event,
      comments: review.comments,
    });
  }

  createIssueComment(repo: string, number: number, body: string): Promise<{ id: number }> {
    return this.json("POST", `/repos/${repo}/issues/${number}/comments`, { body });
  }

  async reactToComment(repo: string, commentId: number, content: "eyes" | "+1"): Promise<void> {
    await this.json("POST", `/repos/${repo}/issues/comments/${commentId}/reactions`, { content });
  }
}
