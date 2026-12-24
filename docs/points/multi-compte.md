# Point d'étape — chantier « multi-compte »

_Fichier de décisions entre Ben et la session du chantier « multi-compte » (créé le 2026-12-24). Ben répond directement dans ce fichier, sur les lignes « Réponse » (« ok » valide la recommandation). Règles de format : listes à puces (pas de tableaux), aucun retour à la ligne à l'intérieur d'un paragraphe ou d'une puce, une section numérotée par passage._

## 1. Objet du chantier

- Plusieurs comptes Twake sur un même poste (personnel et professionnel, plusieurs espaces), chacun avec son dossier Twake Drive, son service et sa base, ses jetons dans le coffre du système et la connexion automatique à ses applications.
- Spécification : `specs/multi-compte.md` ; décision structurante : ADR 034 (`decisions/034-plusieurs-comptes-un-service-par-compte.md`, proposé).
- Linux et application d'abord ; Windows décrit dans l'ADR 034 pour le chantier `windows` (qui possède `twake-vfs-windows` et la VM).
- Tests : unitaires, `bin/e2e app` et `app-real` avec deux comptes, sur deux espaces dédiés `perso` et `pro` (`bin/stack reset multi`).
- Note d'organisation : Paseo a ouvert cette session dans `~/.paseo/worktrees/15cyfvc6/holy-lamprey`, déjà sur la branche `stream/multi-compte` ; `bin/stream new` aurait échoué (branche existante). Je travaille dans ce worktree ; `~/dev/twake-desktop-wt/multi-compte` est un lien vers lui pour que `bin/stream pr|merge` fonctionnent.

## 2. Ce qui a été fait

- 2026-12-24 : lecture de l'existant (compte, coffre, service, fenêtres d'applications, éditeur, lanceur) ; spécification v0.1, ADR 034 proposé, questions ci-dessous. Jeu de test `multi` ajouté à `bin/stack` (espaces `perso` et `pro`). Aucun code de l'application ni du service avant vos réponses.

## 3. Questions pour Ben

- **Q1 — Modèle** : un service (`twake-sync`) par compte, ou un service unique qui gère tous les comptes ?
  - *Recommandation* : un service par compte. Le binaire sait déjà tourner avec ses propres dossiers ; un compte bloqué ou planté n'emporte pas les autres ; environ 30 Mo de mémoire par service au repos. Un service multi-comptes demanderait de réécrire l'API, le temps réel et le montage.
  - <u>**Réponse**</u> :
