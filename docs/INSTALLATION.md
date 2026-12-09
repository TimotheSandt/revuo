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

Si le domaine est chez Cloudflare, le plus simple est de mettre l'enregistrement en **DNS seul** (nuage gris). Le mode proxy (nuage orange) fonctionne aussi, à deux conditions :
- dans Cloudflare, **SSL/TLS > Overview > Full (strict)**. En mode « Flexible », Cloudflare appelle le serveur en HTTP, Caddy (ou nginx) redirige vers HTTPS, et la page boucle sans fin ;
- dans `.env`, ajoutez les plages d'adresses de Cloudflare (https://www.cloudflare.com/ips/) à `TRUST_PROXY`, par exemple `TRUST_PROXY=loopback,uniquelocal,173.245.48.0/20,103.21.244.0/22,…`, sinon le serveur voit l'adresse de Cloudflare au lieu de celle du visiteur et la limitation des tentatives de connexion bloque tout le monde à la fois. Avec Caddy (`deploy/Caddyfile`), il faut aussi dire à Caddy de garder l'en-tête `X-Forwarded-For` venu de Cloudflare, et seulement de Cloudflare : ajoutez en tête du `Caddyfile` un bloc d'options globales, puis `docker compose up -d caddy` (les connexions directes, sans Cloudflare, gardent leur comportement) :
  ```
  {
  	servers {
  		trusted_proxies static 173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22 2400:cb00::/32 2606:4700::/32 2803:f800::/32 2405:b500::/32 2405:8100::/32 2a06:98c0::/29 2c0f:f248::/32
  	}
  }
  ```
  Vérifiez la liste à jour sur https://www.cloudflare.com/ips/. Avec la variante nginx, `nginx/revuo-cloudflare.conf` s'en charge déjà (`CF-Connecting-IP`).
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
Installez Docker par ce script (paquets officiels), pas par `snap` : deux installations côte à côte se disputent les ports. `snap list | grep docker` ne doit rien afficher (sinon `sudo snap remove docker`).

