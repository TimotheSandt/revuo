import type { Env } from "../config/env.js";
import { GitHubError, type InstallationApi } from "../github/app.js";
import { completeWithFallback, type Billing, type Provider } from "../providers/index.js";
import type { AgentReviewer } from "./agent.js";
import { gatherContext } from "./context.js";
import { questionPrompt, questionSystemPrompt, systemPrompt, userPrompt } from "./prompt.js";
import { planPublication } from "./publish.js";
import { KeyedQueue } from "./queue.js";
import { RepoReader } from "./repo-reader.js";
import { parseReviewOutput } from "./schema.js";
import { globalSettings, type RepoSettings } from "./settings.js";
import type { ReviewStore } from "./store.js";
import type { OwnershipStore } from "../accounts/ownership.js";

export interface Logger {
  info(o: object, msg?: string): void;
  warn(o: object, msg?: string): void;
  error(o: object, msg?: string): void;
}

export interface ServiceDeps {
  env: Env;
  store: ReviewStore;
  /**
   * Fournisseurs configurés, dans l'ordre donné (ordre du dépôt, PRV-08), avec les identifiants
   * du compte propriétaire du dépôt (USR-03 ; null = instance).
   */
  providers: (order: readonly string[], ownerId: number | null) => Provider[];
  getApi: (installationId: number) => Promise<InstallationApi>;
  /** Identifiant de l'app (slug), connu une fois l'app créée. */
  botSlug: () => string | undefined;
  log: Logger;
  queue?: KeyedQueue;
  /** Réglages effectifs d'un dépôt (site) ; par défaut, les valeurs de l'environnement. */
  settings?: (repo: string) => RepoSettings;
  /** Relecteur du mode agent ; undefined si aucun identifiant Claude n'est disponible. */
  agent?: (order: readonly string[], ownerId: number | null) => (Pick<AgentReviewer, "review"> & { billing?: Billing }) | undefined;
  /** Rattachement des installations aux comptes du site (USR-02) ; absent = tout appartient à l'instance. */
  ownership?: Pick<OwnershipStore, "record" | "remove" | "ownerOf" | "byAccount">;
}

interface InstallationPayload {
  action: string;
  installation: { id: number; account: { login: string } };
  sender?: { login: string };
}

interface PullRequestPayload {
  action: string;
  installation?: { id: number };
  repository: { full_name: string };
  pull_request: { number: number; draft?: boolean; user: { login: string; type: string }; base: { ref: string }; head: { sha: string } };
}

interface CommentPayload {
  action: string;
  installation?: { id: number };
  repository: { full_name: string };
  issue?: { number: number; pull_request?: object };
  pull_request?: { number: number };
  comment: { id: number; body: string; user: { login: string; type: string } };
}

const REVIEW_ACTIONS = new Set(["opened", "synchronize", "reopened", "ready_for_review"]);
const REVIEW_WORDS = /^(full\s+review|review|relis|relire|relecture|revue|re-?review|relance)\b/i;

/** Part du délai de revue accordée au mode agent avant le repli sur le mode simple. */
export const AGENT_TIME_SHARE = 0.6;

export class ReviewService {
  private readonly queue: KeyedQueue;

  constructor(private readonly d: ServiceDeps) {
    this.queue = d.queue ?? new KeyedQueue(2);
  }

  private get botName(): string {
    return this.d.env.APP_NAME;
  }

  private settings(repo: string): RepoSettings {
    return this.d.settings ? this.d.settings(repo) : globalSettings(this.d.env);
  }

  private isAllowed(login: string, s: RepoSettings): boolean {
    return s.allowedAuthors.includes(login.toLowerCase());
  }

  private branchAllowed(branch: string, s: RepoSettings): boolean {
    return s.targetBranches.includes("*") || s.targetBranches.includes(branch);
  }

  /** Point d'entrée des webhooks. Retourne quand le traitement est terminé. */
  async handle(event: string, deliveryId: string, payload: unknown): Promise<void> {
    if (!this.d.store.claimDelivery(deliveryId)) {
      this.d.log.info({ deliveryId }, "livraison déjà traitée");
      return;
    }
    try {
      if (event === "installation") this.onInstallation(payload as InstallationPayload);
      else if (event === "pull_request") await this.onPullRequest(payload as PullRequestPayload);
      else if (event === "issue_comment" || event === "pull_request_review_comment") {
        await this.onComment(payload as CommentPayload);
      }
      this.d.store.completeDelivery(deliveryId);
    } catch (e) {
      // Échec : la livraison n'est pas marquée traitée, une redistribution depuis GitHub la relance.
      this.d.store.releaseDelivery(deliveryId);
      throw e;
    }
  }

