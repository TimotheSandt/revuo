# Plan par jalons

Branche par jalon : `milestone/<nom>`, PR vers `dev` à la fin.

1. **M1 `milestone/m1-serveur-app`** : serveur, app GitHub, revue Claude (clé API et abonnement), doc d'installation. IDs : SRV-*, SEC-01, GH-*, REV-*, PRV-01..03, DOC-01.
2. **M2 `milestone/m2-site`** : site de configuration, auth, 2FA, historique, coûts. IDs : WEB-*.
3. **M3 `milestone/m3-fournisseurs`** : Mistral, Gemini, OpenRouter/OpenAI, Ollama/vLLM, tunnels, repli par dépôt. IDs : PRV-04..08, DOC-02.
4. **M4 `milestone/m4-comptes`** : comptes par utilisateur. Inscription par GitHub validée ou non par un administrateur (`SIGNUP_MODE`), dépôts rattachés à un compte, identifiants d'IA propres à chaque compte, partage d'identifiants vers des comptes choisis avec limites mensuelles, auteurs autorisés gérés sur le site. IDs : USR-*. Branche partie du travail du jalon 3, puis `dev` intégrée après la fusion du jalon 3 (PR #30).
5. **M5 `milestone/m5-externes`** : dépôts externes par polling, envoi par mail. IDs : EXT-*, MAIL-*. Placé après M4 : un dépôt externe appartient à un compte.

Fin de jalon : notes de version, vérification depuis un clone propre, PR `dev` → `main` préparée, l'utilisateur fusionne.