**Résolution DNS dans les conteneurs** : sur certains VPS (résolveur `systemd-resolved` en 127.0.0.53), les conteneurs n'arrivent pas à résoudre les noms, et Caddy échoue avec `lookup acme-v02.api.letsencrypt.org on 127.0.0.53:53: … connection refused`. Vérifiez, et corrigez si besoin en donnant des résolveurs publics à Docker :
```bash
docker run --rm busybox nslookup github.com        # doit afficher une adresse
# en cas d'échec ; si /etc/docker/daemon.json existe déjà, ajoutez-y la clé "dns" au lieu de l'écraser
echo '{"dns": ["1.1.1.1", "9.9.9.9"]}' | sudo tee /etc/docker/daemon.json
sudo systemctl restart docker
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
- `ADMIN_LOGINS` : votre login GitHub (administrateur du site) ;
- `SIGNUP_MODE` : `closed` si vous êtes seul (défaut), `approval` pour laisser d'autres personnes s'inscrire avec leur compte GitHub après votre validation (page **Comptes** du site), `open` pour une inscription libre ;
- `WEB_ALLOWED_LOGINS` (facultatif) : comptes toujours autorisés sans validation. Une installation antérieure aux comptes peut garder cette seule variable : ses comptes restent administrateurs tant que `ADMIN_LOGINS` est vide ;
- rien pour l'IA : clés, ordre de repli, modèles et auteurs autorisés se règlent sur le site après la première connexion (étape 9). Seuls les modèles par défaut et l'URL d'un serveur de modèles interne restent dans `.env` (section suivante).

**Sauvegardez `MASTER_KEY` dans votre gestionnaire de mots de passe** : sans elle, les secrets en base sont perdus.

### Dépôts relus
Page **Dépôts** : l'interrupteur **Tous les dépôts** (activé par défaut) fait relire chaque dépôt où l'app est installée, nouveaux dépôts compris. Désactivé, seuls les dépôts ajoutés à la main (**Ajouter un dépôt**) sont relus. Dans les deux cas, chaque dépôt a son interrupteur pour suspendre ses revues.

### Fournisseurs d'IA
Les identifiants se saisissent sur le site, page **Fournisseurs**, une fois connecté (étape 9). Ils sont chiffrés en base et jamais réaffichés. Un administrateur règle ceux de l'instance (ses dépôts et ceux qui ne sont rattachés à aucun compte), chaque membre règle les siens.

| Fournisseur | Identifiant | Où obtenir la clé | Modèle par défaut (`.env`) |
|---|---|---|---|
| Abonnement Claude | `claude-subscription` | sur votre PC, avec Claude Code : `claude setup-token`. Les revues consomment le quota de l'abonnement ; vérifiez que les conditions d'Anthropic autorisent cet usage automatisé | `CLAUDE_MODEL` |
| Claude par clé API | `claude-api` | console.anthropic.com (facturation à l'usage) | `CLAUDE_MODEL` |
| Mistral | `mistral` | console.mistral.ai, « API Keys » | `MISTRAL_MODEL` (défaut `mistral-large-latest`) |
| Google Gemini | `gemini` | aistudio.google.com, « Get API key » (offre gratuite, limitée en requêtes par minute et par jour) | `GEMINI_MODEL` (défaut `gemini-2.5-flash`) |
| OpenAI | `openai` | platform.openai.com, « API keys » | `OPENAI_MODEL` (aucun défaut : à choisir dans `.env` ou sur le site) |
| OpenRouter | `openrouter` | openrouter.ai, « Keys » ; un seul compte pour de nombreux modèles | `OPENROUTER_MODEL` (aucun défaut, ex. `mistralai/mistral-large`) |
| Ollama | `ollama` | clé facultative | `OLLAMA_MODEL` |
| vLLM, LM Studio, autre API compatible OpenAI | `openai-compatible` | selon le serveur | `OPENAI_COMPAT_MODEL` |

Sur la page **Fournisseurs**, le bouton **Ajouter un fournisseur** propose les types du tableau ; on choisit un type, on lui donne un nom libre, puis ses réglages (clé, URL pour Ollama ou une API compatible, modèle). On peut ajouter plusieurs fournisseurs du même type (deux serveurs Ollama, deux clés) : le premier porte l'identifiant du type (`ollama`), les suivants `ollama-2`, `ollama-3`… Le premier de l'ordre de repli est le fournisseur par défaut (bouton **Définir par défaut**) ; dans les réglages d'un dépôt, la liste **Fournisseur d'IA** en choisit un autre, avec ou sans repli sur l'ordre du compte. Le modèle se choisit dans une liste déroulante de modèles connus, ou se saisit dans « Autre modèle » ; sur la page du fournisseur, **Récupérer la liste des modèles du fournisseur** interroge son API avec la clé enregistrée. Chaque compte peut aussi :
- **choisir un modèle** par fournisseur (vide = modèle par défaut de `.env`) ;
- **régler l'ordre de repli par défaut** avec les flèches : si le premier échoue (quota, panne), le suivant prend le relais. Sans ordre enregistré, tous les fournisseurs ajoutés, dans l'ordre du tableau ; un fournisseur ajouté ensuite se place en fin d'ordre. Un dépôt peut avoir son propre ordre (page **Dépôts**, champ « Ordre des fournisseurs »), par exemple un modèle local gratuit pour un dépôt personnel et Claude pour un dépôt de travail ;
- **brancher son propre Ollama ou vLLM** : saisir son URL (`https://…/v1`), un jeton (champ clé, envoyé en `Authorization: Bearer`) et au besoin des en-têtes d'authentification en JSON (ex. jeton Cloudflare Access). L'URL doit être **publique et en HTTPS** : localhost, adresses privées (réseau local, Tailscale), lien local et adresses de métadonnées sont refusés, l'adresse est revérifiée à chaque appel et une redirection n'est pas suivie. Le serveur est exposé par un tunnel (Cloudflare Tunnel, Tailscale Funnel, ngrok) ou derrière un reverse proxy avec authentification : voir [TUNNELS.md](TUNNELS.md).

