# Étude d'architecture et de sécurité — dossiers chiffrés, trousseau Twake, trajectoire de partage

_Version 0.2 — 2026-12-23 — Chantier « coffre-chiffre » — Statut : **proposé, à valider par Ben** (questions dans `docs/points/coffre-chiffre.md`). Complète `chiffrement-e2e-perso.md` (v0.2) sans la remplacer : quand les deux divergent, cette étude dit pourquoi et une question tranche. La v0.1 a été relue par deux relecteurs indépendants (cryptographie offensive, ergonomie de la sécurité) ; leurs constats sont intégrés et signalés « (relecture) ». Aucun code n'est écrit avant validation._

## 0. Résumé

- **Ce que l'étude ajoute** à la spécification : (1) les parcours utilisateurs et des règles sur les dossiers qu'on peut chiffrer ; (2) un **trousseau Twake** de plateforme : un seul secret de l'utilisateur le déverrouille sur le poste, il garde les clés de chaque usage chiffré de bout en bout (le Drive d'abord) ; (3) un format de dossier chiffré **prêt pour le partage**, et une trajectoire de partage **par fédération** (drives partagés de cozy-stack), inspirée de Bitwarden sans reprendre ses faiblesses connues.
- **Modèle de menace durci** : la spec suppose un serveur curieux mais honnête. Les publications récentes (MEGA 2022, Nextcloud 2024, « Broken Ecosystem » CCS 2024, Bitwarden/LastPass/Dashlane USENIX 2026) montrent que presque tous les produits de ce type tombent face à un **serveur actif malveillant** (substitution de clés, injection ou échange de fichiers, rétrogradation). On vise ce modèle dès la v1 (signatures, liaison de chaque contenu à son contexte, paramètres authentifiés, échec fermé) : on ne peut pas l'ajouter après coup sans changer le format.
- **Constat le plus important pour le trousseau de plateforme (relecture)** : le code JavaScript des applications Twake (Drive, Notes…) est **servi par le serveur**. Si le trousseau donne des clés à une page, un serveur malveillant n'a qu'à servir une page qui les demande. Un trousseau de plateforme utile aux applications web suppose donc qu'on **vérifie l'intégrité du code** des applications (paquets signés par Linagora et vérifiés par le poste) ; sans cela, il ne protège que contre une fuite passive du stockage. Proposition : la v1 ne donne **aucune clé ni aucun clair à une page servie par le serveur** ; l'API des applications vient après une étude de l'intégrité du code (Q5).
- **Constats sur notre code** : sous Windows, Cloud Files garde les fichiers téléchargés **en clair sur NTFS** ; la base SQLite et les journaux contiennent les noms en clair ; le mode collaboratif et le journal de reprise de l'éditeur Office contournent le service ; « Récupérés » est à la racine (en clair) du Drive ; la corbeille, la restauration et le retour à une version de cozy-stack modifient noms, parents et métadonnées d'une façon que le format doit supporter.
- **Ce que cozy-stack offre déjà** : champ `encrypted`, métadonnées libres par fichier (modifiables avec le nom et le parent dans le même PATCH, vérifié), suppression des anciennes versions, doctypes privés, drives partagés **fédérés**. Le mot de passe Twake **est déjà** le mot de passe maître Bitwarden de Twake Pass sur les espaces à mot de passe.
- **Décisions demandées à Ben** (17 questions) : vocabulaire, niveau de menace, secret unique, place des applications web, récupération, règles des dossiers, conversion d'un dossier existant, verrouillage, Windows, base locale, post-quantique, organisations (B2B), dépendance à Twake web, trajectoire de partage, équipe Pass.

## 1. Reformulation des demandes

- **D1 — Étude d'architecture et de sécurité avant de coder** : cohérence de la spec avec le code réel (service Rust, application Electron, Linux et Windows) et avec cozy-stack ; modèle de menace explicite ; choix cryptographiques justifiés ; risques résiduels écrits.
- **D2 — Parcours utilisateurs pour décider quels dossiers sont chiffrés** : par où l'utilisateur crée ou désigne un dossier chiffré, ce qu'il vit ensuite (déverrouillage, verrouillage, autres appareils, Twake web), et quelles règles évitent les situations dangereuses (dossier partagé, dossier alimenté par le serveur, imbrication…).
- **D3 — Trajectoire de partage d'un dossier chiffré** : ne pas l'implémenter, mais que le format v1 et la gestion des clés la rendent possible sans migration ; s'inspirer du partage Bitwarden de Twake Pass, mais par **fédération** (le destinataire lit chez le propriétaire) plutôt que par **synchronisation** (copie chez le destinataire, ce que fait Pass aujourd'hui).
- **D4 — Gestion des clés au niveau de la plateforme** : un **unique secret détenu par l'utilisateur** déverrouille localement un trousseau où les applications Twake qui chiffrent de bout en bout récupèrent leurs clés. Concilier facilité et sécurité.
- **Méthode** : pour ce qui n'est pas spécifié, reformulation, analyse et propositions, fixées ensuite dans la documentation (ADR) avant implémentation.

## 2. Vocabulaire (Q1)

« Coffre » désigne déjà le **coffre du système** (ADR 015), et « trousseau » est le nom français du trousseau GNOME et du Trousseau d'accès de macOS (relecture). Proposition :

- **Dans la documentation technique** : « dossier chiffré », « trousseau Twake » (le coffre de clés de la plateforme), « secret du trousseau », « clé de secours », « coffre du système » inchangé.
- **Dans l'interface, sans le mot trousseau** : « Dossier chiffré de bout en bout » (au moins une fois, sinon l'utilisateur croit que le reste du Drive n'est pas chiffré), « Chiffrer ce dossier… », « Déchiffrer ce dossier… », « **Phrase secrète Twake** », « Déverrouiller les dossiers chiffrés », « Verrouiller », « Clé de secours », « Retirer cet appareil », « Modifié hors de Twake Desktop NG » (pour un fichier dont la signature ne correspond plus).
- Le nom du chantier (`coffre-chiffre`) ne change pas.

## 3. Modèle de menace (Q2)

### 3.1 Acteurs

