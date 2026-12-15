# Questions et points à valider (liste tenue à jour)

_Mise à jour : 2026-12-15. Remplace la lecture section par section de `arbitrages.md`. Pour chaque
point : ma recommandation entre parenthèses. Répondre « ok » valide la recommandation._

## 1. Applications Twake en mode PWA (dossier `architecture/applications-pwa.md`, ADR 018)

Déjà tranché par Ben le 2026-12-15 : une fenêtre par application et liens entre applications (ok) ;
principe de l'interception pour Drive hors ligne (ok) ; **lanceur = toutes les applications installées**
sur l'espace (une application sans mode hors ligne reste une page web dans une fenêtre) ; **colonne
« Disponibilité » retirée** de la maquette (Drive web utilisé sans modification) ; **retour du réseau :
rechargement automatique** de la fenêtre Drive, avec une information visible pour l'utilisateur ;
**rapports d'erreur vers `errors.cozycloud.cc` bloqués** dans nos fenêtres ; **documents Office ouverts
depuis Drive → éditeur de Twake Desktop NG**, et association des extensions docx/xlsx/pptx à l'application
(faite sous Linux par le paquet ; à faire dans l'installateur Windows).

Reste à trancher :

- **1.1 Session web partagée.** Pour ouvrir Drive, Paramètres, etc. sans redemander le mot de passe, il
  faut garder le **cookie de session web** obtenu quand l'utilisateur se connecte dans l'assistant. Au
  lot 6, la page de connexion de l'assistant tourne dans une session jetable : le cookie est perdu, et
  chaque fenêtre d'application redemanderait la connexion. Proposition : faire tourner la connexion de
  l'assistant dans la session persistante partagée par les fenêtres d'applications (comme « se souvenir
  de moi » dans un navigateur). Le jeton de l'appareil (OAuth, ADR 015) reste séparé et n'est jamais
  donné aux pages web. Conséquence : le cookie est conservé sur le disque dans le profil de l'application,
  comme dans un navigateur. (oui)
- **1.2 Écritures hors ligne dans la fenêtre Drive.** Hors ligne, l'utilisateur peut-il, **dans la
  fenêtre Drive**, créer un dossier, renommer, déplacer, supprimer, importer un fichier ? Option v1 : oui
  tout de suite. Option prudente : **lecture seule d'abord** (parcourir, ouvrir, télécharger ; les boutons
  d'écriture affichent « disponible au retour du réseau »), puis les écritures à l'étape suivante (§ 8.4 du
  plan). Dans les deux cas, l'utilisateur peut déjà tout faire hors ligne dans l'explorateur de fichiers.
  (lecture seule d'abord, écritures juste après)
- **1.3 Valider l'ADR 018** une fois 1.1 et 1.2 tranchés. (oui)

## 2. Moteur de synchro

- **2.1 Compression gzip** sur les mandataires de la plateforme (le client l'accepte déjà). (oui ; à
  proposer à l'équipe plateforme pour la production)
- **2.2 Date des copies de conflit** « (conflit Claire AAAA-MM-JJ) » : en heure locale plutôt qu'en UTC.
  (heure locale)
- **2.3 Dossier technique « Partages reçus »** de la plateforme : le masquer et montrer les partages à
  leur place logique. (masquer)
- **2.4 Raccourci « Drive Équipe.url »** déposé par la plateforme à la racine : le masquer dans le
  montage, puisque le drive apparaît sous « Drives partagés ». (masquer)
- **2.5 Référence des mesures** : réseau interne Docker (le chemin public du banc de test plafonne à
  1,2 Mo/s à cause du Docker rootless). (d'accord)
- **2.6 Dossier « Récupérés »** (contenus sauvés après un plantage ou un partage révoqué) : dossier
  ordinaire du Drive, envoyé sur le serveur (fait ; compte dans le quota), ou local seulement. (envoyé)
- **2.7 Durée de validité du cache noyau** de 5 s, sans effet visible grâce aux notifications. (oui)
- **2.8 Valider les ADR 019 à 022** (déplacements entre drives, noms entre systèmes, « Récupérés »,
  invalidation du cache noyau). (oui)

## 3. Compte, service, application

- **3.1 Nom de l'appareil** dans le compte Twake : « Twake Desktop NG (<nom de la machine>) ». (oui)
- **3.2 Session sans trousseau** (connexion automatique au poste) : laisser gnome-keyring demander de
  créer un trousseau à la première connexion. (oui, comme Chrome)
- **3.3 Déconnexion** : archiver les données locales (base, cache) dans un dossier daté, sans jamais
  perdre le dossier « en attente d'envoi ». (archiver)
- **3.4 Valider l'ADR 023** : sous GNOME Wayland, l'application tourne sous XWayland pour que ses
  fenêtres passent au premier plan. (oui, en attendant mieux côté Electron)

## 4. Éditeur Office

- **4.1 Verrou d'édition** dans le service (`edit.begin/end`) : pendant l'édition locale d'un document, le
  service ne rapatrie pas une version distante par-dessus. (`item.info` existe déjà sous Windows.) (oui)
- **4.2 Garder en cache les documents ouverts récemment** dans l'éditeur, pour qu'ils restent
  disponibles hors ligne malgré la sauvegarde tardive du serveur OnlyOffice. (oui)
- **4.3 Compiler nous-mêmes x2t en WebAssembly** depuis ONLYOFFICE/core avant la première diffusion
  (celui de CryptPad dérive d'Euro-Office). (oui)

## 5. Paquets, mises à jour, Windows

- **5.1 Dépôt apt/dnf signé** : plus tard, avec la clé GPG du projet. (plus tard)
- **5.2 Extension AppIndicator dans la VM Fedora** pour y tester l'icône de barre système. (oui)
- **5.3 Démarrage du service Windows par la clé « Run »** de l'utilisateur (sans droits administrateur).
  (oui)
- **5.4 Jeton du canal de mise à jour sous Windows** : fichier déposé à la main tant que les installateurs
  viennent de la CI publique. (oui)
- **5.5 Signature Windows** : attendre le vrai certificat. (attendre)
- **5.6 Numéros de version** `aa.MMjj.HHmm` (compatibles Windows) pour Linux et Windows. (oui, avant une
  diffusion plus large)
- **5.7 Fonctions Windows qui exigent une identité de paquet** (panneau d'état de l'Explorateur,
  commandes de menu propres) : les essayer avec un paquet MSIX signé par un certificat de test. (plus tard,
  avec la signature)
- **5.8 Valider l'ADR 024** (service Windows, installateur, mise à jour). (oui)

## 6. Plateforme Twake (équipe cozy-stack)

- **6.1 Proposer la spécification de l'API des sessions OnlyOffice** (`specs/api-sessions-onlyoffice.md`)
  comme projet indépendant. (oui ; dis-moi à qui l'adresser)
- **6.2 Signaler** que le déplacement vers un drive partagé d'une autre instance copie puis détruit la
  source (nouvel identifiant, historique perdu). (oui)

## 7. ADR encore marquées « proposé » mais appliquées depuis

002 (VFS par plateforme), 004 (barre système), 007 (OnlyOffice), 008 à 012 (environnement de test, CI,
distribution), 014 (Windows avec `windows-rs`) : elles décrivent ce qui est construit et testé.
**Les passer en « accepté » en bloc ?** (oui) — de même que les décisions A1 à A8 de la première nuit
(implicitement validées avec le lot 1).
