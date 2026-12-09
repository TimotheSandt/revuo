import { join } from "node:path";
import { loadEnv } from "./config/env.js";
import { importLegacyEnv } from "./config/legacy.js";
import { openDb, SecretStore } from "./db/index.js";
import { GitHubClient } from "./github/app.js";
import { buildProviders } from "./providers/index.js";
import { Credentials } from "./accounts/credentials.js";
import { ReviewService } from "./review/service.js";
import { AgentReviewer } from "./review/agent.js";
import { RepoSettingsStore } from "./review/settings.js";
import { OwnershipStore } from "./accounts/ownership.js";
import { AuthorStore } from "./accounts/authors.js";
import { ProviderOrderStore } from "./accounts/orders.js";
import { RepoModeStore } from "./accounts/repo-mode.js";
import { ReviewStore } from "./review/store.js";
import { buildServer } from "./server.js";

const env = loadEnv();
const db = openDb(join(env.DATA_DIR, "revuo.sqlite"));
const secrets = new SecretStore(db, env.MASTER_KEY);
// Installations antérieures : clés d'IA, PROVIDER_ORDER et ALLOWED_AUTHORS de .env copiés une fois en base.
const legacy = importLegacyEnv(process.env, db, secrets);

// Le client GitHub est créé à la demande : l'app peut être créée après le démarrage (/setup).
let client: GitHubClient | undefined;
const getClient = (): GitHubClient => {
  const appId = secrets.get("github_app_id");
  const privateKey = secrets.get("github_app_pem");
  if (!appId || !privateKey) throw new Error("App GitHub non configurée : ouvrez /setup");
  client ??= new GitHubClient({ appId, privateKey });
  return client;
};

const repoSettings = new RepoSettingsStore(db, env);
const credentials = new Credentials(db, env, secrets);
const ownership = new OwnershipStore(db);
const authors = new AuthorStore(db, env);
const orders = new ProviderOrderStore(db, env);
const repoModes = new RepoModeStore(db, env);
const holder: { service?: ReviewService } = {};
const app = buildServer({
  env,
  secrets,
  db,
  listRepos: () => getClient().listInstallationRepos(),
  onWebhook: (e) => holder.service!.handle(e.event, e.deliveryId, e.payload),
});

const reviewStore = new ReviewStore(db);
// Revues interrompues par l'arrêt précédent : en échec, pour que leurs commits redeviennent relisibles.
const interrupted = reviewStore.failInterrupted();
if (interrupted > 0) app.log.warn({ count: interrupted }, "revues interrompues au dernier arrêt, marquées en échec");

holder.service = new ReviewService({
  env,
  store: reviewStore,
  providers: (order, ownerId) => credentials.providers(ownerId, order),
  settings: (repo) => {
    const owner = ownership.ownerOfRepo(repo) ?? null;
    return repoSettings.effective(repo, {
      // REP-01 : sans réglage propre, un dépôt est relu si « Tous les dépôts » est activé pour son compte.
      enabled: repoModes.allRepos(owner),
      allowedAuthors: authors.defaultFor(owner),
      providerOrder: orders.defaultFor(owner),
    });
  },
  agent: (order, ownerId) => {
    const found = credentials.agent(ownerId, order);
    if (!found) return undefined;
    const reviewer = new AgentReviewer({ ...found.creds, model: found.creds.model ?? env.CLAUDE_MODEL, workDir: join(env.DATA_DIR, "claude-agent-home") });
    // L'appel de l'agent compte dans la limite du jeu qui le paie, comme un appel simple.
    return {
      billing: found.billing,
      review: (args: Parameters<AgentReviewer["review"]>[0]) => credentials.guarded(found.source, "claude-agent", () => reviewer.review(args)),
    };
  },
  getApi: async (id) => getClient().forInstallation(id),
  ownership,
  botSlug: () => secrets.get("github_app_slug"),
  log: app.log,
});

if (env.WEB_ALLOWED_LOGINS.length === 0 && env.ADMIN_LOGINS.length === 0) {
  app.log.warn("ADMIN_LOGINS et WEB_ALLOWED_LOGINS sont vides : aucun administrateur ne peut valider les comptes du site");
}
if (legacy.imported.length) {
  app.log.warn({ variables: legacy.imported }, "variables de .env copiées en base (réglages de l'instance, page Fournisseurs ou Dépôts) : retirez-les de .env");
}
if (legacy.ignored.length) {
  app.log.warn({ variables: legacy.ignored }, "variables de .env ignorées (déjà en base) : retirez-les de .env, les réglages se font sur le site");
}
if (buildProviders(env, credentials.instanceKeys(), orders.defaultFor(null)).length === 0) {
  app.log.warn("Aucun fournisseur d'IA configuré pour l'instance : enregistrez une clé sur le site (page Fournisseurs)");
}

await app.listen({ port: env.PORT, host: "0.0.0.0" });