  /** USR-02 : la personne qui installe l'app devient propriétaire de l'installation (si elle a un compte). */
  private onInstallation(p: InstallationPayload): void {
    const o = this.d.ownership;
    if (!o || !p.installation?.account?.login) return;
    if (p.action === "deleted") o.remove(p.installation.id);
    else o.record(p.installation.id, p.installation.account.login, p.sender?.login);
    this.d.log.info({ installation: p.installation.id, action: p.action }, "installation de l'app");
  }

  /** Fournisseurs du compte ; erreur explicite s'il n'en a aucun (visible dans l'historique et sur la PR pour une mention). */
  private usable(order: readonly string[], ownerId: number | null): Provider[] {
    const list = this.d.providers(order, ownerId);
    if (list.length === 0) {
      throw new Error(
        ownerId === null
          ? "aucun fournisseur d'IA configuré pour l'instance (clé dans .env ou page Fournisseurs)"
          : "aucun identifiant d'IA utilisable pour ce compte (aucun enregistré, ou limites du mois atteintes) : voir les pages Fournisseurs et Partages du site",
      );
    }
    return list;
  }

  /** Compte propriétaire du dépôt (USR-02) ; null = instance. */
  private ownerOf(installationId: number, repo: string): number | null {
    return this.d.ownership?.ownerOf(installationId, repo.split("/")[0] ?? "") ?? null;
  }

  private async onPullRequest(p: PullRequestPayload): Promise<void> {
    if (!REVIEW_ACTIONS.has(p.action) || !p.installation) return;
    const pr = p.pull_request;
    const repo = p.repository.full_name;
    const skip = (reason: string) => this.d.log.info({ repo, pr: pr.number, reason }, "PR ignorée");
    this.ownerOf(p.installation.id, repo); // installation inconnue : enregistrée avant de lire les réglages du propriétaire
    const s = this.settings(repo);
    if (!s.enabled) return skip("dépôt désactivé");
    if (pr.draft) return skip("brouillon");
    if (pr.user.type === "Bot") return skip("auteur bot");
    if (!this.isAllowed(pr.user.login, s)) return skip(`auteur non autorisé (${pr.user.login})`);
    if (!this.branchAllowed(pr.base.ref, s)) return skip(`branche cible ${pr.base.ref}`);
    await this.queue.enqueue(`${repo}#${pr.number}`, () =>
      this.reviewPull(p.installation!.id, repo, pr.number, "pull_request:" + p.action, false),
    );
  }

  private async onComment(p: CommentPayload): Promise<void> {
    if (p.action !== "created" || !p.installation) return;
    const number = p.issue ? (p.issue.pull_request ? p.issue.number : undefined) : p.pull_request?.number;
    const slug = this.d.botSlug();
    if (number === undefined || !slug) return;
    if (p.comment.user.type === "Bot" || p.comment.user.login.toLowerCase() === `${slug}[bot]`) return;
    const mention = new RegExp(`(^|[^\\w@])@${slug.replace(/[^\w-]/g, "")}(?:\\[bot\\])?(?![\\w-])`, "i");
    if (!mention.test(p.comment.body)) return;
    const repo = p.repository.full_name;
    this.ownerOf(p.installation.id, repo);
    const s = this.settings(repo);
    if (!s.enabled) return;
    if (!this.isAllowed(p.comment.user.login, s)) {
      this.d.log.info({ repo, user: p.comment.user.login }, "mention d'un utilisateur non autorisé ignorée");
      return;
    }
    const text = p.comment.body.replace(mention, " ").trim();
    const installationId = p.installation.id;
    await this.queue.enqueue(`${repo}#${number}`, async () => {
      const now = this.settings(repo);
      if (!now.enabled) return; // désactivé pendant l'attente
      // Auteurs autorisés modifiés (ou propriétaire changé) pendant l'attente : la mention n'est plus servie.
      if (!this.isAllowed(p.comment.user.login, now)) {
        this.d.log.info({ repo, user: p.comment.user.login }, "auteur retiré pendant l'attente, mention ignorée");
        return;
      }
      const api = await this.d.getApi(installationId);
      await api.reactToComment(repo, p.comment.id, "eyes").catch(() => undefined);
      try {
        if (text === "" || REVIEW_WORDS.test(text)) {
          await this.reviewPull(installationId, repo, number, "mention", true);
        } else {
          await this.answer(api, repo, number, text, this.ownerOf(installationId, repo));
        }
      } catch (e) {
        this.d.log.error({ err: e, repo, number }, "échec de la réponse à la mention");
        await api
          // Le détail (quota, authentification…) reste dans les journaux : le dépôt peut être public.
          .createIssueComment(repo, number, `⚠️ ${this.botName} n'a pas pu répondre. Le détail de l'erreur est dans les journaux du serveur.`)
          .catch(() => undefined);
        // Propagée : la livraison n'est pas marquée traitée, une redistribution depuis GitHub relancera la mention.
        throw e;
      }
    });
  }

