# 011 — macOS : Mac mini loué, CI et tests pilotés en SSH, VM tart

_Date : 2026-12-13 — Statut : **reporté** ; initialement proposé (environnement de test, § 11) Reporté par Ben le 2026-12-13 : Mac et compte Apple Developer, « on verra plus tard »._

## Contexte
La licence d'Apple n'autorise la virtualisation de macOS que sur du matériel Apple. L'extension File
Provider se construit avec Xcode, se signe (Developer ID) et se notarise uniquement sur macOS.

## Options
1. Mac mini M4 loué (Scaleway, environ 149 € HT par mois, minimum 24 h).
2. Mac mini M4 acheté (environ 700 €), au bureau ou chez Ben.
3. Mac personnel de Ben (tests manuels uniquement).
4. Machines macOS de la CI seulement (build et signature, sans tests graphiques).

## Décision proposée
Option 1 pour démarrer (à convertir en option 2 si le projet dure). Le Mac sert d'exécuteur de CI
(build, signature, notarisation), de machine de test pilotée par Claude Code en SSH avec des VM
macOS jetables (`tart`, au plus deux), et de poste de test de Ben par Partage d'écran dans un tunnel SSH.

## Conséquences
- Apple Developer Program nécessaire (99 USD par an), de préférence au nom de Linagora.
- L'activation de l'extension dans les Réglages peut rester manuelle (à vérifier dans une image `tart`).
