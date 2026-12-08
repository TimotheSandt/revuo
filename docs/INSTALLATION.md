# Installation : du VPS vide au service en ligne

Durée : environ 45 minutes. Remplacez `revuo.example.com` par votre sous-domaine et `vous` par votre identifiant.

Ce que vous faites vous-même : louer le VPS, régler le DNS, cliquer pour créer l'app GitHub. Tout le reste est en commandes.

## 1. Louer un VPS
Besoin : Linux (Ubuntu 24.04 LTS), 2 vCPU, 2 à 4 Go de RAM, 20 Go de disque, IPv4 publique. Le service est léger ; la revue elle-même est faite par le fournisseur d'IA.

Recommandation : **Hetzner Cloud**, gamme « CX » à 2 vCPU et 4 Go de RAM, environ 4 à 6 € par mois (vérifiez la grille tarifaire du jour, les noms de gamme changent). Alternatives : OVHcloud VPS (offre d'entrée), Contabo. Lors de la création : image Ubuntu 24.04, ajoutez votre clé SSH publique (`cat ~/.ssh/id_ed25519.pub`, ou `ssh-keygen -t ed25519` d'abord), activez les sauvegardes du fournisseur si possible.

Notez l'adresse IP du serveur.

## 2. DNS
Chez le gestionnaire de votre domaine, créez un enregistrement :

| Type | Nom | Valeur |
|---|---|---|
| A | `revuo` | IP du VPS |
| AAAA (si IPv6) | `revuo` | IPv6 du VPS |

Si le domaine est chez Cloudflare, mettez l'enregistrement en **DNS seul** (nuage gris) pour que Caddy obtienne son certificat.
Vérification (patientez quelques minutes) : `dig +short revuo.example.com` doit renvoyer l'IP.

## 3. Sécuriser le serveur
```bash
ssh root@IP_DU_VPS
adduser vous                      # mot de passe fort
usermod -aG sudo vous
rsync --archive --chown=vous:vous ~/.ssh /home/vous
# Pare-feu : SSH, HTTP, HTTPS uniquement
ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 443/udp
ufw --force enable
apt update && apt -y upgrade && apt -y install unattended-upgrades fail2ban git
exit
```
Reconnectez-vous avec `ssh vous@IP_DU_VPS`, vérifiez que `sudo -v` fonctionne, puis coupez la connexion root et par mot de passe. Sur Ubuntu, les fichiers de `/etc/ssh/sshd_config.d/` sont lus avant `sshd_config` et la première valeur lue l'emporte : le réglage va donc dans un fichier de ce dossier dont le nom passe en premier.
```bash
printf 'PermitRootLogin no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\n' | sudo tee /etc/ssh/sshd_config.d/00-revuo.conf
sudo sshd -t && sudo systemctl restart ssh
sudo sshd -T | grep -Ei '^(permitrootlogin|passwordauthentication|kbdinteractiveauthentication) '
```
Les trois lignes affichées doivent valoir `no`. Gardez votre session ouverte et testez une seconde connexion avant de la fermer.

## 4. Installer Docker
```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker vous
exit   # puis reconnectez-vous
docker run --rm hello-world
```

## 5. Récupérer le code
```bash
git clone https://github.com/TimotheSandt/revuo.git
cd revuo/deploy
```

## 6. Configurer
```bash
cp .env.example .env && chmod 600 .env
echo "MASTER_KEY=$(openssl rand -base64 32)"
echo "SETUP_TOKEN=$(openssl rand -hex 24)"
nano .env
```
Reportez les deux valeurs générées, puis renseignez :
- `DOMAIN` et `PUBLIC_URL` (`https://revuo.example.com`) ;
- `ALLOWED_AUTHORS` : votre login GitHub (et ceux des collaborateurs dont les PR doivent être relues) ;
- `ADMIN_LOGINS` : votre login GitHub (administrateur du site) ;
- `SIGNUP_MODE` : `closed` si vous êtes seul (défaut), `approval` pour laisser d'autres personnes s'inscrire avec leur compte GitHub après votre validation (page **Comptes** du site), `open` pour une inscription libre ;
- `WEB_ALLOWED_LOGINS` (facultatif) : comptes toujours autorisés sans validation. Une installation antérieure aux comptes peut garder cette seule variable : ses comptes restent administrateurs tant que `ADMIN_LOGINS` est vide ;
- au moins un fournisseur d'IA (section suivante).

