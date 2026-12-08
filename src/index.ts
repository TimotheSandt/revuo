import { join } from "node:path";
import { loadEnv } from "./config/env.js";
import { openDb, SecretStore } from "./db/index.js";
import { GitHubClient } from "./github/app.js";
import { buildProviders } from "./providers/index.js";
import { Credentials } from "./accounts/credentials.js";
import { ReviewService } from "./review/service.js";
import { AgentReviewer } from "./review/agent.js";
import { RepoSettingsStore } from "./review/settings.js";
import { OwnershipStore } from "./accounts/ownership.js";
import { AuthorStore } from "./accounts/authors.js";
import { ReviewStore } from "./review/store.js";
import { buildServer } from "./server.js";

const env = loadEnv();
const db = openDb(join(env.DATA_DIR, "revuo.sqlite"));
const secrets = new SecretStore(db, env.MASTER_KEY);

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
  settings: (repo) => repoSettings.effective(repo, { allowedAuthors: authors.defaultFor(ownership.ownerOfRepo(repo) ?? null) }),
  agent: (order, ownerId) => {
    const found = credentials.agent(ownerId, order);
    if (!found) return undefined;
    const reviewer = new AgentReviewer({ ...found.creds, model: env.CLAUDE_MODEL, workDir: join(env.DATA_DIR, "claude-agent-home") });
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
if (env.ALLOWED_AUTHORS.length === 0) {
  app.log.info("ALLOWED_AUTHORS est vide : chaque compte relit ses propres PR, auteurs réglables sur le site (page Dépôts)");
}
if (buildProviders(env, credentials.instanceKeys()).length === 0) {
  app.log.warn("Aucun fournisseur d'IA configuré : clé (et modèle s'il en faut) d'un fournisseur de PROVIDER_ORDER, dans .env ou page Fournisseurs du site");
}

await app.listen({ port: env.PORT, host: "0.0.0.0" });
