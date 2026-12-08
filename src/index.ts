import { join } from "node:path";
import { loadEnv } from "./config/env.js";
import { openDb, SecretStore } from "./db/index.js";
import { GitHubClient } from "./github/app.js";
import { agentCredentials, buildProviders } from "./providers/index.js";
import { ReviewService } from "./review/service.js";
import { AgentReviewer } from "./review/agent.js";
import { RepoSettingsStore } from "./review/settings.js";
import { ReviewStore } from "./review/store.js";
import { buildServer } from "./server.js";
import { providerKeysFrom } from "./web/providers.js";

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
  providers: (order) => buildProviders(env, providerKeysFrom(secrets), order),
  settings: (repo) => repoSettings.effective(repo),
  agent: (order) => {
    const creds = agentCredentials(env, providerKeysFrom(secrets), order);
    if (!creds) return undefined;
    return new AgentReviewer({ ...creds, model: env.CLAUDE_MODEL, workDir: join(env.DATA_DIR, "claude-agent-home") });
  },
  getApi: async (id) => getClient().forInstallation(id),
  botSlug: () => secrets.get("github_app_slug"),
  log: app.log,
});

if (env.WEB_ALLOWED_LOGINS.length === 0) app.log.warn("WEB_ALLOWED_LOGINS est vide : personne ne peut se connecter au site");
if (env.ALLOWED_AUTHORS.length === 0) app.log.warn("ALLOWED_AUTHORS est vide : seuls les dépôts dont les auteurs sont réglés sur le site seront relus");
if (buildProviders(env, providerKeysFrom(secrets)).length === 0) {
  app.log.warn("Aucun fournisseur d'IA configuré : clé (et modèle s'il en faut) d'un fournisseur de PROVIDER_ORDER, dans .env ou page Fournisseurs du site");
}

await app.listen({ port: env.PORT, host: "0.0.0.0" });