- **Q2 — Identifiant et emplacements** : identifiant = hôte de l'espace (`ben.twake.app`) ; données `~/.local/share/twake-desktop/accounts/<id>/`, cache `~/.cache/twake-desktop/accounts/<id>/` ; le compte d'une installation existante garde ses chemins actuels (rien n'est déplacé), seule son unité systemd change de nom (`twake-sync@<id>.service`).
  - *Recommandation* : oui tel quel.
  - <u>**Réponse**</u> :
- **Q3 — Dossier et libellé** : le premier compte garde `~/Twake Drive` ; les suivants `~/Twake Drive - <libellé>` (comme « OneDrive - Linagora »). Le libellé (« Perso », « Linagora ») est proposé par l'assistant à partir de l'adresse de l'espace, modifiable ; il sert partout où il faut distinguer les comptes (menu, panneau, titres de fenêtres, lanceur). Avec un seul compte, aucun libellé n'apparaît.
  - *Recommandation* : oui. Variante possible : renommer aussi `~/Twake Drive` en `~/Twake Drive - <libellé>` dès le second compte ; je la déconseille (déplacer un dossier monté casse les raccourcis, favoris du gestionnaire de fichiers et documents récents).
  - <u>**Réponse**</u> :
- **Q4 — Coffre** : un élément par compte (Linux : trouvé par l'attribut `instance` déjà écrit, donc les éléments existants conviennent ; Windows : `twake-desktop-ng/account/<id>`) ; `account save` ne supprime plus les éléments des autres espaces ; sans `--instance`, le service refuse de choisir quand il y a plusieurs comptes. Cette PR (code du coffre) attendra votre relecture.
  - *Recommandation* : oui.
  - <u>**Réponse**</u> :
- **Q5 — Ajout et retrait** : « Ajouter un compte… » (menu, panneau, Préférences › Comptes) ouvre l'assistant sans la présentation ni les vérifications ; la page de connexion s'ouvre dans la partition vide du nouveau compte. « Retirer ce compte » = la déconnexion actuelle pour ce compte seul, plus la suppression de sa base, de son cache et de son dossier (vide) ; si des modifications attendent l'envoi, confirmation avec « Attendre l'envoi » par défaut.
  - *Recommandation* : oui. À noter : la déconnexion actuelle ne prévient pas des envois en attente ; je l'ajoute aussi pour le cas d'un seul compte.
  - <u>**Réponse**</u> :
- **Q6 — Barre système et panneau** : une seule icône (état le plus important de tous les comptes) ; menu Linux : un bloc par compte (libellé et état, Ouvrir le dossier, Ouvrir Twake, Pause / Reprendre) puis les entrées communes ; panneau : rangée de comptes en haut, « Tous » par défaut, activité fusionnée avec le libellé du compte sur chaque ligne.
  - *Recommandation* : oui. Alternative écartée : une icône par compte (encombre la barre, deux menus presque identiques).
  - <u>**Réponse**</u> :
- **Q7 — Lanceur** : recherche dans tous les comptes en même temps (local et serveur), résultats fusionnés et étiquetés ; applications de chaque compte (« Drive — Perso ») ; un raccourci, un historique.
  - *Recommandation* : oui.
  - <u>**Réponse**</u> :
- **Q8 — Préférences** : onglet « Comptes » (liste, ajouter, retirer ; par compte : libellé, dossier, mode hors ligne, cache, réautorisation). Communs : démarrage avec la session, débit (même limite pour chaque service), réseau, proxy, réseau facturé, édition collaborative, mises à jour, journaux, lanceur.
  - *Recommandation* : oui. Question annexe : la limite de débit doit-elle être partagée entre les comptes (somme plafonnée) ? Je propose « non » pour l'instant (chaque service reçoit la limite), c'est rare d'en avoir besoin.
  - <u>**Réponse**</u> :
- **Q9 — Fenêtres d'applications** : une partition par compte (`persist:twake-apps` gardée pour le compte existant, ses cookies et ses copies hors ligne restent ; `persist:twake-apps-<id>` pour les autres), une fenêtre par application et par compte, titre « Twake Drive — Perso ». Au démarrage par l'utilisateur, l'Accueil du compte principal (le premier, ordre modifiable).
  - *Recommandation* : oui.
  - <u>**Réponse**</u> :
- **Q10 — Éditeur Office** : le compte d'un document = celui du dossier Twake Drive qui le contient ; depuis une fenêtre Drive, celui de la fenêtre. Partition de l'éditeur commune (elle ne porte aucune session web).
  - *Recommandation* : oui.
  - <u>**Réponse**</u> :
- **Q11 — Passage d'une installation existante** : au premier démarrage de la nouvelle version, le compte devient le premier de la liste, `twake-sync.service` est désactivé et `twake-sync@<id>.service` activé, sans nouvelle synchronisation ni nouvelle autorisation. Le paquet livre encore `twake-sync.service` une version.
  - *Recommandation* : oui.
  - <u>**Réponse**</u> :
- **Q12 — Ordre des PR** : (1) cœur : `--instance` et coffre par compte (relue par vous) ; (2) application : liste des comptes, services par compte, barre système, panneau, préférences, assistant ; (3) fenêtres d'applications et éditeur ; (4) lanceur et Nautilus. Je fusionne moi-même (2) à (4) quand la CI et mes tests sont verts ; (2) dépend de (1), je la prépare pendant votre relecture.
  - *Recommandation* : oui.
  - <u>**Réponse**</u> :