  /**
   * Relance demandée depuis le site : revue forcée de l'état actuel de la PR, même commit déjà relu compris.
   * La revue part en file (même file que les webhooks) ; seul le résultat de la mise en file est renvoyé.
   */
  rerun(repo: string, number: number, by: string): "queued" | "disabled" | "no-installation" {
    const installation = this.d.ownership?.byAccount(repo.split("/")[0] ?? "");
    if (!installation) return "no-installation";
    if (!this.settings(repo).enabled) return "disabled";
    this.d.log.info({ repo, number, by }, "revue relancée depuis le site");
    this.queue
      .enqueue(`${repo}#${number}`, () => this.reviewPull(installation.id, repo, number, "site", true))
      .catch((e) => this.d.log.error({ err: e, repo, number }, "échec de la revue relancée depuis le site"));
    return "queued";
  }

  /** Revue complète ou incrémentale d'une PR, puis publication. */
  async reviewPull(installationId: number, repo: string, number: number, trigger: string, force: boolean): Promise<void> {
    // Le dépôt a pu être désactivé pendant l'attente dans la file : rien n'est appelé ni publié.
    if (!this.settings(repo).enabled) {
      this.d.log.info({ repo, number }, "dépôt désactivé depuis la mise en file, revue abandonnée");
      return;
    }
    const api = await this.d.getApi(installationId);
    const pr = await api.getPull(repo, number);
    const sha = pr.head.sha;
    const ownerId = this.ownerOf(installationId, repo);
    // Événement de PR resté en file : l'auteur est revérifié avec les réglages du moment (liste ou propriétaire changés).
    if (trigger.startsWith("pull_request:") && !this.isAllowed(pr.user.login, this.settings(repo))) {
      this.d.log.info({ repo, number, author: pr.user.login }, "auteur retiré pendant l'attente, revue abandonnée");
      return;
    }
    const reviewId = this.d.store.begin(repo, number, sha, trigger, force, "review", ownerId);
    if (reviewId === undefined) {
      this.d.log.info({ repo, number, sha }, "commit déjà relu");
      return;
    }
    try {
      const since = this.d.store.lastReviewedSha(repo, number);
      const ctx = await gatherContext(api, repo, number, { since, pr });
      const s = this.settings(repo);
      const opts = { language: s.language, instructions: s.instructions, botName: this.botName };
      const request = {
        system: systemPrompt(opts),
        user: userPrompt(ctx, this.d.store.previousFindings(repo, number)),
        maxTokens: 8000,
        signal: AbortSignal.timeout(this.d.env.REVIEW_TIMEOUT_MS),
      };
      // L'agent n'a que 60 % du délai : un agent trop lent laisse le temps au mode simple.
      const agentSignal = AbortSignal.any([request.signal, AbortSignal.timeout(Math.floor(this.d.env.REVIEW_TIMEOUT_MS * AGENT_TIME_SHARE))]);
      const viaAgent =
        s.reviewStrategy === "agent"
          ? await this.agentReview(api, repo, number, sha, s.providerOrder, ownerId, { ...request, signal: agentSignal }, request.signal)
          : undefined;
      const res = viaAgent ?? (await completeWithFallback(this.usable(s.providerOrder, ownerId), request));
      if (!viaAgent) {
        for (const f of (res as Awaited<ReturnType<typeof completeWithFallback>>).failures) {
          this.d.log.warn({ provider: f.providerId, message: f.message }, "fournisseur en échec, repli");
        }
      }
      this.d.store.recordUsage(reviewId, { provider: res.providerId, model: res.model, usage: res.usage, billing: res.billing });
      const out = parseReviewOutput(res.text);
      if (out.dropped) {
        this.d.log.warn({ repo, number, dropped: out.dropped }, "remarques du modèle inexploitables, écartées");
        // Signalé dans la revue publiée : un défaut mal localisé ne disparaît pas sans trace.
        out.summary += `\n\n_${out.dropped.length} remarque(s) du modèle écartée(s) : fichier ou ligne manquant ou invalide. Relancez la revue (\`@${this.d.botSlug() ?? "app"} review\`) si besoin._`;
      }
      const plan = planPublication(out, ctx.diff, {
        mode: s.publishMode,
        sha,
        model: res.model,
        provider: res.providerId,
        botName: this.botName,
      });
      await this.publish(api, repo, number, sha, plan);
      this.d.store.addFindings(reviewId, [
        ...plan.placed.map((f) => ({ path: f.path, line: f.line, severity: f.severity, title: f.title, placed: true, body: f.body, suggestion: f.suggestion })),
        ...plan.unplaced.map((f) => ({ path: f.path, line: f.line, severity: f.severity, title: f.title, placed: false, body: f.body, suggestion: f.suggestion })),
      ]);
      this.d.store.finish(reviewId, { provider: res.providerId, model: res.model, usage: res.usage, summary: out.summary });
      this.d.log.info({ repo, number, sha, provider: res.providerId, findings: out.findings.length }, "revue publiée");
    } catch (e) {
      this.d.store.fail(reviewId, e instanceof Error ? e.message : String(e));
      throw e;
    }
  }