- **Serveur actif malveillant** (opérateur, attaquant qui contrôle cozy-stack, CouchDB ou le stockage, ou qui détient le jeton de l'appareil) : il voit tout ce qui est stocké et peut **modifier, supprimer, rejouer, échanger, injecter** tout document, fichier, version, métadonnée, flux de changements, paramètre ou clé publique qu'il nous sert, **et le code des applications web** qu'il sert aux fenêtres.
- **Autres clients légitimes sans chiffrement** (Twake web, mobile, ancien Twake Desktop = cozy-desktop) : ils peuvent renommer, déplacer, écraser, restaurer des fichiers chiffrés, ou déposer du clair dans un dossier chiffré.
- **Plusieurs appareils de l'utilisateur** qui agissent en même temps (création du trousseau, conversion d'un dossier, modifications).
- **Autres processus de la session** : hors périmètre quand le trousseau est déverrouillé (spec § 2).
- **Vol d'un poste éteint ou verrouillé**, **vol d'un poste resté « déverrouillé sur cet appareil »**.

### 3.2 Frontières de confiance

- **Racine de confiance** : le secret de l'utilisateur (ou la clé de secours, ou la clé d'un appareil déjà enrôlé). Sur un nouvel appareil, la seule chose crue est ce qu'ouvre l'enveloppe du secret (AES-256-GCM sous Argon2id) : le registre et l'identité épinglée sont authentifiés sous la clé racine. Ce n'est pas une confiance à la première utilisation ; c'est solide tant que le secret résiste à une force brute hors ligne (relecture).
- **Code de confiance** : le binaire signé de Twake Desktop NG (service et interface). **Le code des applications web servi par l'espace n'est pas de confiance** dans ce modèle : aucune clé, aucun nom ni contenu en clair d'un dossier chiffré ne lui est donné en v1.
- **Ancre externe** : il n'y en a pas en v1 ; un appareil neuf qui reçoit un état ancien mais authentique (registre plus vieux) ne peut pas le savoir (§ 3.4).

### 3.3 Propriétés visées

- **Confidentialité** des contenus et des noms (sauf le nom de la racine du dossier, Q9) face au serveur actif.
- **Intégrité et authenticité** : un contenu ou un nom accepté a été écrit par un appareil de l'utilisateur (plus tard : par un membre), pour **ce** fichier de **ce** dossier ; ni injection, ni échange, ni déplacement entre dossiers chiffrés, ni passage d'un dossier chiffré à un dossier en clair sans que le client le voie ; **aucun clair n'est servi à une application avant vérification** du fichier entier.
- **Aucune rétrogradation** : version du format, paramètres d'Argon2id, registre et clés publiques sont authentifiés ; planchers côté client.
- **Échec fermé** : un dossier qui porte une trace quelconque de chiffrement (registre, métadonnée signée, indice, nom au format chiffré) est « chiffré ou en erreur », jamais « en clair » ; une opération distante qui fait traverser la frontière d'un dossier chiffré est **mise en quarantaine**, jamais appliquée telle quelle (relecture).

### 3.4 Hors de portée (assumé, affiché)

- **Métadonnées** : arborescence, nombre d'éléments, tailles (à quelques octets près ; bourrage : Q16), longueur des noms (bourrage des noms par tranches de 16 octets : proposé), dates, fréquence, appareil qui écrit, retour d'un nom déjà utilisé dans un même dossier (chiffrement déterministe).
- **Suppression, masquage, retour arrière** : le serveur peut supprimer ou cacher un fichier, ou servir une ancienne version authentique ; détecté seulement pour ce que l'appareil a déjà vu (compteurs locaux), pas sur un appareil neuf.
- **Force brute hors ligne** du secret par le serveur (toute enveloppe à secret mémorisable stockée chez lui) ; seule protection : force du secret, coût d'Argon2id, ou option à deux secrets (Q3).
- **Poste compromis** pendant le déverrouillage ; ce que les indexeurs et générateurs de vignettes du système ont copié (on les exclut, § 7.3).
- **Copies déjà faites** : sauvegardes du serveur, caches des autres appareils et clients, blocs non effacés des disques SSD ou btrfs.
- **Calcul quantique futur** sur les échanges X25519 enregistrés aujourd'hui (Q12).

## 4. Ce qu'offrent le serveur et le code actuel (constats vérifiés)

### 4.1 cozy-stack (sans modification)

- **Noms** : interdits `.`, `..`, `/`, `\0`, `\n`, `\r` ; limite pratique 255 octets ; noms indexés par la recherche du serveur.
- **Type et classe** déduits de l'extension quand le type envoyé est `application/octet-stream` ; classes `image` et `pdf` → vignettes ; extraction EXIF ; indexation plein texte. Un nom chiffré sans point et le type neutre évitent ces traitements. `*.cozy-note` est détourné vers Notes. Écraser une image par un contenu chiffré pourrait **laisser ses vignettes** (déduit du code, à tester) : pour chiffrer un fichier existant, on crée un nouveau fichier et on **détruit** l'ancien.
- **Champ `encrypted`** sur les fichiers : informatif, aucun effet côté stack ; on le pose.
- **Métadonnées libres** (`metadata`) à l'envoi d'un fichier et par PATCH (remplacement complet) ; un **PATCH peut changer nom, parent et métadonnées ensemble** (vérifié, `model/vfs/vfs.go`) ; **un dossier ne reçoit pas de métadonnées à sa création** (création puis PATCH : deux appels) ; un écrasement (`PUT`) ne garde pas les anciennes métadonnées ; chaque version garde les siennes et **un retour à une version remet ses métadonnées**.
- **Corbeille et restauration** : mise à la corbeille avec un suffixe ` (xxx)` en cas de collision ; **restauration par chemin** : les dossiers manquants sont recréés avec de **nouveaux identifiants** (vérifié, `getRestoreDir`).
- **Versions** : 20 gardées par défaut ; suppression d'une version ou de toutes les anciennes ; détruire un fichier détruit ses versions ; la corbeille se vide par `DELETE /files/trash/:id`.
- **Twake Pass (Bitwarden)** : le mot de passe Twake **est** le mot de passe maître Bitwarden (PBKDF2-SHA256, 650 000 itérations par défaut, plancher serveur 50 000, sel `me@<domaine>`) ; sur un espace OIDC (Twake Workplace), Pass fait choisir un mot de passe propre. Les clés Pass sont dans `io.cozy.settings.bitwarden`, lisible et **modifiable** par tout jeton `io.cozy.settings` ; si le client n'envoie pas ses clés, **le serveur les génère** (il les connaît). L'organisation « Cozy » de Pass est chiffrée par une clé du serveur. Le partage Pass est une **synchronisation** ; la clé publique du destinataire est **fournie par son serveur**, l'empreinte n'est pas imposée ; **la révocation ne fait tourner aucune clé** ; une réinitialisation par e-mail crée de nouvelles clés.
- **Drives partagés : fédération** confirmée : le membre passe par sa stack, mandataire vers celle du propriétaire ; rien n'est copié ; après révocation, rien ne reste côté serveur chez lui ; changements, téléchargement, envoi, PATCH, versions, corbeille, temps réel disponibles. Seulement `io.cozy.files` : les enveloppes d'un dossier partagé seront des **fichiers ou métadonnées dans le drive**.
- **Doctype privé** (ex. `io.twake.keyring`) utilisable par `/data` avec le jeton de l'appareil, synchronisé par `_changes`, identifiant de document choisi par le client (donc création unique possible : un second `PUT` du même identifiant échoue en 409).