Serveur de modèles de l'instance sur le réseau interne (ex. Ollama joint par Tailscale) : seul l'administrateur du serveur peut viser une adresse privée, par `OLLAMA_BASE_URL` (ex. `http://100.64.0.2:11434/v1`) ou `OPENAI_COMPAT_BASE_URL` dans `.env`, avec au besoin `OLLAMA_EXTRA_HEADERS` / `OPENAI_COMPAT_EXTRA_HEADERS`. Ce serveur ne sert qu'aux dépôts de l'instance et des administrateurs, jamais aux membres.

- Tarifs (facultatifs, pour le suivi des coûts) : `<FOURNISSEUR>_PRICE_INPUT_PER_MTOK` et `<FOURNISSEUR>_PRICE_OUTPUT_PER_MTOK` en USD par million de jetons (`CLAUDE_`, `MISTRAL_`, `GEMINI_`, `OPENAI_`, `OPENROUTER_`, `OPENAI_COMPAT_`). Sans tarif, OpenRouter reprend le coût renvoyé dans sa réponse ; Ollama compte 0 ; les autres affichent un coût inconnu.
- Le mode de revue « agent » reste réservé à Claude : il prend le premier fournisseur Claude de l'ordre qui dispose d'un identifiant ; sinon la revue se fait en mode simple.
- Un modèle local doit avoir un contexte assez long pour le diff et les fichiers liés (32 000 jetons ou plus conseillés) : avec Ollama, réglez `num_ctx` dans un Modelfile ou `OLLAMA_CONTEXT_LENGTH`, sinon le début du prompt est tronqué sans erreur.

### Mise à jour d'une installation qui avait des clés dans `.env`
`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, les autres `*_API_KEY`, `PROVIDER_ORDER` et `ALLOWED_AUTHORS` ne sont plus lus. Au premier démarrage après la mise à jour, leurs valeurs sont copiées en base, une seule fois, comme réglages de l'instance (clés chiffrées, ordre par défaut, auteurs de l'instance) ; une valeur déjà saisie sur le site n'est jamais écrasée. Le journal liste les variables copiées : retirez-les ensuite de `.env`. Une clé retirée plus tard sur le site ne revient pas au redémarrage.

## 7. Démarrer
```bash
docker compose up -d --build
docker compose ps                 # app (healthy) et caddy « Up »
curl https://revuo.example.com/healthz   # {"status":"ok"}
docker compose logs -f app        # Ctrl+C pour quitter
```
Au premier appel, Caddy obtient le certificat HTTPS (quelques secondes). Si le certificat échoue : vérifiez le DNS et que les ports 80/443 sont ouverts (`docker compose logs caddy`).

Si `docker compose up` échoue avec `failed to bind host port 0.0.0.0:80/tcp: address already in use`, un autre programme occupe déjà les ports 80 et 443 : `sudo ss -ltnp | grep -E ':(80|443) '`. Si c'est un serveur web qui publie d'autres sites (nginx, Apache), suivez la variante ci-dessous. Si c'est un nginx ou un Apache installé d'office et inutilisé : `sudo systemctl disable --now nginx apache2`, puis relancez.

### Variante : derrière un nginx existant
Le serveur publie déjà d'autres sites avec nginx (ou Apache, Traefik) : Revuo tourne sans Caddy, n'écoute que sur `127.0.0.1:3000`, et nginx le publie en HTTPS avec un certificat obtenu par certbot, ou avec un certificat d'origine Cloudflare (voir plus bas).
```bash
docker compose down --remove-orphans        # si la variante Caddy a déjà été lancée (rien n'est perdu : même volume)
docker compose -f docker-compose.nginx.yml up -d --build
curl -s http://127.0.0.1:3000/healthz        # {"status":"ok"}

