# Essai réel de `dev` sur un VPS

But : faire tourner `dev` (jalons 1 à 4) contre un vrai GitHub et de vrais modèles, cocher ou corriger chaque point « non vérifié » de [GAPS.md](GAPS.md), puis décider de la fusion `dev` → `main` et du tag `v0.3.0`.

Durée : une demi-journée (installation 45 min, fournisseurs 1 h, comptes 45 min, le reste en observation).
Remplacez `revuo.example.com`, `vous` et `vous/revuo-essai` par vos valeurs. Chaque étape a un résultat attendu : notez l'écart dans le journal en fin de page.

## 0. Préparer avant de commencer
| À avoir | Pourquoi |
|---|---|
| Un VPS Ubuntu 24.04 et un sous-domaine | [INSTALLATION.md](INSTALLATION.md) étapes 1 à 4 |
| Un **second compte GitHub** (le vôtre secondaire ou celui d'une personne de confiance) | Tester l'inscription, la validation, la propriété des dépôts et les partages (étape 6) |
| Un dépôt de test, par exemple `vous/revuo-essai`, créé **avec un README** (case « Add a README » de GitHub) pour que `main` existe | Ne pas mélanger l'essai et vos vrais dépôts ; sans premier commit sur `main`, `gh pr create --fill` n'a pas de branche de base et la première PR ne peut pas être ouverte |
| Les identifiants des fournisseurs à tester (tableau de l'étape 4) | Un appel réel par fournisseur ; ils se saisissent sur le site, pas dans `.env` |
| Une application TOTP et, si possible, un appareil à passkey (Touch ID, Windows Hello, YubiKey avec PIN) | Second facteur sur appareil réel |

Les clés ne passent **jamais** par une ligne de commande, un ticket ou une PR : seulement sur la page **Fournisseurs** (`deploy/.env`, droits 600, ne garde que `MASTER_KEY`, `SETUP_TOKEN` et les en-têtes d'un serveur interne).

## 1. Installer `dev` sur le VPS
Suivez [INSTALLATION.md](INSTALLATION.md) étapes 1 à 7, avec une seule différence à l'étape 5 : récupérez la branche `dev`.
```bash
git clone -b dev https://github.com/TimotheSandt/revuo.git
cd revuo/deploy
git log --oneline -1          # noter le commit essayé dans le journal
```
Serveur déjà installé depuis `main` : `cd ~/revuo && git fetch origin dev && git switch dev && cd deploy && docker compose up -d --build`. Les migrations 7 à 13 s'appliquent au démarrage, et les anciennes variables `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `PROVIDER_ORDER`, `ALLOWED_AUTHORS` sont copiées en base :
- [ ] log `variables de .env copiées en base` avec leurs noms (jamais leurs valeurs) ; les clés apparaissent « Enregistrée sur le site » dans **Fournisseurs**, les auteurs dans **Dépôts** (« Auteurs autorisés de l'instance ») ;
- [ ] retirer ces variables de `.env`, `docker compose up -d` : plus d'avertissement, revues inchangées ;
- [ ] retirer une clé sur le site, la remettre dans `.env`, redémarrer : elle ne revient pas (log « ignorées »).

Pour la première passe, `.env` minimal :
```env
DOMAIN=revuo.example.com
PUBLIC_URL=https://revuo.example.com
MASTER_KEY=...            # openssl rand -base64 32, copiée dans le gestionnaire de mots de passe
SETUP_TOKEN=...           # openssl rand -hex 24
APP_NAME=Revuo            # changer si le nom est pris sur GitHub (ex. Revuo-Timothe)
ADMIN_LOGINS=vous
SIGNUP_MODE=closed        # passé à approval à l'étape 6
LOG_LEVEL=info
```
Aucune clé d'IA ni auteur ici : ils se règlent sur le site à l'étape 2.

Pièges vus au premier essai (détails dans [INSTALLATION.md](INSTALLATION.md)) :
- Caddy ne résout pas `acme-v02.api.letsencrypt.org` (`127.0.0.53:53: connection refused`) : clé `dns` dans `/etc/docker/daemon.json` (étape 4).
- Ports 80/443 déjà pris par un nginx qui publie d'autres sites : variante `docker-compose.nginx.yml` + `nginx/revuo.conf` + certbot (étape 7, « Variante : derrière un nginx existant ») ; ajouter `-f docker-compose.nginx.yml` à toutes les commandes `docker compose` de ce plan.
- Cloudflare en nuage orange : SSL en Full (strict), et adresse réelle du visiteur à rétablir (`TRUST_PROXY` avec Caddy, `real_ip_header` avec nginx).
- Avec nginx et Cloudflare, `nginx/revuo-cloudflare.conf` utilise un certificat d'origine Cloudflare placé dans `/etc/ssl/cloudflare/` (pas de certbot) et rétablit l'adresse du visiteur depuis `CF-Connecting-IP` ; à vérifier : `docker compose -f docker-compose.nginx.yml logs app | grep remoteAddress` montre l'adresse réelle du visiteur, pas une adresse Cloudflare ni 172.x.
- Erreur 525 de Cloudflare, `bad cipher` dans le journal de nginx (nginx 1.28 + OpenSSL 3.5) : `ssl_ecdh_curve X25519:prime256v1:secp384r1;` dans le bloc `http { }` de `/etc/nginx/nginx.conf` (pas seulement dans le site), puis restart (INSTALLATION.md, « Erreur 525 »). Diagnostic : `error_log … info` dans le bloc 443.
- « Jeton CSRF invalide » sur /login/2fa/setup (premier essai) : l'exemple nginx et le Caddyfile ajoutaient `Referrer-Policy: no-referrer`, qui fait envoyer `Origin: null`. Corrigé dans les exemples ; sur un serveur déjà configuré, supprimer la ligne `add_header Referrer-Policy …` et recharger nginx.
- Cloudflare peut répondre par un défi anti-bot (« Just a moment... ») : les webhooks GitHub échouent alors en 403/503. Désactiver Bot Fight Mode et ajouter une règle WAF Skip pour `/webhooks/github` et `/healthz` (INSTALLATION.md, « Défis anti-bot ») ; vérifier ensuite avec `curl …/healthz` et un **Redeliver** dans **Recent Deliveries** de l'app GitHub.
Attendu :
- [ ] `docker compose ps` : `app` (healthy), `caddy` Up.
- [ ] `curl -s https://revuo.example.com/healthz` → `{"status":"ok"}` avec un certificat valide (`curl -v` sans `-k`). Coche le point GAPS « certificat HTTPS par Caddy ».
- [ ] `docker compose logs app | head -50` : aucune erreur de configuration, aucune clé en clair.

## 2. App GitHub et connexion
1. [INSTALLATION.md](INSTALLATION.md) étape 8 : `/setup?token=...`, création de l'app, installation sur **le seul** dépôt `vous/revuo-essai`. Retirez ensuite `SETUP_TOKEN` et `docker compose up -d`.
   - [ ] Retour sur le serveur sans erreur, redirection vers l'installation (coche « flux manifeste jamais testé contre github.com »).
   - [ ] `/setup` répond ensuite 404 ou refus.
2. Notez le slug de l'app : URL `https://github.com/apps/<slug>`. La mention est `@<slug>` (ici `@revuo`).
3. **Rendre l'app publique** (nécessaire pour l'étape 6) : GitHub > Settings > Developer settings > GitHub Apps > l'app > Advanced > **Make public**.
4. [INSTALLATION.md](INSTALLATION.md) étape 9 : connexion OAuth, inscription TOTP, codes de secours notés.
   - [ ] Connexion par GitHub réussie (coche « OAuth testé avec un faux fetch »).
   - [ ] Déconnexion puis reconnexion avec le code TOTP, puis avec un code de secours (il ne marche qu'une fois).
   - [ ] Page **Sécurité** : passkey ajoutée sur un appareil réel, connexion avec elle (coche « passkeys pas testées sur un appareil réel »). Une clé sans PIN doit être refusée.
   - [ ] `docker compose exec app node dist/cli/reset-mfa.js vous` puis reconnexion : l'inscription TOTP est redemandée.
5. Page **Fournisseurs** : enregistrer la clé API Claude (`claude-api`). Ordre de repli par défaut : laisser vide (tous). Page **Dépôts** : vos auteurs autorisés valent votre login par défaut, rien à faire.
   - [ ] La clé n'est jamais réaffichée ; `docker compose logs app` ne contient pas la clé.

## 3. Première revue (Claude, mode simple)
Préparez une PR avec de vrais défauts, depuis votre PC :
```bash
gh repo clone vous/revuo-essai && cd revuo-essai
git switch -c essai/bug-1
cat > calc.js <<'EOF'
// Moyenne d'une liste de nombres
function moyenne(xs) {
  let total = 0;
  for (let i = 0; i <= xs.length; i++) total += xs[i];
  return total / xs.length;
}
const secret = "sk-test-0000"; // ne devrait pas être commité
module.exports = { moyenne, secret };
EOF
git add calc.js && git commit -m "ajoute moyenne" && git push -u origin essai/bug-1
gh pr create --fill
```
Attendu, en suivant `docker compose logs -f app` :
- [ ] En 1 à 3 minutes, log `revue publiée` avec `provider: claude-api` ; sur la PR, un résumé et des commentaires de ligne (au moins la borne `<=` et le secret).
- [ ] Langue française, ton correct, pas de remarque inventée sur des lignes absentes du diff. Noter la qualité dans le journal (GAPS « prompt non évalué sur des PR réelles »).
- [ ] Site, page **Historique** : la revue, son fournisseur, son modèle, son coût. Page **Usage** : une ligne `claude-api`.
- [ ] Nouveau commit (corriger la borne) poussé : revue **incrémentale** qui ne répète pas les remarques corrigées.
- [ ] Commentaire `@revuo` seul : réaction 👀 puis nouvelle revue forcée du même commit.
- [ ] Commentaire `@revuo pourquoi la borne posait problème ?` : réponse en commentaire de PR.
- [ ] Commentaire `@revuo` dans un fil de commentaire **de ligne** : la réponse arrive en commentaire de PR (limite connue, GAPS).
- [ ] GitHub > l'app > Advanced > **Recent Deliveries** : livraisons en 202.
- [ ] PR ouverte par un compte **non** autorisé (le second compte, avant l'étape 6) : log `PR ignorée` (raison auteur), aucune revue.

### Mode agent
Page **Dépôts** > `revuo-essai` > stratégie **agent**, puis `@revuo` sur la PR.
- [ ] Revue publiée, durée et coût notés (comparer au mode simple).
- [ ] Remarques qui montrent une lecture hors diff (fichiers liés), sans aucun appel d'outil autre que `mcp__repo__list_files`, `read_file`, `search` (passer `LOG_LEVEL=debug` le temps de ce test si les journaux ne suffisent pas). Coche le point GAPS « `tools: []` à confirmer ».
- [ ] Remettre la stratégie **simple**.

### Abonnement Claude
Jeton de `claude setup-token` (sur le PC) enregistré sur la page **Fournisseurs** (« Claude (abonnement) »), ordre par défaut `claude-subscription claude-api`, puis `@revuo`.
- [ ] Log `revue publiée` avec `provider: claude-subscription` ; coût affiché comme estimation.
- [ ] Modèle par défaut `claude-sonnet-5-5` accepté (sinon en choisir un autre sur la page **Fournisseurs** ou dans `CLAUDE_MODEL`, et le noter). Coche le point GAPS « forme exacte du message `result` du Agent SDK ».
- Avant d'aller plus loin, relire les conditions d'Anthropic sur l'usage automatisé d'un jeton d'abonnement (point ouvert GAPS).

## 4. Chaque fournisseur, un par un
Méthode : saisir la clé (et le modèle s'il le faut) sur la page **Fournisseurs**, mettre dans **Dépôts** > `revuo-essai` > « Ordre des fournisseurs » le **seul** identifiant testé, puis commenter `@revuo` sur la PR. Le log `revue publiée` et l'historique doivent montrer ce fournisseur.

| Fournisseur | Identifiant | Ce qu'il faut (page Fournisseurs) | À vérifier en plus |
|---|---|---|---|
| Claude API | `claude-api` | clé | fait à l'étape 3 |
| Abonnement Claude | `claude-subscription` | jeton `claude setup-token` | fait à l'étape 3 |
| Mistral | `mistral` | clé, modèle facultatif | nom `mistral-large-latest` encore valide ; coût calculé seulement si tarifs fixés (`MISTRAL_PRICE_*`) |
| Gemini | `gemini` | clé (offre gratuite) | nom `gemini-2.5-flash` encore valide ; réponse non vide malgré le raisonnement ; refaire avec un modèle « pro » choisi sur le site pour voir le cas `MAX_TOKENS` |
| OpenAI | `openai` | clé, modèle (obligatoire) | `max_completion_tokens` accepté par le modèle choisi |
| OpenRouter | `openrouter` | clé, modèle (obligatoire) | coût repris de `usage.cost` sans tarif fixé (page Usage) |
| Ollama (facultatif) | `ollama` | URL publique HTTPS, jeton ou en-têtes Access, modèle ; ou `OLLAMA_BASE_URL` dans `.env` pour une adresse interne | suivre [TUNNELS.md](TUNNELS.md) ; `num_ctx` ≥ 32 000 ; coût 0 |
| vLLM ou compatible (facultatif) | `openai-compatible` | comme Ollama | `max_tokens` accepté |

Changement de modèle sur le site :
- [ ] choisir un autre modèle pour un fournisseur, `@revuo` : l'historique montre ce modèle ; vider le champ : retour au modèle de `.env`.

URL saisie sur le site (si vous testez Ollama ou vLLM par un tunnel public) :
- [ ] `http://…`, `https://localhost/v1`, `https://192.168.1.10/v1`, `https://100.x.y.z/v1` (Tailscale) sont refusés à l'enregistrement ;
- [ ] un nom qui résout vers une adresse privée (ex. `https://localtest.me/v1`, qui pointe vers 127.0.0.1) est accepté à l'enregistrement mais la revue échoue avec `injoignable (EADDRNOTPUBLIC)`, et passe au fournisseur suivant ;
- [ ] une URL publique avec les en-têtes Access : revue publiée ; les en-têtes ne sont jamais réaffichés.

Pour chaque ligne :
- [ ] revue publiée par ce fournisseur, JSON accepté (pas de repli en commentaire unique) ;
- [ ] qualité notée de 1 à 5 dans le journal (GAPS « qualité hors Claude non évaluée ») ;
- [ ] la clé saisie sur le site n'est jamais réaffichée ; `docker compose logs app | grep -iE 'sk-|AIza|Bearer'` ne renvoie rien.

Fin de l'étape : vider l'ordre du dépôt (retour à l'ordre par défaut de la page **Fournisseurs**).

## 5. Ordre de repli
1. **Repli simple** : sur le site, enregistrer pour Mistral une clé volontairement fausse (`invalide-0000`), puis ordre du dépôt `mistral gemini`. `@revuo`.
   - [ ] Log d'échec de `mistral` puis `revue publiée` avec `provider: gemini`. Historique : Gemini.
   - [ ] Aucun détail d'erreur (clé, corps de réponse) dans le commentaire GitHub ni dans les logs.
2. **Tout en échec** : ordre `mistral` seul (clé fausse). `@revuo`.
   - [ ] Commentaire « n'a pas pu répondre » dans la PR, détail seulement dans les logs, revue en échec dans l'historique.
3. **Ordre par défaut** : ordre du dépôt vidé, ordre par défaut `gemini claude-api` sur la page **Fournisseurs**, nouveau commit.
   - [ ] Revue par Gemini ; en retirant la clé Gemini du site, la suivante passe à `claude-api`.
4. **Identifiant mal orthographié** : ordre `gemni` sur la page **Fournisseurs** ou **Dépôts**.
   - [ ] Refusé avec la liste des identifiants possibles, rien n'est enregistré.
5. Remettre la vraie clé Mistral (ou la supprimer).

## 6. Comptes, propriété et partages
Dans `.env` : `SIGNUP_MODE=approval`, puis `docker compose up -d`. Appelons B le second compte GitHub.

1. **Inscription** : B ouvre `/login`.
   - [ ] B voit « Compte en attente ». Vous le validez dans **Comptes** ; B s'inscrit au TOTP.
   - [ ] Avec `SIGNUP_MODE=closed`, un troisième compte inconnu est refusé (« n'est pas autorisé »).
2. **Installation par B** : B crée `B/revuo-essai-b` et installe l'app (`https://github.com/apps/<slug>`).
   - [ ] Le dépôt apparaît chez B dans **Dépôts**, pas chez vous en tant que membre ; vous (administrateur) le voyez dans **Comptes** avec B comme propriétaire.
3. **Sans identifiant** : B ouvre une PR sur son dépôt.
   - [ ] Revue en échec « aucun identifiant d'IA utilisable pour ce compte » : les clés de l'instance (`.env`) ne servent pas à B.
4. **Identifiants propres** : B saisit sa clé (ou son jeton `claude setup-token`) dans **Fournisseurs**, puis `@revuo`.
   - [ ] Revue publiée avec la clé de B ; B ne voit ni vos clés ni l'URL interne de `.env` (s'il y en a une).
   - [ ] B choisit son propre modèle et son propre ordre par défaut : ils s'appliquent à ses dépôts, pas aux vôtres.
   - [ ] (facultatif) B enregistre l'URL publique de son propre Ollama : ses revues l'utilisent ; une adresse privée est refusée.
   - [ ] B ne voit que son dépôt, son historique, ses coûts ; vous voyez tout.
5. **Auteurs** : B ajoute un login dans les auteurs de son dépôt ; une PR de ce login est relue, celle d'un autre login ignorée.
6. **Partage** : B retire sa clé. Vous, dans **Partages**, partagez vos identifiants avec B, limite 2 appels par mois.
   - [ ] La revue de B passe avec votre identifiant ; page **Partages** : « Consommé ce mois » augmente d'un appel.
   - [ ] Au 3e appel du mois : échec « limites du mois atteintes » ; aucun appel au fournisseur (vérifier la page Usage).
   - [ ] Limite personnelle de B (dans **Partages**, pour lui-même) respectée de la même façon.
   - [ ] B retire le partage reçu, puis vous le recréez et le retirez de votre côté : plus d'accès.
7. **Suspension** : vous suspendez B dans **Comptes**.
   - [ ] B perd aussitôt sa session et ne peut plus se connecter, ses PR ne sont plus relues ; réactivation possible.

## 7. Point ouvert : double publication
Contexte ([GAPS.md](GAPS.md), dernier point) : si GitHub accepte la publication mais répond après le délai de 30 s (`GITHUB_TIMEOUT_MS`, `src/github/app.ts`), la revue est marquée en échec ; une redistribution de la livraison publie alors une seconde revue sur le même commit.

Ce qu'on peut vérifier sur l'essai :
1. **Redistribution d'une livraison réussie** : Recent Deliveries > une livraison `pull_request` en 202 > **Redeliver**.
   - [ ] Log `livraison déjà traitée`, aucune nouvelle revue.
2. **Doublons hors revues forcées** : après tout l'essai, pour chaque PR de test, chercher deux revues du bot sur un même commit sans mention entre les deux :
   ```bash
   gh api repos/vous/revuo-essai/pulls/1/reviews \
     --jq '[.[] | select(.user.type=="Bot") | .commit_id] | group_by(.) | map(select(length>1) | {commit: .[0], n: length})'
   ```
   Un commit en double n'est normal que si un `@revuo` a été posté sur ce commit.
3. Chercher dans les logs une publication en échec sur délai : `docker compose logs app | grep -iE 'timeout|abort'`.

Décision à prendre selon le résultat :
- aucun doublon ni délai observé : on garde la limite dans GAPS.md et dans les notes de version, la fusion vers `main` n'attend pas ;
- un doublon ou un délai observé : lot `fix/` (avant de republier, vérifier qu'une revue du bot existe déjà pour ce commit) avant la fusion vers `main`.

## 8. Exploitation
- [ ] `./backup.sh` crée un fichier dans `backups/` ; deux lancements en parallèle : le second s'arrête avec « Une autre sauvegarde est en cours » (verrou `flock`).
- [ ] Restauration jouée une fois (procédure « Restaurer » d'[INSTALLATION.md](INSTALLATION.md)) sur une copie : l'historique et les clés reviennent, la connexion fonctionne.
- [ ] Cron quotidien posé (`crontab -e`).
- [ ] `docker compose restart app` : le service revient, les sessions du site restent valides, la limitation de débit repart de zéro (limite connue).
- [ ] Mise à jour : `git pull && docker compose up -d --build` sans perte de données.

## 9. Après l'essai
1. Reporter le journal ci-dessous dans une PR `docs/` vers `dev` : cases cochées dans [STATUS.md](STATUS.md) et [FEATURES.md](FEATURES.md) (« Partiel » → fait, avec la preuve « essai VPS du AAAA-MM-JJ, commit … »), points résolus retirés de [GAPS.md](GAPS.md), écarts en `fix/`.
2. Noms de modèles par défaut corrigés si l'un a été refusé.
3. `package.json` : passer `version` à `0.3.0` dans la même PR.
4. Quand `dev` contient tout cela, CI verte : PR `dev` → `main` (description préparée), fusionnée par Timothe en merge commit, puis tag :
   ```bash
   git switch main && git pull
   git tag -a v0.3.0 -m "Jalons 3 et 4 : fournisseurs multiples, comptes et partages"
   git push origin v0.3.0
   ```

## Journal de l'essai
Commit essayé : `………` · Date : `………` · VPS : `………`

| Étape | Résultat (✅ / ❌ / non fait) | Notes (durée, coût, qualité 1 à 5, message d'erreur) |
|---|---|---|
| 1. Installation, HTTPS | | |
| 2. App GitHub, OAuth, TOTP, passkey, reset-mfa | | |
| 3. Revue simple, incrémentale, mentions | | |
| 3. Mode agent | | |
| 3. Abonnement Claude | | |
| 4. Mistral | | |
| 4. Gemini | | |
| 4. OpenAI | | |
| 4. OpenRouter | | |
| 4. Ollama / compatible | | |
| 5. Repli | | |
| 6. Comptes, propriété, partages, limites | | |
| 7. Double publication | | |
| 8. Sauvegarde, restauration, mise à jour | | |