  /** Mode agent ; undefined (repli sur le mode simple) si indisponible ou en échec. */
  private async agentReview(
    api: InstallationApi,
    repo: string,
    number: number,
    sha: string,
    order: readonly string[],
    ownerId: number | null,
    req: { system: string; user: string; signal: AbortSignal },
    overall: AbortSignal,
  ) {
    const agent = this.d.agent?.(order, ownerId);
    if (!agent) {
      this.d.log.warn({ repo, number }, "mode agent demandé sans identifiant Claude : mode simple");
      return undefined;
    }
    try {
      const res = await agent.review({ system: req.system, user: req.user, reader: new RepoReader(api, repo, sha), signal: req.signal });
      try {
        parseReviewOutput(res.text); // une réponse non conforme passe aussi au mode simple
      } catch (e) {
        // L'appel a été payé : il est tracé à part (revue en échec) pour compter dans les coûts et les limites du mois.
        const id = this.d.store.begin(repo, number, sha, "agent:rejected", true, "review", ownerId)!;
        this.d.store.recordUsage(id, { provider: res.providerId, model: res.model, usage: res.usage, billing: agent.billing });
        this.d.store.fail(id, `réponse de l'agent non conforme, repli sur le mode simple : ${e instanceof Error ? e.message : String(e)}`);
        throw e;
      }
      return { ...res, billing: agent.billing };
    } catch (e) {
      if (overall.aborted) throw e; // délai global écoulé : plus de temps pour le mode simple
      this.d.log.warn({ repo, number, err: e instanceof Error ? e.message : e }, "mode agent en échec : repli sur le mode simple");
      return undefined;
    }
  }

  private async publish(
    api: InstallationApi,
    repo: string,
    number: number,
    sha: string,
    plan: ReturnType<typeof planPublication>,
  ): Promise<void> {
    try {
      await api.createReview(repo, number, { commitId: sha, body: plan.body, event: plan.event, comments: plan.comments });
    } catch (e) {
      // Une ligne refusée (422) ne doit pas perdre la revue : tout passe dans un commentaire.
      if (!(e instanceof GitHubError) || e.status !== 422) throw e;
      this.d.log.warn({ repo, number }, "commentaires de ligne refusés, publication en commentaire unique");
      const inline = plan.placed.map((f) => `- \`${f.path}:${f.line}\` **${f.title}** : ${f.body}`).join("\n");
      await api.createIssueComment(repo, number, `${plan.body}${inline ? `\n\n### Remarques sur le code\n${inline}` : ""}`);
    }
  }

  private async answer(api: InstallationApi, repo: string, number: number, question: string, ownerId: number | null): Promise<void> {
    const ctx = await gatherContext(api, repo, number);
    const s = this.settings(repo);
    const opts = { language: s.language, instructions: s.instructions, botName: this.botName };
    // Les réponses aux mentions sont tracées aussi : elles consomment le fournisseur (coûts, WEB-08).
    const id = this.d.store.begin(repo, number, ctx.pr.head.sha, "mention:question", true, "question", ownerId)!;
    try {
      const res = await completeWithFallback(this.usable(s.providerOrder, ownerId), {
        system: questionSystemPrompt(opts),
        user: questionPrompt(ctx, question),
        maxTokens: 4000,
        signal: AbortSignal.timeout(this.d.env.REVIEW_TIMEOUT_MS),
      });
      this.d.store.recordUsage(id, { provider: res.providerId, model: res.model, usage: res.usage, billing: res.billing });
      await api.createIssueComment(repo, number, `${res.text.trim()}\n\n<sub>${res.providerId} · ${res.model}</sub>`);
      this.d.store.finish(id, { provider: res.providerId, model: res.model, usage: res.usage, summary: `Question : ${question.slice(0, 300)}` });
    } catch (e) {
      this.d.store.fail(id, e instanceof Error ? e.message : String(e));
      throw e;
    }
  }
}