### 4.2 Twake Desktop NG

- **Base locale** (`store.rs`, schéma v9) : le md5 du serveur sert de comparaison dans une dizaine d'endroits (planificateur, adoption distante, conflits, envois en attente, moteur Windows, Office). Avec du chiffrement, il faut une **empreinte et une taille du clair** (FUSE affiche aujourd'hui la taille du serveur).
- **Transferts** : téléchargements d'un bloc (pas de requête partielle), envois d'un bloc avec `Content-MD5`, sans reprise. Le chiffrement se place dans `prepare()` (`ops.rs`) ; le fichier entier est disponible avant usage, donc **vérifiable avant d'entrer dans le cache**.
- **Linux (FUSE)** : lecture à accès aléatoire ; un lecteur age par blocs s'y insère, le cache reste chiffré ; écriture par fichier de travail en clair pendant l'ouverture, chiffré à la fermeture.
- **Windows (Cloud Files)** : hydratation complète en clair sur NTFS ; pas de déchiffrement à la lecture.
- **Noms** : limite 255 octets (`names.rs`) ; copies de conflit ; « Récupérés » à la racine du Drive personnel (ADR 021) ; déplacements entre drives sans nom (ADR 019).
- **Secrets** (`secrets.rs`) : trait limité au compte OAuth, à généraliser. Le Secret Service de Linux est lisible par tout processus de la session une fois ouvert.
- **Socket du service** : tout processus de l'utilisateur peut appeler toute méthode ; l'interface relaie les appels du rendu sur le seul nom de méthode.
- **Office** : édition locale par le montage (bien) ; mode collaboratif téléchargé du serveur (à interdire) ; journal de reprise en clair.
- **Fenêtres d'applications** : une origine par application, interception dans une partition commune ; **les réponses JSON de Drive sont enregistrées sur disque** pour le hors-ligne ; l'en-tête `Origin` de la requête est renvoyé dans `access-control-allow-origin` avec les identifiants (relecture, `app/src/apps/windows.ts`) : à ne surtout pas reproduire pour une API de clés.
- **Journaux** : aucune expurgation ; 36 traces de noms ou chemins ; table `activity` ; historique du lanceur en clair.

## 5. Parcours utilisateurs et choix des dossiers chiffrés (D2)

### 5.1 Points d'entrée

- **Fichiers / Explorateur** : clic droit sur un dossier → « Chiffrer ce dossier… » ; « Nouveau dossier chiffré… ».
- **Préférences › Dossiers chiffrés** : liste (état, taille), niveau de protection (§ 6.6), « Nouveau dossier chiffré… », « Déchiffrer ce dossier… ».
- **Menu Twake** (barre système) : ligne « Dossiers chiffrés : verrouillés / déverrouillés », « Verrouiller maintenant ».
- **Premier usage** : l'action ouvre d'abord la création de la phrase secrète (§ 6.6) puis revient au dossier.
- **Pas de chiffrement implicite** ; on peut proposer à la création un dossier vide « Dossier chiffré » à la racine (Q7).
- **Fenêtre Drive** : en v1 elle **ne montre pas** les noms en clair ni n'ouvre les fichiers chiffrés (§ 6.7) : elle affiche le dossier comme « chiffré, à ouvrir dans les fichiers de l'ordinateur ».

### 5.2 Dossiers qu'on peut chiffrer (Q7)

- **Autorisé** : un dossier du **Drive personnel** créé par l'utilisateur (liste d'autorisation plutôt que d'interdiction, relecture), vide ou non, à toute profondeur ; ses sous-dossiers en font partie.
- **Refusé, avec explication et sortie proposée** : la racine du Drive ; un dossier **partagé** ou contenant un partage, un dossier de **drive partagé**, un raccourci ; un dossier **dans** un dossier chiffré ou en **contenant** un (on propose « déplacer dans le dossier chiffré parent ») ; les dossiers **alimentés par le serveur ou d'autres applications** qui ne chiffrent pas : connecteurs (« Administratif », factures), sauvegarde des photos du mobile, dossiers d'applications (Notes, pièces jointes de Mail, assistants IA), « Récupérés », corbeille.
- **Avertissement** : un autre client ou application a écrit dans le dossier récemment ; dossier très volumineux ; documents ouverts en collaboratif.
- **Une fois chiffré**, le dossier ne doit plus être partagé depuis Twake web (dépend de Twake web, Q15).

### 5.3 Parcours