sudo cp nginx/revuo.conf /etc/nginx/sites-available/revuo
sudo nano /etc/nginx/sites-available/revuo   # remplacez revuo.example.com
sudo ln -s /etc/nginx/sites-available/revuo /etc/nginx/sites-enabled/revuo
sudo nginx -t && sudo systemctl reload nginx
sudo apt -y install certbot python3-certbot-nginx
sudo certbot --nginx -d revuo.example.com    # certificat, bloc 443 et redirection HTTP → HTTPS
curl https://revuo.example.com/healthz
```
- `DOMAIN` reste requis dans `.env` (le fichier de base le vérifie), `PUBLIC_URL` doit être l'adresse HTTPS publique.
- `client_max_body_size 10m` de l'exemple est nécessaire : nginx refuse par défaut les requêtes de plus de 1 Mo, et un gros webhook GitHub serait rejeté (413).
- Ajoutez dans le bloc 443 créé par certbot les en-têtes de sécurité indiqués en commentaire dans `nginx/revuo.conf` (Caddy les pose dans la variante par défaut).
- L'adresse du visiteur passe par `X-Forwarded-For` ; l'app fait confiance aux proxys locaux et privés (`TRUST_PROXY`, défaut `loopback,uniquelocal`), ce qui couvre nginx sur l'hôte. Le site décide HTTPS et cookies `Secure` d'après `PUBLIC_URL`, pas d'après `X-Forwarded-Proto`.
- Derrière Cloudflare en mode proxy, rétablissez dans nginx l'adresse du visiteur (`real_ip_header CF-Connecting-IP` et `set_real_ip_from` pour chaque plage de Cloudflare, voir la fin de `nginx/revuo.conf`) et réglez SSL en Full (strict).
- Dans toute la suite, remplacez `docker compose …` par `docker compose -f docker-compose.nginx.yml …` (logs, mise à jour, `exec`). `./backup.sh` fonctionne tel quel s'il est lancé avec `COMPOSE_FILE=docker-compose.nginx.yml ./backup.sh`.

#### Avec Cloudflare et un certificat d'origine (sans certbot)
Si le domaine passe par Cloudflare en nuage orange, nginx peut présenter un **certificat d'origine Cloudflare** au lieu d'un certificat Let's Encrypt : certbot devient inutile. `nginx/revuo-cloudflare.conf` contient le bloc 80 (redirection vers HTTPS), le bloc 443 avec ce certificat, les en-têtes de sécurité, `client_max_body_size` et l'adresse réelle du visiteur.
1. Cloudflare, **SSL/TLS > Origin Server > Create Certificate** : clé RSA ou ECC, noms `revuo.example.com` (et `*.revuo.example.com` si besoin), durée au choix. Copiez le certificat et la clé sur le serveur :
   ```bash
   sudo mkdir -p /etc/ssl/cloudflare
   sudo nano /etc/ssl/cloudflare/revuo.example.com.pem   # « Origin Certificate »
   sudo nano /etc/ssl/cloudflare/revuo.example.com.key   # « Private Key » (affichée une seule fois)
   sudo chmod 600 /etc/ssl/cloudflare/revuo.example.com.key
   ```
2. **SSL/TLS > Overview : Full (strict)**. Le certificat d'origine n'est reconnu que par Cloudflare : laissez le nuage orange actif, sinon les navigateurs refusent le site.
3. Publication :
   ```bash
   sudo cp nginx/revuo-cloudflare.conf /etc/nginx/sites-available/revuo
   sudo nano /etc/nginx/sites-available/revuo   # remplacez revuo.example.com (server_name et chemins des fichiers)
   sudo ln -s /etc/nginx/sites-available/revuo /etc/nginx/sites-enabled/revuo
   sudo nginx -t && sudo systemctl reload nginx
   curl https://revuo.example.com/healthz       # {"status":"ok"}
   ```
- **Adresse réelle du visiteur.** Cloudflare la transmet dans `CF-Connecting-IP`. L'exemple la fait reprendre par nginx (`real_ip_header CF-Connecting-IP` et un `set_real_ip_from` par plage de Cloudflare, liste sur https://www.cloudflare.com/ips/ à recopier quand elle change), puis la passe à l'app dans `X-Forwarded-For`. L'app s'en sert pour limiter les tentatives de connexion (OAuth, 2FA) par visiteur et pour ses journaux ; sans ce réglage, tous les visiteurs auraient l'adresse d'un relais Cloudflare et se partageraient la même limite.
- L'exemple remplace `X-Forwarded-For` au lieu de l'allonger : un en-tête inventé par le client n'atteint jamais l'app.
- L'exemple utilise `http2 on;` (nginx 1.25.1 ou plus récent). Si `nginx -t` refuse cette ligne (nginx 1.24 d'Ubuntu 24.04), remplacez-la par `listen 443 ssl http2;` et `listen [::]:443 ssl http2;` ; à l'inverse, cette ancienne forme donne sur un nginx récent l'avertissement « the "listen ... http2" directive is deprecated », sans gravité.
- **Erreur 525 (SSL handshake failed).** Cloudflare n'arrive pas à négocier TLS avec nginx. Pour voir la cause, ajoutez `error_log /var/log/nginx/revuo-error.log info;` dans le bloc 443, rechargez, rechargez la page, puis `sudo tail /var/log/nginx/revuo-error.log`.
  - Si le journal montre `SSL_do_handshake() failed ... bad cipher` (vu avec nginx 1.28 et OpenSSL 3.5) : OpenSSL 3.5 préfère l'échange de clés post-quantique X25519MLKEM768. La négociation avec Cloudflare passe alors par une seconde tentative (HelloRetryRequest), et nginx rejette cette seconde tentative.
  - Correctif : ajoutez `ssl_ecdh_curve X25519:prime256v1:secp384r1;` dans le bloc `http { }` de `/etc/nginx/nginx.conf`, à côté de `ssl_protocols`. Puis lancez `sudo nginx -t && sudo systemctl restart nginx`.
  - La placer dans le bloc `server` de Revuo ne suffit pas quand d'autres sites partagent le port 443 : la poignée de main suit les réglages du serveur par défaut de ce port.
  - Une fois le problème réglé, retirez la ligne `error_log … info`.
- **N'ajoutez pas `Referrer-Policy`** dans nginx (ni ailleurs) : l'app envoie déjà `same-origin`, et un second en-tête `no-referrer` l'emporte. Le navigateur envoie alors `Origin: null` sur chaque formulaire, et l'app les refuse tous avec « Jeton CSRF invalide ».
- **Défis anti-bot.** Si `curl https://revuo.example.com/healthz` renvoie une page « Just a moment... » au lieu de `{"status":"ok"}`, Cloudflare impose un défi JavaScript. GitHub ne sait pas le résoudre : les webhooks seraient perdus et aucune revue ne partirait. À régler dans Cloudflare :
  - **Security > Bots** : désactivez **Bot Fight Mode**. Sur l'offre gratuite, une règle ne peut pas l'exclure pour un chemin ; c'est tout ou rien pour le domaine.
  - **Security > WAF > Custom rules** : créez une règle, action **Skip**, cochez tout ce qui est proposé (règles personnalisées restantes, limitation de débit, règles gérées, Security Level, Browser Integrity Check…), expression `(http.request.uri.path eq "/webhooks/github") or (http.request.uri.path eq "/healthz")`. Placez-la en premier.
  - Le mode **I'm Under Attack** et un **Security Level** élevé défient aussi les visiteurs ; la règle Skip ci-dessus en exempte les webhooks.
  - Le webhook reste protégé : l'app refuse (401) toute requête sans la bonne signature HMAC, calculée avec le secret créé avec l'app GitHub.
  - Vérification : relancez `curl` sur `/healthz`, puis dans l'app GitHub, **Advanced > Recent Deliveries**, **Redeliver** une livraison : la réponse doit être 2xx, pas 403 ni 503.
