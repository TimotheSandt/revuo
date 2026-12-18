# Estimation de l'impact carbone (WEB-16)

Revuo affiche, à côté du coût, une estimation des émissions de gaz à effet de serre de chaque appel au modèle, en grammes d'équivalent CO₂ (g CO₂e). On la retrouve dans l'historique, sur la page d'une revue (avec l'énergie en Wh), sur le tableau de bord (total sur 30 jours) et sur la page « Coûts et usage » (par fournisseur, par dépôt et par mois).

C'est un **ordre de grandeur, pas une mesure**. Les fournisseurs fermés (Anthropic, OpenAI, Google, Mistral pour ses modèles fermés) ne publient ni la taille de leurs modèles, ni leur matériel, ni la charge de leurs serveurs. Les estimations publiées pour une même requête varient d'un facteur 10 à 50 selon la méthode (voir « Comparaison » plus bas). Il faut lire le chiffre comme « quelques grammes » ou « quelques centaines de grammes », pas au gramme près.

Code : [`src/review/carbon.ts`](../src/review/carbon.ts). Le calcul se fait à l'affichage, d'après le modèle et les jetons enregistrés avec chaque revue : les revues antérieures à WEB-16 sont estimées aussi, et un changement de facteur s'applique à tout l'historique.

## Formule

```
énergie (Wh) = PUE × surcoût serveur × P × (jetons d'entrée × e_in + jetons de sortie × e_out)
émissions (g CO₂e) = énergie (kWh) × intensité carbone de l'électricité
```

`P` est le nombre de paramètres **actifs** du modèle, en milliards (pour un mélange d'experts, seuls les experts utilisés pour un jeton comptent).

| Facteur | Valeur | Origine |
|---|---|---|
| Calcul par jeton | 2 × P × 10⁹ opérations | Règle usuelle pour un transformeur (une multiplication et une addition par paramètre). |
| GPU de référence | NVIDIA H100 SXM : 989 TFLOPS (BF16, dense), 700 W | [Fiche technique NVIDIA H100](https://www.nvidia.com/en-us/data-center/h100/). Même GPU de référence qu'EcoLogits. |
| Utilisation du GPU, entrée (prefill) | 50 % | Hypothèse : le traitement du prompt est limité par le calcul, et bien parallélisé. |
| Utilisation du GPU, sortie (décodage) | 10 % | Hypothèse : la génération est limitée par la mémoire. Avec ce taux, un modèle dense de 100 Md de paramètres donne 3,93 × 10⁻⁴ Wh par jeton de sortie, à 1 % de la valeur d'EcoLogits pour ce modèle servi sur 4 H100 avec des lots de 64 requêtes (3,905 × 10⁻⁴). Le test `tests/carbon.test.ts` vérifie cet écart relatif. |
| e_in | 7,9 × 10⁻⁷ Wh par jeton et par milliard de paramètres actifs | Déduit des trois lignes précédentes. |
| e_out | 3,9 × 10⁻⁶ Wh par jeton et par milliard de paramètres actifs | Idem. |
| Surcoût serveur | × 1,21 | Part du serveur hors GPU (processeurs, mémoire, réseau) : 1,2 kW pour 8 GPU, d'après l'instance de référence d'EcoLogits (AWS p5.48xlarge). |
| PUE du centre de données | 1,2 | Valeur par défaut d'EcoLogits ; les fournisseurs annoncent 1,09 à 1,20 ([méthode EcoLogits](https://ecologits.ai/latest/methodology/llm_inference/)). |
| Intensité carbone | 458 g CO₂e/kWh | Moyenne mondiale de l'électricité en 2025, [Ember, Global Electricity Review 2026](https://ember-energy.org/latest-insights/global-electricity-review-2026/major-countries-and-regions). Les centres de données des fournisseurs ne sont pas connus ; la moyenne mondiale évite de favoriser une région. |

## Taille des modèles

Ordre de recherche, dans `modelProfile` :

1. **Modèles ouverts courants**, taille publiée par l'éditeur : gpt-oss-20b (3,6 Md actifs), gpt-oss-120b (5,1), Qwen3-Coder 480B-A35B (35), Qwen3-Coder 30B-A3B (3,3), Mistral Large 3 (41), Mistral Small et Devstral Small (24), Codestral (22).
2. **Taille lue dans le nom** : `…-A22B` (paramètres actifs d'un mélange d'experts), sinon `…:32b`, `…-70b`.
3. **Classe estimée** pour les modèles fermés, d'après les mots du nom :

| Classe | Paramètres actifs supposés | Mots reconnus |
|---|---|---|
| Petit | 10 Md | haiku, mini, nano, lite, small, tiny |
| Moyen | 40 Md | sonnet, flash, medium ; aussi tout modèle inconnu |
| Grand | 100 Md | opus, fable, pro, large, gpt, codex, o1/o3…, claude, gemini, grok, deepseek |

Ces classes sont des hypothèses. Pour comparaison, EcoLogits estime 200 à 600 Md de paramètres actifs pour Claude 3 Opus et 176 à 528 Md pour GPT-4 ([modèles propriétaires, EcoLogits](https://ecologits.ai/latest/methodology/proprietary_models/)), mais les modèles récents sont réputés plus économes. Le chiffre retenu est affiché en info-bulle et sur la page d'une revue (« grand modèle (classe estimée) »).

## Ordre de grandeur

Une revue d'un grand modèle qui lit 100 000 jetons et en écrit 2 000 : environ 13 Wh, soit environ 6 g CO₂e. La même revue avec un petit modèle : environ 0,6 g CO₂e.

## Comparaison avec d'autres estimations

- **Google** annonce 0,24 Wh et 0,03 g CO₂e pour le prompt texte médian de Gemini (mai 2025), avec son propre mix électrique, bien moins carboné que la moyenne mondiale ([Google Cloud, août 2025](https://cloud.google.com/blog/products/infrastructure/measuring-the-environmental-impact-of-ai-inference)). Un prompt médian est bien plus court qu'une revue de code.
- **EcoLogits** ne compte que les jetons de sortie : pour une revue, qui lit beaucoup et écrit peu, il donne un chiffre plus bas. Revuo compte aussi l'entrée, car une revue lit souvent des dizaines de milliers de jetons.
- **Vartziotis et al., 2026** ([arXiv 2611.20873](https://arxiv.org/abs/2611.20873)) estiment, pour une requête d'agent de programmation de 154 000 jetons de contexte sur Claude Sonnet, 0,71 Wh avec EcoLogits contre 11,5 Wh avec leur modèle qui compte la lecture du contexte. Revuo se place dans ce second ordre de grandeur.

## Ce qui n'est pas compté

- La **fabrication** du matériel (énergie grise), que EcoLogits ajoute ; elle pèse généralement moins que l'usage.
- L'**eau** consommée par le refroidissement.
- Le **cache de prompt** : en mode agent, les jetons relus depuis le cache sont comptés comme des jetons d'entrée ordinaires, ce qui surestime le traitement du prompt.
- Les **essais en échec avant un repli réussi**, déjà absents des coûts.
- Un **modèle local** (Ollama, API compatible) est estimé comme s'il tournait sur un H100 dans un centre de données moyen : votre carte graphique et votre électricité réelles peuvent donner un chiffre très différent (en France, l'électricité émet environ dix fois moins que la moyenne mondiale).