- **P1 Créer un dossier chiffré vide** : nom (en clair : conseil « choisissez un nom neutre, il reste visible par Twake », Q9) → résumé des conséquences → créé, déverrouillé.
- **P2 Chiffrer un dossier existant** (Q8) : **rapport préalable** (taille, durée, quota doublé pendant l'opération, fichiers qui perdront leur historique de versions et leurs liens — favoris, références de Notes ou Mail, partages —, fichiers ouverts, sous-dossiers refusés) ; **deux moyens de déverrouillage exigés** avant de commencer (phrase secrète + clé de secours ou deuxième appareil ou appareil « gardé déverrouillé ») ; conversion comme une suite de **déplacements par lots** vers le dossier chiffré, avec pause et reprise ; chaque fichier est chiffré, **déchiffré à nouveau localement et comparé** avant envoi, vérifié (`Content-MD5`) après envoi ; les originaux en clair sont **gardés cachés pendant une période de grâce** (proposée : 14 jours ou deux déverrouillages réussis sur deux jours différents), puis détruits avec leurs versions et leur copie en corbeille (« les originaux non chiffrés seront effacés le JJ/MM ») ; écran final : ce qui peut subsister (sauvegardes du fournisseur, caches des autres appareils).
- **P3 Usage quotidien** (Q14) : verrouillage au verrouillage de la session ou à la mise en veille, et après une longue inactivité (proposé : 4 h) ; **jamais pendant qu'un fichier chiffré est ouvert** par une application (verrouillage différé, « verrouillage en attente ») ; seuls les accès lancés par l'utilisateur comptent (pas les indexeurs ni l'antivirus, qui ne déclenchent jamais de demande de déverrouillage) ; **déverrouillage rapide** par Windows Hello pendant 24 h après une saisie complète (Windows) ; option « garder déverrouillé sur cet appareil » (Linux : liée à la session, formulation honnête).
- **P4 Dossier verrouillé** : les noms ne s'affichent pas, mais un élément « 🔒 Contenu verrouillé — double-cliquez pour déverrouiller » et un emblème rassurent (un dossier vide fait croire à une perte) ; Windows : fichiers hydratés vidés au verrouillage (Q10) ; écritures refusées avec un message clair.
- **P5 Entrer / sortir** : entrée = chiffrement (comme P2, sans période de grâce pour un fichier créé localement) ; sortie = action explicite « Déchiffrer et sortir… » avec avertissement ; un glisser-déposer vers l'extérieur est refusé par le système de fichiers.
- **P6 Deuxième appareil** : explication (« vos dossiers chiffrés sont verrouillés sur ce nouvel appareil ») ; déverrouillage par phrase secrète, plus tard par QR depuis un appareil déjà déverrouillé ; **notification aux autres appareils** qu'un nouvel appareil a été déverrouillé ; tant que l'appareil n'est pas déverrouillé, **les dossiers portant une trace de chiffrement ne sont jamais traités comme en clair** (§ 3.3) ; si le serveur dit « pas de trousseau » alors que des traces existent, la création d'un nouveau trousseau est refusée.
- **P7 Office** : toujours l'éditeur **local**, pastille « Chiffré », explication de l'absence du collaboratif, pas de raccourci « ouvrir dans Twake web » ; journal de reprise chiffré.
- **P8 Twake web et mobile** : noms illisibles ; fichier `LISEZ-MOI.txt` multilingue en clair (jamais lu ni affiché par notre client : le serveur pourrait le réécrire) ; souhaité : Twake web reconnaît `metadata.twake_encrypted` et affiche un cadenas, masque les éléments illisibles et bloque envoi, renommage, déplacement et partage (Q15).
- **P9 Phrase secrète oubliée** : clé de secours, ou appareil encore déverrouillé ; sinon perte définitive, dite sans détour.
- **P10 Appareil perdu** : « Retirer cet appareil » retire son enveloppe **et son jeton** (déconnexion) **et fait tourner la clé racine** (§ 6.6) : sans cela l'appareil volé, qui garde une copie du trousseau et sa clé d'appareil, se déverrouillerait hors ligne (relecture).
- **P11 Déchiffrer un dossier** : action explicite, avertissement, déchiffrement et renvoi en clair.
- **P12 Partir avec ses données** : export des clés d'un dossier (identité age, lisible par `rage`) et outil libre qui déchiffre aussi les noms (format et vecteurs de test publiés).
- **P13 Conflit, corbeille, restauration, retour à une version** : corbeille et restauration supportées même si le dossier parent a été recréé (§ 7.1) ; un retour à une ancienne version fait depuis Twake web est **détecté et soumis à l'utilisateur** (« une version plus ancienne a été restaurée : l'accepter ? ») puis re-signé ; jamais accepté en silence, sinon le retour arrière deviendrait gratuit pour le serveur.
- **P14 Recherche** : seulement déverrouillé ; trousseau verrouillé : « N résultats masqués dans des dossiers chiffrés — déverrouiller ».
- **P15 Partage** d'un élément chiffré : refusé avec explication ; s'il est fait depuis Twake web, le destinataire ne reçoit que de l'illisible ; signalé.
- **P16 Problèmes** : une liste unique « Problèmes des dossiers chiffrés » (fichiers modifiés hors de Twake Desktop NG, injectés, déplacés hors du dossier, en clair déposés par Twake web) avec des actions en un clic : accepter et re-signer, revenir à la version précédente, chiffrer, supprimer.

## 6. Trousseau Twake : gestion des clés de la plateforme (D4)

### 6.1 Principe

- Composant **de la plateforme** : format documenté, stocké chiffré sur le serveur ; Twake Desktop NG en est la première implémentation (Rust) ; une implémentation JS et mobile suivra sur le même format, avec les mêmes vecteurs de test (Q4).
- Une **clé racine** aléatoire de 256 bits (`K_racine`) ; tout le reste est chiffré sous elle ou en dérive.
- Enveloppée une fois par moyen de déverrouillage : phrase secrète, clé de secours, chaque appareil « gardé déverrouillé », plus tard clé d'accès (passkey PRF), clé matérielle, éventuellement organisation (Q13). **Changer de phrase secrète ne rechiffre rien.**

### 6.2 Hiérarchie des clés

- `K_racine` → HKDF-SHA256 avec séparation des usages : `K_registre` (registre : dossiers chiffrés, identités épinglées, réglages de sécurité) et `K_app(<usage>)` (`drive`, plus tard `notes`, `pass`…).
- **Identité de l'utilisateur** (pour le partage) : X25519 (recevoir des clés) et Ed25519 (signer), privées sous `K_racine`, publiques auto-signées et épinglées dans le registre. Avant le partage : une **clé de signature par appareil**, certifiée par l'identité (attribution des écritures, retrait d'un appareil sans changer d'identité).
- **Dossier chiffré** : un **secret de vie du dossier** (`S_dossier`, 256 bits) d'où dérivent la clé des noms (AES-SIV) et l'identifiant de dossier ; et une **clé d'époque** (identité age du dossier) pour les contenus. Les noms ne dépendent pas de l'époque : sinon, après une rotation, un même nom donnerait deux chiffrés et le serveur ne verrait plus les doublons (relecture). La clé d'époque et `S_dossier` sont remis à chaque membre (v1 : le propriétaire) par une enveloppe à son identité. Ajouter un membre = une enveloppe, aucun fichier rechiffré ; retirer un membre = nouvelle époque (§ 9.4).
- Toutes les dérivations précisent octets d'entrée, sel et chaîne d'information ; vecteurs de test publiés.

### 6.3 Le secret unique (Q3)

Trois options pour l'enveloppe principale ; le reste ne change pas.

- **S1 — Le mot de passe maître de Twake Pass** (= mot de passe Twake sur les espaces à mot de passe) : clé utilisateur Pass ouverte, `K_racine` enveloppée sous une clé qui en dérive. **Pour** : rien de nouveau à retenir. **Contre** : hérite des faiblesses de Pass (PBKDF2 ; le serveur reçoit un hachage du mot de passe et peut l'attaquer hors ligne ; document de clés modifiable par tout jeton `io.cozy.settings` ; sur certains espaces, clés Pass **générées par le serveur** sans que le client puisse le savoir) ; sur les espaces à mot de passe, **le mot de passe de connexion protège les données chiffrées** ; une réinitialisation de Pass fait perdre l'enveloppe.
- **S2 — Une phrase secrète propre (Argon2id)** : proposée par défaut sous forme de mots tirés au hasard, force exigée, bouton « enregistrer dans Twake Pass » (Pass est alors un vrai second facteur de récupération, pas un séquestre). **Pour** : indépendante de la connexion et de Pass, moderne, portable. **Contre** : un secret de plus (jusqu'à trois pour un utilisateur Workplace qui a Pass), **tant que Pass ne devient pas client du trousseau** (le trousseau garderait alors la clé de Pass dans l'espace `pass` ; cela demande une évolution de Pass, Q17).
- **S3 — S2 + secret d'appareil (modèle 1Password)** : protège même contre la force brute du serveur ; il faut apporter ce secret sur chaque nouvel appareil (QR ou kit imprimé).
- **Recommandation** : **S2**, conçu pour que Pass s'y branche ensuite (un seul secret pour tout Twake à terme) ; acceptable seulement si la phrase est rarement saisie (déverrouillage rapide, P3). S3 hors de la v1 (format prêt). S1 non recommandé comme racine.

### 6.4 Stockage sur le serveur

- Doctype privé `io.twake.keyring` ; le document principal a un **identifiant fixe** : deux appareils qui créent un trousseau en même temps → le second reçoit un 409, récupère le premier et le déverrouille (relecture). Un document par enveloppe d'appareil.
- **Registre** : ensemble en ajout seul (dossiers + marques de suppression), compteur `max + 1`, fusion en cas de conflit de révision ; il garde pour chaque dossier la **version minimale** de descripteur acceptée (pas l'empreinte exacte : deux écritures ne sont pas atomiques).
- **Enveloppes** : AES-256-GCM, données associées = version, type, identifiant du trousseau, identifiant de l'enveloppe et de l'appareil, paramètres ; **sel aléatoire par enveloppe** (jamais choisi par le serveur, contrairement à Bitwarden) ; engagement de clé (empreinte) dans l'enveloppe ; paramètres Argon2id du client lors de toute nouvelle enveloppe, jamais ceux servis ; **plancher** côté client (c'est lui, et non l'authentification seule, qui empêche la rétrogradation).
- **JavaScript** : X25519, Ed25519, AES-GCM et HKDF sont dans WebCrypto (Chromium d'Electron 45) ; ChaCha20-Poly1305 (age), AES-SIV et Argon2 demandent des bibliothèques ; les clés ne seront pas toutes non extractibles en JS (relecture).

### 6.5 Sur le poste : déverrouillage et verrouillage

- Le **service** détient les clés en mémoire seulement (`zeroize`/`secrecy`, `mlock` quand c'est possible, effacement au verrouillage). La phrase secrète est saisie dans une **fenêtre native de Twake Desktop NG** (qu'une page ne peut pas imiter) et transmise par une méthode réservée au processus principal, jamais par le relais du rendu.
- **Aucune clé brute ni `K_racine` sur le socket.** Contrôle du processus appelant : utile contre les erreurs, pas contre un processus malveillant de l'utilisateur ; on n'y investit pas plus.
- **Garder déverrouillé sur cet appareil** : enveloppe d'appareil dont la clé est dans le coffre du système (Windows : DPAPI, puis TPM avec Windows Hello ; Linux : Secret Service, lisible par la session). Désactivé par défaut.
- **Verrouillage et déverrouillage rapide** : § 5.3 P3 (Q14). Un seul verrou pour tous les dossiers en v1.

### 6.6 Création, niveau de protection, changement de phrase, récupération (Q6)

- **Création** : phrase secrète (S2) ; **clé de secours proposée avec insistance** (imprimer, PDF, enregistrer dans Pass ; vérifiée par saisie de quelques caractères ; identifiant du trousseau imprimé dans le kit) ; refus possible avec la case « je comprends que sans ma phrase secrète, mes données chiffrées sont perdues » (décision de Ben, spec § 11).
- **Niveau de protection** visible (Préférences, menu Twake) : « 1 seul moyen de déverrouillage — risque de perte » tant qu'il n'y a ni clé de secours ni deuxième appareil ; **rappels d'entraînement** de la phrase (jour 1, 3, 7, 30, puis rarement, comme Signal) ; « installez Twake Desktop NG sur un deuxième appareil » présenté comme moyen de récupération.
- **Changer de phrase** : nouvelle enveloppe, ancienne supprimée.
- **Rotation de `K_racine`** (exigence v1, relecture) : à « Retirer cet appareil » et à « ma phrase secrète a fuité » : nouvelle `K_racine`, registre, identités et clés de dossiers ré-enveloppés (aucun fichier rechiffré ; nouvelle époque des dossiers pour les écritures futures). Sans elle, une ancienne enveloppe resservie par le serveur, ou restée dans ses sauvegardes, rouvrirait le trousseau.
- **Récupération** : clé de secours, appareil déverrouillé ; plus tard contact de secours, passkey PRF. Pas de récupération par le support : ce serait un séquestre (voir Q13 pour les organisations).

### 6.7 Accès des applications Twake au trousseau (Q5)

- **Problème** (relecture, critique) : une fenêtre d'application exécute le code JavaScript **servi par l'espace**. Un serveur malveillant sert une page qui appelle l'API locale du trousseau et reçoit les clés de l'application (pour Drive : tous les dossiers chiffrés). Vérifier l'origine n'aide pas : l'attaquant **est** l'origine. Le même problème existe pour toute messagerie chiffrée servie par le web (ProtonMail web l'assume).
- **Conséquence pour la v1** : aucune clé, aucun nom ni contenu en clair d'un dossier chiffré n'est donné à une page servie par le serveur ; la fenêtre Drive ne déchiffre pas ; les copies hors ligne des réponses de Drive ne contiennent jamais de clair.
- **Trajectoire** : (1) interface propre au poste pour ce qui est chiffré (pages livrées dans l'application signée, origine locale `app://`), comme les Préférences ; (2) **intégrité du code des applications** : paquets publiés dans le registre, signés par Linagora, empreintes vérifiées par le poste avant de servir une application qui a droit au trousseau (l'interception le permet : on sert alors le paquet vérifié, pas celui du serveur) ; (3) seulement alors, une API par application : transport par IPC du préchargement (pas de `fetch`), cadre principal et origine exacte vérifiés dans le processus principal, `Cache-Control: no-store`, chemins exclus de tous les enregistrements, clés de l'espace de l'application seulement, liste locale des applications autorisées puis permission du manifeste.
- **Sur le web et le mobile**, la même limite vaut : une application web qui ouvre le trousseau fait confiance au serveur qui la sert ; seuls les clients installés et signés offrent la protection complète. À afficher honnêtement le jour où Twake web saura déverrouiller.

## 7. Format d'un dossier chiffré

### 7.1 Sur le serveur

- **Racine** : nom **en clair** (Q9) ; `metadata.twake_encrypted` = identifiant du dossier (indice à sens unique : il ne peut que faire traiter un dossier comme chiffré, jamais l'inverse).
- **Descripteur** `.twake-dossier-chiffre` (fichier caché à la racine, signé par le propriétaire) : version du format, identifiant du dossier, époques et clés publiques, **membres** (v1 : le propriétaire) avec identités, **enveloppes** de `S_dossier` et des clés d'époque, numéro de version croissant, **bail de conversion** (appareil, échéance) pendant P2.
- **Identifiant de dossier choisi par le client** pour chaque dossier (racine et sous-dossiers), dans ses métadonnées signées : c'est lui, et non l'identifiant du serveur, qui sert de données associées aux noms (modèle Cryptomator) ; il survit à la corbeille, à la restauration (dossiers recréés avec un nouvel identifiant serveur) et aux déplacements (relecture).
- **Contenus** : age v1, **exactement un** destinataire, la clé de l'époque attendue (vérifié à la lecture) ; `application/octet-stream`, `Encrypted=true`.
- **Noms** : AES-SIV (déterministe) avec données associées = identifiant du dossier chiffré + identifiant client du parent ; bourrage par tranches de 16 octets ; base64url sans point. Le **nom de référence** est celui des métadonnées signées ; le nom du serveur n'est qu'un indice (on tolère le suffixe ajouté par la corbeille). Au-delà d'environ 175 octets en clair (la formule (n + 16) × 4/3 ≤ 255), le nom serveur devient une empreinte d'au moins 128 bits **du nom chiffré**, avec un préfixe qui le distingue d'un nom normal.
- **Métadonnées signées** (`metadata.twake_e2e`), encodage canonique, chaîne de contexte par type (`twake-e2e/v1/file`, `…/dir`, `…/descriptor`) : identifiant stable du fichier (unique dans le dossier), identifiant du dossier chiffré, identifiant client du parent, époque, nom chiffré, SHA-256 du contenu chiffré, taille du clair, compteur, attribut exécutable, date de modification, clé publique de l'auteur, signature Ed25519. Renvoyées à chaque écriture. Les valeurs du serveur non signées (date, exécutable, classe) sont ignorées.
- **Dossiers** : création puis PATCH des métadonnées (deux appels) ; un journal local d'intentions permet de reprendre un dossier créé mais pas encore signé après un plantage.

### 7.2 Pourquoi age ne suffit pas seul

- age authentifie un contenu pour une clé mais **ne le lie à rien** et **n'authentifie pas l'auteur** (quiconque connaît la clé publique du dossier fabrique un fichier valide). La signature lie contenu, nom, place et auteur. **Le fichier entier est vérifié** (empreinte et signature) **avant d'entrer dans le cache** et avant le premier octet servi à une application : sinon le déchiffrement par blocs servirait un contenu forgé avant toute vérification (relecture).
- On garde age pour la réversibilité (`rage`) et l'accès aléatoire après vérification.

### 7.3 Sur le poste

- **Linux** : cache et fichiers en attente chiffrés ; déchiffrement à la lecture ; fichiers de travail en clair seulement pendant l'écriture.
- **Windows** (Q10) : (a) accepter le clair hydraté pendant le déverrouillage, déshydrater au verrouillage, interdire « toujours conserver » sur un dossier chiffré, recommander BitLocker (détecté, signalé s'il est absent) ; (b) autre système de fichiers (WinFsp) avec déchiffrement à la lecture : beaucoup plus lourd. Recommandation : (a).
- **Indexeurs et vignettes** : dossiers chiffrés exclus de l'indexation (attribut « non indexé » de Windows, fichiers d'exclusion de Tracker) ; caches de vignettes du système non alimentés pour ces dossiers quand c'est possible.
- **Base locale et journaux** (Q11) : (a) noms des dossiers chiffrés **chiffrés dans la base** sous une clé de l'espace `drive`, déchiffrés en mémoire ; journaux et activité avec des identifiants seulement ; (b) noms en clair dans la base (0600) et chiffrement du disque exigé. La variante « remplir au déverrouillage, effacer au verrouillage » est écartée (journal WAL, copie sur écriture, SSD : l'effacement n'est pas garanti).

### 7.4 Choix cryptographiques

- age v1 (crate `age`), AES-SIV (`aes-siv`), Ed25519 (`ed25519-dalek`), X25519, AES-256-GCM et HKDF-SHA256 (enveloppes), Argon2id (`argon2`, calibré ~1 s, plancher 64 Mio / 3 passes). Aucun mode hérité.
- **Post-quantique** (Q12) : fichiers gardés longtemps → risque « enregistrer maintenant, déchiffrer plus tard » sur X25519. age 1.3 (Go) a des destinataires hybrides ML-KEM-768 + X25519 ; prise en charge par la crate Rust à vérifier au prototype. Recommandation : hybride dès la v1 si disponible, sinon X25519 et passage à l'hybride par une nouvelle époque.
- Aucune revue formelle publique trouvée pour la crate `age` : la revue externe couvre notre usage et la crate.

## 8. Intégration au service de synchro

- **Une règle unique de frontière** (relecture) : toute opération distante qui fait entrer ou sortir un élément d'un dossier chiffré, ou qui ferait d'un dossier marqué un dossier ordinaire, est **mise en quarantaine** (P16) ; elle n'est jamais appliquée localement telle quelle. Elle remplace de nombreux cas particuliers.
- **Nouvel appareil** : synchro du Drive personnel suspendue pour les dossiers marqués tant que le trousseau n'est pas déverrouillé (le reste du Drive se synchronise).
- **Schéma** : `vault_id`, nom chiffré, identifiant client, empreinte et taille du clair (locales et de base), compteur ; table des dossiers chiffrés ; journal de conversion et d'intentions.
- **Comparaisons** : toutes celles du md5 entre local et serveur passent par l'empreinte du clair.
- **Envois** : chiffrement dans `prepare()` vers un fichier temporaire, vérification par déchiffrement local, md5 du chiffré dans `Content-MD5`, métadonnées signées jointes ; promotion du fichier chiffré dans le cache.
- **Téléchargements** : vérification complète avant le cache (§ 7.2).
- **Déplacements** : nom rechiffré et métadonnées re-signées dans le même PATCH ; déplacements entre drives refusés.
- **« Récupérés »** dans chaque dossier chiffré.
- **Conversion (P2)** : dossier inscrit au registre **avant** la conversion ; bail dans le descripteur ; tout appareil qui connaît le registre chiffre toute recréation ; un client sans chiffrement (cozy-desktop, mobile) qui recrée un fichier en clair est détecté (P16). Il faut le dire : ces clients ne devraient pas tourner sur le même compte ; l'ancien Twake Desktop (cozy-desktop) est détecté dans la liste des appareils et signalé.
- **Méthodes RPC** `keyring.*` et `vault.*`, réservées au processus principal.

## 9. Trajectoire de partage d'un dossier chiffré (D3)

### 9.1 Ce qu'on garde de Bitwarden (Twake Pass), ce qu'on laisse

- **Modèle Bitwarden** : clé d'organisation remise à chaque membre chiffrée par sa clé publique ; l'administrateur « confirme » le membre après une empreinte facultative.
- **On garde** : une clé de groupe par dossier remise par enveloppe ; l'étape de **confirmation** par le propriétaire.
- **On laisse** : clé publique **fournie par le serveur** et empreinte facultative (la faille commune à Bitwarden, Nextcloud, Sync, pCloud…) ; **aucune rotation à la révocation** ; RSA-2048 et AES-CBC ; métadonnées non authentifiées ; organisation dont la clé est connue du serveur.

### 9.2 Fédération plutôt que synchronisation

- **Synchronisation** (partage Cozy classique, Pass) : données chiffrées et enveloppes copiées chez le destinataire ; après révocation, il garde copie et clé.
- **Fédération** (drives partagés) : un dossier chiffré partagé devient un **drive partagé** ; tout reste chez le propriétaire ; le membre y accède par sa stack ; à la révocation, l'accès s'arrête (il garde ce que ses appareils ont déjà déchiffré). Le service sait déjà synchroniser les drives partagés (ADR 027) ; le format § 7 (identifiants client, pas d'identifiants serveur dans les données associées) s'y applique tel quel.
- **Conséquence** : la clé publique du membre est déposée **dans le drive** (`membres/<identifiant>.json`, signée par lui) et vérifiée par le propriétaire.

### 9.3 Parcours envisagé (sans changement serveur)

1. « Partager ce dossier chiffré… » : le dossier devient un drive partagé ; l'invitation part par le mécanisme existant.
2. Le destinataire accepte ; son client dépose son **identité publique signée**.
3. Le propriétaire **vérifie l'identité** (code court ou QR, en personne ou par un autre canal) ; « faire confiance sans vérifier » reste possible, avec avertissement, l'identité restant marquée « non vérifiée ».
4. Son client écrit l'enveloppe et signe le nouveau descripteur.
5. Le membre lit et écrit ; chaque écriture est signée par sa clé d'appareil certifiée ; le descripteur dit qui peut écrire.

### 9.4 Révocation

- Retrait du drive partagé **et** nouvelle époque (clé de contenu) enveloppée pour les membres restants ; historique des époques chiffré sous la nouvelle ; rechiffrement paresseux ou en tâche de fond. Les noms (liés à `S_dossier`) sont re-chiffrés si l'on veut que le membre retiré ne puisse plus lire les noms futurs : simple PATCH, à décider dans l'étude du partage.
- La révocation protège l'avenir, pas ce qui a déjà été lu ; l'interface le dit.

### 9.5 Confiance dans les identités

- **Étape 1** : épinglage + vérification par code court ou QR ; alerte bloquante si une identité épinglée change.
- **Étape 2** : signature croisée des appareils (modèle Matrix).
- **Étape 3** : annuaire des identités avec **journal de transparence** publié par la plateforme (évolution de cozy-stack).
- **Twake Pass** : ses organisations pourraient utiliser les mêmes identités et la même confirmation (Q17).

### 9.6 Ce que la v1 prépare sans l'activer

- Clé et secret de dossier distincts de l'identité ; descripteur avec membres, époques, enveloppes ; identifiants client ; signatures par auteur ; identité publique auto-signée ; type d'enveloppe « organisation » réservé (Q13) ; versions partout. Aucun code de partage en v1 ; **étude dédiée** avant toute implémentation (spec § 11).

## 10. Organisations (Twake Workplace, B2B) (Q13)

- Un administrateur d'organisation attend : récupérer les fichiers d'un salarié parti ou décédé, conservation légale, analyse antivirus et prévention des fuites, pouvoir désactiver la fonction. Sans séquestre, des fichiers de l'entreprise peuvent devenir irrécupérables, et « je réinitialise votre mot de passe » ne suffit plus (relecture).
- Précédents : Bitwarden Enterprise et Tresorit (récupération par l'organisation, activée par l'administrateur), Cryptomator Hub, Proton for Business.
- Proposition : (a) réglage par contexte : fonction désactivée / activée / activée avec récupération par l'organisation ; désactivée par défaut sur les contextes B2B tant que ce n'est pas décidé ; (b) type d'enveloppe « organisation » réservé dans le format v1 ; (c) si une enveloppe d'organisation existe, l'utilisateur le voit **avant** de chiffrer (« votre organisation peut récupérer ces dossiers ») ; un séquestre caché serait la vraie trahison. Le réglage par contexte demande sans doute un indicateur de fonctionnalité de la plateforme (lecture seule pour nous). Décision produit et juridique, hors de ce chantier.

## 11. Risques et points durs

- **Perte de données** (phrase oubliée sans clé de secours) : niveau de protection, rappels, deux moyens exigés avant P2, période de grâce.
- **Autres clients** sans chiffrement : quarantaine (P16) ; dépendance souhaitée à Twake web (Q15) ; cozy-desktop signalé.
- **Complexité du moteur** et régressions sur la synchro ordinaire : `bin/test all` à chaque étape.
- **Windows** : clair sur disque pendant le déverrouillage (Q10).
- **Applications web** : pas de clé avant l'intégrité du code (Q5).
- **Revue externe** avant toute diffusion hors test (spec § 8).

## 12. Étapes proposées (révisées)

1. **Étude validée** + ADR (trousseau, format du dossier chiffré, modèle de menace).
2. **Crate `twake-e2e`** sans réseau : trousseau, enveloppes, registre, format de dossier, noms, métadonnées signées, vecteurs de test publiés ; tests unitaires, de propriétés et d'attaques du serveur.
3. **Prototype Linux** : dossier chiffré créé vide, synchro complète, cache chiffré et vérifié, verrouillage, deuxième appareil, rotation, sur des espaces de test dédiés (`coffre`, `coffre2`).
4. **Conversion d'un dossier existant**, entrée et sortie, quarantaine, « Récupérés » par dossier, journaux expurgés, Office local.
5. **Windows** (déshydratation, Windows Hello), clé de secours, changement de phrase, appareils, niveau de protection.
6. **Revue de sécurité externe**, documentation utilisateur ; puis études dédiées : intégrité du code et API des applications, partage.

## 13. Tests (domaine « chiffrement » du catalogue)

- Ceux de la spec § 8, plus : mandataire de test « serveur malveillant » (échange de deux fichiers, ancienne version servie, fichier forgé pour la clé publique du dossier lu par accès aléatoire, descripteur retiré, paramètres Argon2id affaiblis, identité remplacée, enveloppe d'appareil retirée puis resservie, trousseau ancien ou vide servi à un appareil neuf) ; déplacement distant d'un sous-dossier hors du dossier chiffré et vers lui ; deux appareils qui créent le trousseau en même temps ; modification pendant une conversion par un client sans chiffrement ; corbeille puis restauration après suppression du parent ; retour à une version depuis Twake web ; appareil retiré qui tente un déverrouillage hors ligne ; recherche automatique de clair (noms et contenus connus) sur le disque, dans les journaux et la base ; vecteurs de test partagés Rust / JS.

## Annexe — Sources principales

- cozy-stack : `docs/bitwarden.md`, `docs/settings.md` (Passphrase), `docs/shared-drives.md`, `docs/sharing-design.md`, `docs/files.md`, `model/bitwarden/`, `model/sharing/member.go`, `web/sharings/drives.go`, `model/vfs/` (`vfs.go`, `version.go`, `getRestoreDir`).
- Bitwarden, livre blanc de sécurité : https://bitwarden.com/help/bitwarden-security-white-paper/
- Scarlata, Torrisi, Backendal, Paterson, « Zero Knowledge (About) Encryption », USENIX Security 2026.
- Hofmann, Truong, « End-to-End Encrypted Cloud Storage in the Wild: A Broken Ecosystem », CCS 2024 : https://eprint.iacr.org/2024/1616
- Backendal et al., modèle formel du stockage chiffré : https://eprint.iacr.org/2024/989
- Albrecht et al., « Share with Care » (Nextcloud), EuroS&P 2024 : https://eprint.iacr.org/2024/546 ; Backendal, Haller, Paterson (MEGA), S&P 2023 : https://eprint.iacr.org/2022/959
- Cryptomator, format 8 : https://docs.cryptomator.org/security/vault/ ; Proton Drive : https://proton.me/blog/protondrive-security ; 1Password, livre blanc (Secret Key).
- age : https://age-encryption.org/v1 ; Matrix, signature croisée : https://spec.matrix.org/latest/client-server-api/#cross-signing ; MLS : RFC 9420.