- Option : **Authenticated Origin Pulls** (Cloudflare présente un certificat client) pour refuser tout accès direct qui contourne Cloudflare ; ou réservez les ports 80/443 aux plages de Cloudflare dans le pare-feu.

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
2. Première connexion : scannez le QR code avec une application TOTP (Aegis, 2FAS, 1Password…) et saisissez le code. **Notez ou téléchargez les 10 codes de secours** (bouton « Télécharger », fichier `revuo-codes-secours.txt`) : ils ne sont affichés qu'une fois.
3. Page **Fournisseurs** : clés d'IA (jamais réaffichées), modèles, ordre de repli par défaut, URL de votre propre Ollama ou vLLM. Un administrateur gère ceux de l'instance ; un membre gère les siens (voir ci-dessous).
4. Page **Dépôts** : auteurs autorisés par défaut pour vos dépôts (par défaut : vous seul), auteurs des dépôts de l'instance (administrateurs), puis réglages propres à chaque dépôt (activer ou non, auteurs autorisés, branches, langue, consignes, publication, ordre des fournisseurs). Un champ vide reprend la valeur par défaut.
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
3. Dans **Fournisseurs**, elle colle ses propres identifiants : jeton `claude setup-token` de son abonnement Claude, clé API d'un fournisseur, ou URL publique de son propre Ollama ou vLLM avec son jeton. Elle choisit ses modèles et son ordre de repli. Le serveur de modèles interne de l'instance (URL de `.env`) reste réservé aux administrateurs.
4. Dans **Dépôts**, elle règle les auteurs dont les PR sont relues (par défaut : elle seule).
5. Dans **Partages**, tout compte peut partager ses identifiants avec des comptes choisis, avec une limite mensuelle en nombre d'appels et en coût estimé ; chacun peut aussi se fixer une limite. Les identifiants partagés sont essayés après les siens.

