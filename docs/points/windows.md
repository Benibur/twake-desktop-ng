# Point d'étape — chantier « windows »

_Fichier de décisions entre Ben et la session du chantier « windows » (créé le 2026-12-24). Ben répond directement dans ce fichier, sur les lignes « Réponse » (« ok » valide la recommandation). Règles de format : listes à puces (pas de tableaux), aucun retour à la ligne à l'intérieur d'un paragraphe ou d'une puce, une section numérotée par passage._

## 1. Objet du chantier

- Amener le service Windows (`core/crates/twake-vfs-windows`, binaire `twake-vfs.exe`) à la parité avec le service Linux (`twake-sync`), dans cet ordre :
- (1) drives partagés : un flux par drive, lecture seule, drive injoignable, drives imbriqués avec raccourcis `.lnk` (ADR 019, 021, 027 ; `analyses/adr-cozy-desktop-drives-partages.md`) ;
- (2) éviction automatique du cache ;
- (3) résolution des conflits « la mienne » et « celle du serveur », vérifiée dans la VM ;
- (4) rejeu des cas limites `tests/core/edge.py` contre le VFS Windows (catalogue des tests, § 6 point 3) ;
- (5) README du service à jour (§ « Limites connues »).
- Contraintes : seuils de `environnement/mesures-performances.md` ; pas de multi-compte (chantier parallèle) ; changements de `twake-core` petits et dans des PR séparées.

## 2. Ce qui a été fait

- **PR #17 (fusionnée)** : la découverte des partages (`discover_shares`, `refresh_links`) passe telle quelle de `twake-sync` à `twake_core::discover`, pour que le service Windows s'en serve. Aucun changement de comportement (`bin/test fast` et `core-drives` verts).
- **Drives partagés sous Windows** (en cours, branche `stream/windows`) :
  - découverte des partages au démarrage, toutes les minutes, au retour du réseau et sur un événement temps réel `io.cozy.sharings` ; un flux par drive (sauf les drives imbriqués, lus avec leur endroit englobant) ; téléchargements par la route du drive ;
  - drive injoignable : les autres flux continuent, le drive est nommé dans le statut (`drives_unavailable`, état `warning`), réessai avec délai croissant ;
  - lecture seule : attribut « lecture seule » sur les fichiers (les éditeurs ouvrent en lecture seule), suppressions, renommages et déplacements refusés par les rappels Cloud Files (« L'accès au fichier cloud est refusé ») ; ce que Cloud Files ne peut pas refuser (création, écriture forcée) part dans « Récupérés/<drive> » et l'élément revient à la version du serveur ; attribut posé ou retiré quand les droits changent ;
  - « Drives partagés » et les racines de drives : non supprimables, non renommables, rien ne peut y être ajouté (laissé sur le poste, jamais envoyé, activité `local_refused`) ;
  - drives imbriqués : raccourci `.lnk` dans « Drives partagés » vers le dossier du drive dans son endroit englobant, recréé s'il disparaît, retiré quand le lien disparaît ;
  - API locale : `drives.refused`, `drives.refused.send`, `drives.refused.cancel`, `drives.links`, `sharings.list`, `sharings.get`, `mirror.status`, et `refused_ops` / `drives_refused` dans `status`.
- **Vérifié dans la VM** (service de test à côté de l'application installée, compte `winedge`, 10 drives de `winedge2`) : arborescence, noms en double (« Projet (2) »), deux raccourcis `.lnk` (drive dans un drive, drive dans un dossier partagé) avec la bonne cible ; drive passé en lecture seule : attribut posé, suppression, renommage, sortie du drive et renommage d'une racine refusés ; création et écriture forcée rangées dans « Récupérés/Drive Lecture » et envoyées ; drive repassé en écriture : attribut retiré.
- **Outils** : `tests/windows/svc.sh` (service de test dans la VM : dossier de données, racine `Twake Test` et compte à lui, sans toucher à l'application installée ni à `winui`) ; espaces `winedge` / `winedge2` (`bin/stack reset winedge`) ; `tests/core/edge_drives.py` prend le compte membre en paramètre (`EDGE_MEMBER`).

## 3. Questions pour Ben

- **Q1** — Lecture seule sous Windows : Cloud Files sait refuser une suppression ou un renommage, pas une création ni l'écriture d'un fichier déjà sur le poste (l'analyse des drives partagés le signalait). J'ai choisi : attribut « lecture seule » sur les fichiers (Word, le Bloc-notes… ouvrent alors en lecture seule), refus des suppressions et renommages, et pour ce qui passe quand même (création, écriture après `attrib -R`) : contenu rangé aussitôt dans « Récupérés/<drive> » (envoyé dans ton Drive, comme ADR 021 / P35), l'élément revient à la version du serveur. Sous Linux, ces écritures sont refusées sur le moment (`EACCES`).
  - *Recommandation* : garder ce comportement (rien n'est perdu, l'utilisateur est prévenu par l'attribut avant d'écrire) ; variante possible : laisser le fichier sur le poste sans l'envoyer, avec un état « Non synchronisé ».
  - <u>**Réponse**</u> :

## 4. Fin du chantier (2026-12-24, soir)

- **Fait, en plus du § 2** : éviction automatique du cache (fichiers fantômes hydratés = le cache, mêmes réglages que Linux) ; « garder la mienne » réparé et vérifié dans la VM (la mienne, la mienne après éviction, celle du serveur, garder les deux) ; rejeu des cas particuliers `tests/windows/edge_win.py` : **54 réussis sur 54 applicables** (4 sans objet sous Windows), 15 bogues du service corrigés (catalogue des tests § 2 bis et § 4 ter) ; README du service à jour (« Limites connues » : le jeton par fichier ne sert plus qu'aux tests et au prototype, le produit lit le gestionnaire d'identifiants).
- **Performances** (`environnement/mesures-performances.md`) : synchro initiale 52 à 56 s (seuil 60 s), 1 000 changements 28,2 s (seuil 30 s), changement du serveur 0,39 s (seuil 2 s) ; redémarrage 4,1 à 9,2 s contre un seuil de 5 s, mais `main` fait pareil (4,1 à 7,5 s) mesuré au même moment : serveur chargé ce jour-là, à remesurer au calme.
- **Reste ouvert** : Q1 ci-dessus ; multi-compte sous Windows (l'ADR 034 et `points/multi-compte.md` le confient au chantier `windows`, pas fait ici selon ta consigne) : à ouvrir comme chantier suivant si tu veux ; collisions de casse venant du serveur, non testées.