**Sauvegardez `MASTER_KEY` dans votre gestionnaire de mots de passe** : sans elle, les secrets en base sont perdus.

### Fournisseur d'IA : Claude
- **Abonnement Claude** : sur votre PC, avec Claude Code installé, lancez `claude setup-token` et copiez le jeton dans `CLAUDE_CODE_OAUTH_TOKEN`. Les revues consomment le quota de votre abonnement. Vérifiez que les conditions d'utilisation d'Anthropic autorisent cet usage automatisé pour votre cas.
- **Clé API** : créez une clé sur console.anthropic.com et copiez-la dans `ANTHROPIC_API_KEY` (facturation à l'usage).
- Les clés peuvent aussi être saisies plus tard sur le site (page **Fournisseurs**) : elles sont chiffrées en base et remplacent celles de `.env`.
- Avec les deux, `PROVIDER_ORDER` fixe l'ordre : si le premier échoue (quota, panne), le suivant prend le relais.

### Autres fournisseurs d'IA
Chaque fournisseur s'active quand sa clé (dans `.env` ou sur le site) et, s'il en faut, son modèle et son URL sont renseignés, **et** qu'il figure dans l'ordre utilisé pour le dépôt : l'ordre propre au dépôt (page **Dépôts**) s'il en a un, sinon `PROVIDER_ORDER`. Identifiants possibles : `claude-subscription`, `claude-api`, `mistral`, `gemini`, `openai`, `openrouter`, `ollama`, `openai-compatible` ; un identifiant mal orthographié empêche le démarrage.

| Fournisseur | Où obtenir la clé | Variables |
|---|---|---|
| Mistral | console.mistral.ai, « API Keys » | `MISTRAL_API_KEY`, `MISTRAL_MODEL` (défaut `mistral-large-latest`) |
| Google Gemini | aistudio.google.com, « Get API key » (offre gratuite, limitée en requêtes par minute et par jour) | `GEMINI_API_KEY`, `GEMINI_MODEL` (défaut `gemini-2.5-flash`) |
| OpenAI | platform.openai.com, « API keys » | `OPENAI_API_KEY`, `OPENAI_MODEL` (obligatoire) |
| OpenRouter | openrouter.ai, « Keys » ; un seul compte pour de nombreux modèles | `OPENROUTER_API_KEY`, `OPENROUTER_MODEL` (obligatoire, ex. `mistralai/mistral-large`) |
| Ollama | aucune (serveur local) | `OLLAMA_BASE_URL` (ex. `http://100.64.0.2:11434/v1`), `OLLAMA_MODEL`, `OLLAMA_API_KEY` facultative |
| vLLM, LM Studio, autre API compatible OpenAI | selon le serveur | `OPENAI_COMPAT_BASE_URL`, `OPENAI_COMPAT_MODEL`, `OPENAI_COMPAT_API_KEY` facultative |

Exemple : Gemini gratuit d'abord, Claude par clé API en secours :
```env
GEMINI_API_KEY=...
ANTHROPIC_API_KEY=...
PROVIDER_ORDER=gemini,claude-api
```
- Tarifs (facultatifs, pour le suivi des coûts) : `<FOURNISSEUR>_PRICE_INPUT_PER_MTOK` et `<FOURNISSEUR>_PRICE_OUTPUT_PER_MTOK` en USD par million de jetons (`MISTRAL_`, `GEMINI_`, `OPENAI_`, `OPENROUTER_`, `OPENAI_COMPAT_`). Sans tarif, OpenRouter reprend le coût renvoyé dans sa réponse ; Ollama compte 0 ; les autres affichent un coût inconnu.
- Le mode de revue « agent » reste réservé à Claude : avec un autre fournisseur, la revue se fait en mode simple.
- Ordre propre à un dépôt : page **Dépôts** du site, champ « Ordre des fournisseurs » (vide = `PROVIDER_ORDER`). Exemple : un modèle local gratuit pour un dépôt personnel, Claude pour un dépôt de travail. Le mode agent prend le premier fournisseur Claude de cet ordre qui dispose d'un identifiant.
- Pour joindre un Ollama ou un vLLM qui tourne chez vous depuis le VPS (Tailscale ou Cloudflare Tunnel) : voir [TUNNELS.md](TUNNELS.md).
- Un modèle local doit avoir un contexte assez long pour le diff et les fichiers liés (32 000 jetons ou plus conseillés) : avec Ollama, réglez `num_ctx` dans un Modelfile ou `OLLAMA_CONTEXT_LENGTH`, sinon le début du prompt est tronqué sans erreur.

## 7. Démarrer
```bash
docker compose up -d --build
docker compose ps                 # app (healthy) et caddy « Up »
curl https://revuo.example.com/healthz   # {"status":"ok"}
docker compose logs -f app        # Ctrl+C pour quitter
```
Au premier appel, Caddy obtient le certificat HTTPS (quelques secondes). Si le certificat échoue : vérifiez le DNS et que les ports 80/443 sont ouverts (`docker compose logs caddy`).

## 8. Créer l'app GitHub (un clic)
1. Ouvrez `https://revuo.example.com/setup?token=VOTRE_SETUP_TOKEN` (pour une organisation : ajoutez `&org=NOM_ORG`).
2. Cliquez sur **Créer l'app sur GitHub**, puis confirmez sur GitHub. Si le nom est déjà pris, changez `APP_NAME` dans `.env`, faites `docker compose up -d` et recommencez.
3. GitHub vous renvoie vers le serveur, qui enregistre les secrets (chiffrés) puis vous redirige vers l'installation de l'app.
4. Installez l'app sur **les dépôts choisis** (« Only select repositories »).
5. Retirez `SETUP_TOKEN` de `.env` et lancez `docker compose up -d` : la page `/setup` est alors désactivée.

Si votre app a été créée avant le jalon 2, ajoutez à la main l'URL de connexion : GitHub > Settings > Developer settings > GitHub Apps > votre app > **Callback URL** : `https://revuo.example.com/auth/github/callback`. Les apps créées depuis contiennent déjà cette URL.

Permissions demandées (minimales) : Metadata (lecture), Contents (lecture), Pull requests (écriture), Issues (écriture, pour répondre aux mentions). Événements : pull_request, issue_comment, pull_request_review_comment.

## 9. Se connecter au site
1. Ouvrez `https://revuo.example.com/login` et cliquez sur **Se connecter avec GitHub**.
2. Première connexion : scannez le QR code avec une application TOTP (Aegis, 2FAS, 1Password…) et saisissez le code. **Notez les 10 codes de secours** affichés une seule fois.
3. Page **Dépôts** : auteurs autorisés par défaut pour vos dépôts, puis réglages propres à chaque dépôt (activer ou non, auteurs autorisés, branches, langue, consignes, publication). Un champ vide reprend la valeur par défaut.
4. Page **Fournisseurs** : clés d'IA, jamais réaffichées. Un administrateur gère celles de l'instance ; un membre gère les siennes (voir ci-dessous).
5. Page **Partages** : limites mensuelles pour vous-même, partage de vos identifiants avec d'autres comptes.
6. Page **Sécurité** : ajoutez une passkey (Touch ID, Windows Hello, YubiKey) pour vous connecter sans code.
7. Page **Comptes** (administrateurs) : validation des inscriptions, suspension, propriétaire de chaque installation de l'app.

Le second facteur est obligatoire : aucune page de configuration n'est accessible sans lui. En cas de perte de tous les facteurs (application TOTP, passkeys et codes de secours), effacez-les depuis le serveur puis réinscrivez-vous :
```bash
docker compose exec app node dist/cli/reset-mfa.js VOTRE_LOGIN
```

### Plusieurs comptes
Avec `SIGNUP_MODE=approval` (ou `open`), d'autres personnes peuvent utiliser votre instance avec leur compte GitHub.

**Préalable : rendre l'app publique.** L'app est créée privée (manifeste `public: false`) : seul votre compte peut l'installer. Pour que d'autres comptes GitHub l'installent, ouvrez sur GitHub les réglages de l'app (**Settings > Developer settings > GitHub Apps > <nom de l'app> > Advanced**), puis **Make public**. Cela vaut aussi pour une app créée avant le jalon 4. « Publique » veut seulement dire installable par d'autres comptes : l'accès au site reste réglé par `SIGNUP_MODE` et la page Comptes, et seuls les auteurs autorisés déclenchent une revue.

1. La personne ouvre `/login` et se connecte avec GitHub. Avec `approval`, elle voit « Compte en attente » : validez-la dans **Comptes**.
2. Elle s'inscrit au second facteur, puis installe l'app GitHub sur ses dépôts (lien de l'app : `https://github.com/apps/<nom de l'app>`). Les dépôts d'une installation appartiennent à la personne qui l'a faite ; un administrateur peut changer ce rattachement dans **Comptes**.
3. Dans **Fournisseurs**, elle colle ses propres identifiants : jeton `claude setup-token` de son abonnement Claude, ou clé API d'un fournisseur. Les clés de `.env` et les serveurs locaux (Ollama, API compatible) restent réservés aux administrateurs.
4. Dans **Dépôts**, elle règle les auteurs dont les PR sont relues (par défaut : elle seule).
5. Dans **Partages**, tout compte peut partager ses identifiants avec des comptes choisis, avec une limite mensuelle en nombre d'appels et en coût estimé ; chacun peut aussi se fixer une limite. Les identifiants partagés sont essayés après les siens.

Chaque compte ne voit que ses dépôts, son historique et ses coûts ; les administrateurs voient tout et utilisent les identifiants de l'instance.

**Mise à jour d'une installation antérieure aux comptes** : rien à changer. Les comptes de `WEB_ALLOWED_LOGINS` restent administrateurs tant que `ADMIN_LOGINS` est vide, `ALLOWED_AUTHORS` reste la liste des auteurs des dépôts de l'instance et des administrateurs, et les clés déjà saisies sur le site restent celles de l'instance. Les installations existantes sont rattachées au compte du même nom (sinon à l'instance) à leur premier événement ou au premier affichage de la page Dépôts.

## 10. Vérifier de bout en bout
1. Dans un dépôt où l'app est installée, ouvrez une PR de test avec une modification de code.
2. Dans les 1 à 3 minutes, l'app publie une revue (résumé, commentaires de ligne). Suivez avec `docker compose logs -f app` : « revue publiée ».
3. Poussez un nouveau commit : revue incrémentale.
4. Commentez `@revuo` (relance une revue) ou `@revuo explique ce changement` (réponse).
5. Sur GitHub : Settings > Developer settings > GitHub Apps > votre app > Advanced > Recent Deliveries : les livraisons doivent être en 202.

## Exploitation
| Action | Commande (depuis `revuo/deploy`) |
|---|---|
| Logs | `docker compose logs -f app` |
| Mettre à jour | `git pull && docker compose up -d --build` |
| Redémarrer | `docker compose restart app` |
| Sauvegarder | `./backup.sh` (fichier dans `backups/`, à copier hors du serveur) |
| Cron quotidien | `0 3 * * * cd /home/vous/revuo/deploy && ./backup.sh` |

Restaurer : `docker compose down`, puis dans le volume supprimer `/data/revuo.sqlite-wal` et `/data/revuo.sqlite-shm` s'ils existent (journal de l'ancienne base, qui serait sinon rejoué sur la sauvegarde), remplacer `/data/revuo.sqlite` par la sauvegarde (même `MASTER_KEY`), et enfin `docker compose up -d`.

## Dépannage
| Symptôme | Piste |
|---|---|
| Livraison GitHub en 401 | Secret de webhook différent : recréez l'app ou vérifiez la base de données restaurée |
| Livraison en 503 | App non configurée : refaites l'étape 8 |
| Aucune revue, log « auteur non autorisé » | Ajoutez le login aux auteurs autorisés (page **Dépôts**) ; pour les dépôts de l'instance, `ALLOWED_AUTHORS` puis `docker compose up -d` |
| Revue en échec « aucun identifiant d'IA utilisable pour ce compte » | Le propriétaire du dépôt doit enregistrer une clé (page **Fournisseurs**), ou ses limites du mois sont atteintes (page **Partages**) |
| Log « Aucun fournisseur d'IA configuré » | Aucun fournisseur de `PROVIDER_ORDER` n'est utilisable : renseignez une clé (et le modèle s'il en faut). Les dépôts qui ont leur propre ordre (page **Dépôts**) ne dépendent pas de `PROVIDER_ORDER` |
| « Configuration invalide : PROVIDER_ORDER… identifiant inconnu » | Corrigez l'orthographe : identifiants listés dans la section « Autres fournisseurs d'IA » |
| Revue en échec « [ollama] injoignable (…) » | Le serveur local ou le tunnel est coupé, ou `OLLAMA_BASE_URL` est faux : [TUNNELS.md](TUNNELS.md), section Dépannage |
| Revue échoue avec le jeton d'abonnement | Jeton expiré ou quota atteint : régénérez-le ou ajoutez la clé API en repli |
| Connexion au site : « Ce compte GitHub n'est pas autorisé » | Ajoutez le login dans `ADMIN_LOGINS` ou `WEB_ALLOWED_LOGINS`, ou passez `SIGNUP_MODE` à `approval`, puis `docker compose up -d` |
| Connexion au site : « Compte en attente » | Un administrateur valide le compte dans **Comptes** |
| GitHub affiche « redirect_uri is not associated » | Ajoutez la Callback URL de l'étape 8 dans les réglages de l'app |
| Second facteur perdu | `docker compose exec app node dist/cli/reset-mfa.js VOTRE_LOGIN` |
| Pas de HTTPS | DNS non propagé, ports 80/443 fermés, ou Cloudflare en mode proxy |

## Sécurité
- Aucun secret dans les dépôts surveillés : tout est dans `deploy/.env` (droits 600) et la base chiffrée (AES-256-GCM).
- Site : connexion GitHub réservée aux comptes de `.env` et aux comptes validés (`SIGNUP_MODE`), second facteur obligatoire (TOTP ou passkey), sessions de `SESSION_TTL_HOURS` heures (12 par défaut) dont seule l'empreinte est en base, jetons CSRF, limitation des tentatives (20 par IP et 10 par compte par quart d'heure ; l'adresse client n'est lue dans `X-Forwarded-For` qu'à travers les proxys listés dans `TRUST_PROXY`, par défaut adresses locales et privées : si un autre proxy public précède Caddy, ajoutez son adresse), CSP stricte.
- La toute première inscription TOTP se fait juste après la connexion GitHub : faites-la vous-même dès l'installation, sinon quiconque prendrait votre compte GitHub pourrait inscrire son propre facteur.
- Le contenu des PR est traité comme une donnée non fiable par le prompt. En mode simple, le modèle n'a accès à aucun outil. En mode agent, il n'a que trois outils de lecture du dépôt relu (`list_files`, `read_file`, `search`, bornés en volume et en temps) ; les outils intégrés du SDK (shell, écriture, web) sont désactivés (`tools: []`, à confirmer au premier essai réel, voir `docs/GAPS.md`).
- Ne relisez que des auteurs de confiance : les auteurs autorisés (page **Dépôts**, `ALLOWED_AUTHORS` pour l'instance) existent pour cela.
- Un compte validé fait appeler l'IA avec ses propres identifiants : en mode `open`, n'importe quel compte GitHub peut s'inscrire et installer l'app. Préférez `approval` sur une instance publique.