Chaque compte ne voit que ses dépôts, son historique et ses coûts ; les administrateurs voient tout et utilisent les identifiants de l'instance.

**Mise à jour d'une installation antérieure aux comptes** : les comptes de `WEB_ALLOWED_LOGINS` restent administrateurs tant que `ADMIN_LOGINS` est vide ; `ALLOWED_AUTHORS` et les clés de `.env` sont copiés en base comme réglages de l'instance (voir « Mise à jour d'une installation qui avait des clés dans `.env` »). Les installations existantes sont rattachées au compte du même nom (sinon à l'instance) à leur premier événement ou au premier affichage de la page Dépôts.

## 10. Vérifier de bout en bout
1. Dans un dépôt où l'app est installée, ouvrez une PR de test avec une modification de code.
2. Dans les 1 à 3 minutes, l'app publie une revue (résumé, commentaires de ligne). Suivez avec `docker compose logs -f app` : « revue publiée ».
3. Poussez un nouveau commit : revue incrémentale.
4. Commentez `@revuo` ou `@revuo review` (relance une revue, même sur un commit déjà relu) ou `@revuo explique ce changement` (réponse). Remplacez `revuo` par le nom (slug) de votre app GitHub. Une revue se relance aussi depuis le site : page de la revue dans l'historique, bouton « Relancer la revue ».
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
| Aucune revue, log « PR ignorée » (auteur) | Ajoutez le login aux auteurs autorisés (page **Dépôts** : les vôtres, ou ceux de l'instance pour un dépôt rattaché à aucun compte) |
| Revue en échec « aucun identifiant d'IA utilisable pour ce compte » | Le propriétaire du dépôt doit enregistrer une clé (page **Fournisseurs**), ou ses limites du mois sont atteintes (page **Partages**) |
| Log « Aucun fournisseur d'IA configuré pour l'instance » | Enregistrez une clé (et le modèle s'il en faut) sur la page **Fournisseurs** ; vérifiez que l'ordre par défaut la contient |
| Log « variables de .env copiées en base » ou « ignorées » | Mise à jour : les valeurs sont désormais en base, retirez ces variables de `.env` |
| « Configuration invalide : PROVIDER_ORDER… identifiant inconnu » | Ancienne variable mal orthographiée : corrigez-la pour qu'elle soit copiée, ou retirez-la et réglez l'ordre sur le site |
| Revue en échec « [ollama] injoignable (EADDRNOTPUBLIC) » | L'URL saisie sur le site pointe vers une adresse privée ou locale : exposez le serveur par un tunnel ou un reverse proxy public en HTTPS |
| Revue en échec « [ollama] injoignable (…) » | Le serveur local ou le tunnel est coupé, ou `OLLAMA_BASE_URL` est faux : [TUNNELS.md](TUNNELS.md), section Dépannage |
| Revue échoue avec le jeton d'abonnement | Jeton expiré ou quota atteint : régénérez-le ou ajoutez la clé API en repli |
| Connexion au site : « Ce compte GitHub n'est pas autorisé » | Ajoutez le login dans `ADMIN_LOGINS` ou `WEB_ALLOWED_LOGINS`, ou passez `SIGNUP_MODE` à `approval`, puis `docker compose up -d` |
| Connexion au site : « Compte en attente » | Un administrateur valide le compte dans **Comptes** |
| GitHub affiche « redirect_uri is not associated » | Ajoutez la Callback URL de l'étape 8 dans les réglages de l'app |
| Second facteur perdu | `docker compose exec app node dist/cli/reset-mfa.js VOTRE_LOGIN` |
| Pas de HTTPS | DNS non propagé, ports 80/443 fermés, ou Cloudflare en mode proxy sans SSL Full (strict) |
| Caddy : `lookup … on 127.0.0.53:53: connection refused` | Les conteneurs ne résolvent pas les noms : clé `dns` de `/etc/docker/daemon.json` (étape 4) |
| `address already in use` sur le port 80 ou 443 | Un nginx ou Apache occupe les ports : variante « derrière un nginx existant » (étape 7), ou désactivez-le |
| Boucle de redirections (`ERR_TOO_MANY_REDIRECTS`) | Cloudflare en SSL « Flexible » : passez en Full (strict) |
| « Jeton CSRF invalide » en validant un formulaire (2FA, réglages) | Un proxy ajoute `Referrer-Policy: no-referrer` : le navigateur envoie alors `Origin: null` et l'app refuse. Retirez cet en-tête de nginx ou Caddy ; l'app pose déjà `same-origin` |
| Webhook GitHub en 413 | nginx : `client_max_body_size 10m` manquant |
| Cloudflare 525, `bad cipher` dans le journal de nginx | `ssl_ecdh_curve X25519:prime256v1:secp384r1;` dans le bloc `http` de `nginx.conf` (variante nginx, « Erreur 525 ») |
| Page « Just a moment... » au lieu de `{"status":"ok"}` | Défi anti-bot de Cloudflare : Bot Fight Mode coupé et règle WAF Skip (variante nginx, « Défis anti-bot ») |

## Sécurité
- Aucun secret dans les dépôts surveillés : tout est dans `deploy/.env` (droits 600) et la base chiffrée (AES-256-GCM).
- Site : connexion GitHub réservée aux comptes de `.env` et aux comptes validés (`SIGNUP_MODE`), second facteur obligatoire (TOTP ou passkey), sessions de `SESSION_TTL_HOURS` heures (12 par défaut) dont seule l'empreinte est en base, jetons CSRF, limitation des tentatives (20 par IP et 10 par compte par quart d'heure ; l'adresse client n'est lue dans `X-Forwarded-For` qu'à travers les proxys listés dans `TRUST_PROXY`, par défaut adresses locales et privées : si un autre proxy public précède Caddy, ajoutez son adresse), CSP stricte.
- La toute première inscription TOTP se fait juste après la connexion GitHub : faites-la vous-même dès l'installation, sinon quiconque prendrait votre compte GitHub pourrait inscrire son propre facteur.
- Le contenu des PR est traité comme une donnée non fiable par le prompt. En mode simple, le modèle n'a accès à aucun outil. En mode agent, il n'a que trois outils de lecture du dépôt relu (`list_files`, `read_file`, `search`, bornés en volume et en temps) ; les outils intégrés du SDK (shell, écriture, web) sont désactivés (`tools: []`, à confirmer au premier essai réel, voir `docs/GAPS.md`).
- Ne relisez que des auteurs de confiance : les auteurs autorisés (page **Dépôts**) existent pour cela.
- URL de serveur de modèles saisies sur le site : HTTPS et adresse publique seulement, revérifiée à la connexion (protection contre un DNS qui change de réponse), sans suivre de redirection. Seules `OLLAMA_BASE_URL` et `OPENAI_COMPAT_BASE_URL` de `.env`, fixées par l'administrateur du serveur, peuvent viser le réseau interne.
- Un compte validé fait appeler l'IA avec ses propres identifiants : en mode `open`, n'importe quel compte GitHub peut s'inscrire et installer l'app. Préférez `approval` sur une instance publique.
