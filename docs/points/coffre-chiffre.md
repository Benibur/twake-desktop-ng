# Point d'étape — chantier « coffre-chiffre »

_Fichier de décisions entre Ben et la session du chantier « coffre-chiffre » (créé le 2026-12-23). Ben répond directement dans ce fichier, sur les lignes « Réponse » (« ok » valide la recommandation). Règles de format : listes à puces (pas de tableaux), aucun retour à la ligne à l'intérieur d'un paragraphe ou d'une puce, une section numérotée par passage._

## 1. Objet du chantier

- Spécification de départ : `docs/specs/chiffrement-e2e-perso.md` (décisions de Ben aux § 11 et 12).
- Étape 0 (en cours, avant tout code) : étude d'architecture et de sécurité, soumise à Ben ; elle couvre aussi trois demandes non encore spécifiées : les parcours utilisateurs qui décident quels dossiers sont chiffrés, une trajectoire vers le partage d'un dossier chiffré (par fédération, en s'inspirant du partage Bitwarden de Twake Pass), et un coffre de clés de la plateforme (un seul secret de l'utilisateur déverrouille localement les clés de chiffrement de toutes les applications Twake qui en ont besoin).
- Puis : prototype (Linux, un coffre, sans Office), intégration complète au service (Linux et Windows, Office local, fenêtre Drive), récupération et revue de sécurité externe.
- Chantier de chiffrement : les PR attendent la relecture de Ben, la session ne les fusionne pas.

## 2. Ce qui a été fait

- 2026-12-23 : étude d'architecture et de sécurité v0.2, `docs/specs/coffre-chiffre-etude.md`. Sources : code du service et de l'application, code et documentation de cozy-stack (Bitwarden, drives partagés, fichiers, versions, corbeille), publications 2022-2026 sur les attaques des stockages chiffrés et des gestionnaires de mots de passe, modèles de Bitwarden, Proton, Cryptomator, 1Password, Tresorit, Apple. La v0.1 a été relue par deux relecteurs indépendants (cryptographie offensive, ergonomie de la sécurité) ; leurs constats sont intégrés.
- Aucun code. Non vérifié : comportements de cozy-stack déduits du code mais pas essayés (vignettes laissées après un écrasement, restauration depuis la corbeille), prise en charge du post-quantique par la crate Rust `age`, déverrouillage Windows Hello depuis notre service.

- Notes de recherche détaillées (références fichier:ligne dans notre code et dans cozy-stack, sources externes, constats des deux relectures) : `docs/analyses/coffre-chiffre-notes-de-recherche.md`.
- PR brouillon : https://github.com/Benibur/twake-desktop-ng/pull/6 (chiffrement : attend la relecture de Ben, jamais fusionnée par la session).
- **Reprise (prochaine session)** : lire `CLAUDE.md`, `docs/organisation.md`, ce fichier, l'étude, les notes de recherche ; intégrer les réponses de Ben (Q1 à Q17) dans l'étude (v0.3) ; écrire les ADR correspondants (numéro suivant après `main` et les PR ouvertes : 028 et suivants, voir `gh pr list`) : modèle de menace, trousseau Twake, format du dossier chiffré ; ensuite seulement, étape 2 de l'étude (crate `twake-e2e`, vecteurs de test). Lancer d'abord `pnpm install --frozen-lockfile` dans le worktree (pas encore fait : rien que de la documentation jusqu'ici).

## 3. Questions pour Ben

_Chaque question renvoie à la section de l'étude qui l'explique. « ok » valide la recommandation._

- **Q1** — Vocabulaire (§ 2) : « coffre » est déjà le coffre du système et « trousseau » le trousseau GNOME / macOS. Dans l'interface : « Dossier chiffré de bout en bout », « Phrase secrète Twake », « Déverrouiller les dossiers chiffrés », « Clé de secours », sans le mot trousseau ; « trousseau Twake » seulement dans la documentation technique ?
  - *Recommandation* : oui.
  - <u>**Réponse**</u> : oui
- **Q2** — Modèle de menace (§ 3) : viser dès la v1 un **serveur actif malveillant** (il peut modifier, échanger, injecter, rejouer tout ce qu'il nous sert), et non un serveur seulement curieux ? Cela impose des signatures sur chaque fichier, des identifiants choisis par le client, la vérification des fichiers entiers avant usage, une quarantaine pour toute opération qui fait traverser la frontière d'un dossier chiffré. C'est plus de travail, mais impossible à ajouter après coup sans changer le format, et c'est exactement ce qui a fait tomber Nextcloud, pCloud, Sync, Seafile, MEGA et Bitwarden dans les publications récentes.
  - *Recommandation* : oui, serveur actif malveillant.
  - <u>**Réponse**</u> : oui
- **Q3** — Le secret unique (§ 6.3) : S1 = le mot de passe maître de Twake Pass (= mot de passe Twake sur les espaces à mot de passe) ; S2 = une phrase secrète propre au trousseau (Argon2id), conçue pour que Twake Pass s'y branche plus tard et qu'il n'y ait alors plus qu'un secret pour tout Twake ; S3 = S2 + un secret d'appareil (modèle 1Password, résiste même à la force brute par le serveur, mais à transporter sur chaque appareil). S1 rendrait la sécurité de toutes les données chiffrées dépendante du mot de passe de connexion et de clés Pass que le serveur a parfois générées lui-même.
  - *Recommandation* : S2 (phrase de mots tirés au hasard proposée, bouton « enregistrer dans Twake Pass »), S3 préparé dans le format mais pas dans l'interface v1, S1 écarté comme racine.
  - <u>**Réponse**</u> : ok pour ta reco
- **Q4** — Le trousseau est un composant de **plateforme** (§ 6.1) : format documenté avec vecteurs de test, stocké chiffré sur l'espace (doctype privé `io.twake.keyring`), Twake Desktop NG en premier (Rust), JS et mobile ensuite sur le même format ?
  - *Recommandation* : oui.
  - <u>**Réponse**</u> : ok (note : choisi des algos post quantique)
- **Q5** — Applications web et trousseau (§ 6.7) : le code des applications Twake est servi par l'espace ; si le trousseau donne des clés à une page, un serveur malveillant sert une page qui les demande (vérifier l'origine ne sert à rien, l'attaquant est l'origine). Proposition : en v1, **aucune clé ni aucun clair d'un dossier chiffré n'est donné à une page servie par le serveur** (la fenêtre Drive ne déchiffre pas) ; l'API du trousseau pour les applications vient après une étude de l'**intégrité du code** (paquets d'applications signés par Linagora et vérifiés par le poste avant d'être servis). Cela retarde la partie « les applications récupèrent leurs clés » de ta demande, mais sans cela elle ne protégerait pas contre l'opérateur.
  - *Recommandation* : oui ; étude « intégrité du code des applications » à ouvrir comme chantier séparé.
  - <u>**Réponse**</u> : oui, sans doute qu'on devra imposer d'avoir une application cliente locale (desktop ou mobile) pour permettre de déchiffrer, ça ne me choque pas. Je pense qu'il faudra abandonner le browser.
- **Q6** — Récupération (§ 6.6) : clé de secours **proposée avec insistance** à la création mais refusable (ta décision § 11), plus un « niveau de protection » visible (« 1 seul moyen de déverrouillage — risque de perte »), des rappels d'entraînement de la phrase (jour 1, 3, 7, 30), et la **rotation de la clé racine en v1** quand on retire un appareil ou qu'une phrase a fuité (sinon un appareil volé reste déverrouillable hors ligne) ?
  - *Recommandation* : oui pour l'ensemble.
  - <u>**Réponse**</u> : ce sujet mérite discussion. est ce que ta "clé de secours" est suffisante pour déchiffrer ? si oui c'est un second secret aussi sensible que la clé initiale. Je serai pour envisager une solution à base du secret de shamir. On pourrait générer à partir de la clé par ex 100 fragments avec un chorum à 2 ou 3, stocker les 100 fragments dans le trousseau (pour distribution plus tard si besoin), placer un fragment côté serveur, un sur chaque device de confiance de l'utilisateur et lui proposer d'en distribuer à des endroits ou gens de confiance (impression qr code dans son portefeuille ou passeport par ex) : de cette façon, quiconque arrive à obtenir 2 des ses fragments pourra regénérer la clé initale (pour un chorum à 2, il faudrait 2 device de confiance disposant d'un fragment ou d'un device de confiance et du mot de passe permettant d'ouvrir une session sur le serveur où récupérer un second fragment). Peux tu faire une étude spécifique pour cette approche (ou des variantes) et vérifier comment l'implémenter, quels serait l'expérience utilisateur, anticiper les différents cas de figure pour trouver quel serait le bon chorum et nombre de fragments à générer, comment amener l'utilisateur à faire ce qu'il le sécurise sans avoir à lui expliquer toute la compléxite du dispositif... un modèle très avancé sera nécessaire pour cette étude.
- **Q7** — Dossiers chiffrables (§ 5.2) : seulement des dossiers du Drive personnel créés par l'utilisateur ; refusés : racine, dossiers partagés ou de drives partagés, imbrication, dossiers alimentés par le serveur ou d'autres applications (connecteurs « Administratif », sauvegarde photos du mobile, Notes, pièces jointes de Mail, « Récupérés ») ; et proposer à la création de la phrase secrète un dossier vide « Dossier chiffré » à la racine ?
  - *Recommandation* : oui aux règles ; oui à la proposition d'un dossier vide (refusable).
  - <u>**Réponse**</u> : ok, mais ça veut dire que tu n'envisages pas dans cette étude de voir comment gérer le partage d'un répertoire chiffré ? ça m'embête, ça me parait trop important (j'ai peut être dit l'inverse avant, mais je me rends compte que sans ça, le E2EE est peut utile commercialement)
- **Q8** — Chiffrer un dossier existant (§ 5.3 P2) : rapport préalable (durée, quota doublé, historique et liens perdus) ; **deux moyens de déverrouillage exigés** avant de commencer (phrase + clé de secours ou deuxième appareil) même si la clé de secours n'est pas imposée pour un dossier neuf ; originaux en clair **gardés cachés 14 jours** (période de grâce contre l'oubli de la phrase) puis détruits avec leurs versions. La période de grâce laisse le clair chez l'opérateur deux semaines de plus (il l'avait déjà depuis des années).
  - *Recommandation* : oui aux trois.
  - <u>**Réponse**</u> : ok, précise moi pourquoi on perdrait l'historique : on ne peut pas chiffre les historiques ? pas l'api pour ? ça me va des les perdre, il faut juste le dire à l'utilisateur.
- **Q9** — Nom de la racine d'un dossier chiffré (§ 7.1) : en clair (on le retrouve sur Twake web, avec un conseil « choisissez un nom neutre ») ; tout ce qui est dedans est chiffré.
  - *Recommandation* : en clair, avec le conseil.
  - <u>**Réponse**</u> : ok
- **Q10** — Windows (§ 7.3) : Cloud Files impose des fichiers téléchargés en clair sur le disque. (a) l'accepter pendant le déverrouillage, vider ces fichiers au verrouillage, interdire « toujours conserver » sur un dossier chiffré, signaler l'absence de BitLocker ; (b) un autre système de fichiers (WinFsp) pour les dossiers chiffrés, beaucoup plus lourd. Cela s'écarte de la spec (« rien en clair sur le disque »).
  - *Recommandation* : (a).
  - <u>**Réponse**</u> : je comprends pas : twake desktop ng utilise un vfs : donc le contenu du fichier peut être mis en cache sur disque chiffré, et déchiffré à la volée, non ?
- **Q11** — Noms dans la base locale et les journaux (§ 7.3) : (a) noms des dossiers chiffrés stockés chiffrés dans la base, déchiffrés en mémoire, journaux avec des identifiants seulement ; (b) noms en clair dans la base (fichier 0600) et chiffrement du disque exigé.
  - *Recommandation* : (a) ; les journaux sans noms dans les deux cas.
  - <u>**Réponse**</u> : a
- **Q12** — Post-quantique (§ 7.4) : les fichiers restent stockés des années ; un attaquant qui les enregistre aujourd'hui pourrait casser X25519 plus tard. Utiliser dès la v1 les destinataires hybrides ML-KEM + X25519 d'age 1.3 si la crate Rust les prend en charge au moment du prototype (sinon X25519 et migration par nouvelle époque) ?
  - *Recommandation* : oui.
  - <u>**Réponse**</u> : oui
- **Q13** — Organisations (Twake Workplace, § 10) : un administrateur attend de pouvoir récupérer les fichiers d'un salarié parti, ce que le « sans séquestre » interdit. Proposition : fonction **désactivable par contexte** et désactivée par défaut sur les contextes B2B tant que ce n'est pas décidé ; type d'enveloppe « organisation » réservé dans le format ; si un jour une enveloppe d'organisation existe, l'utilisateur le voit avant de chiffrer. Décision produit et juridique : qui la prend ?
  - *Recommandation* : oui à la réserve dans le format et à l'interrupteur par contexte ; v1 ciblée sur les espaces personnels ; la question B2B remontée à Linagora (produit, juridique).
  - <u>**Réponse**</u> : c'est un sujet à approfondir, il faut en discuter, peux tu détailler les cas d'usage et la fonction désactivable que tu proposes que je ne comprends pas dans ce que tu dis.
- **Q14** — Verrouillage par défaut (§ 5.3 P3) : au lieu de « 15 min d'inactivité » (spec), verrouiller au verrouillage de la session ou à la mise en veille, et après 4 h d'inactivité ; jamais pendant qu'un fichier chiffré est ouvert ; déverrouillage rapide par Windows Hello pendant 24 h après une saisie complète ; option « garder déverrouillé sur cet appareil » désactivée par défaut ; un seul verrou pour tous les dossiers en v1. Une phrase secrète à retaper toutes les 15 minutes pousserait à « garder déverrouillé » en permanence.
  - *Recommandation* : oui.
  - <u>**Réponse**</u> : oui
- **Q15** — Twake web et mobile (§ 5.3 P8) : sans aucune adaptation, ils montrent des fichiers illisibles que les utilisateurs supprimeront, déplaceront ou partageront. Demander à l'équipe Drive web / mobile une petite adaptation côté client (lire `metadata.twake_encrypted` : cadenas, éléments masqués, envoi / renommage / déplacement / partage bloqués), comme **dépendance de la diffusion** (pas du prototype) ?
  - *Recommandation* : oui ; je rédige la demande quand tu valides.
  - <u>**Réponse**</u> : on va plutot implémenter ça nous meme dans twake drive ng, met en todo de spécifier ça quand on en sera là.
- **Q16** — Tailles des fichiers : elles restent visibles à quelques octets près. Bourrage des contenus (coût en place) en v1 ? (Les noms, eux, seraient bourrés par tranches de 16 octets, coût nul.)
  - *Recommandation* : non en v1 pour les contenus ; format prêt.
  - <u>**Réponse**</u> : ok (qu'est ce que "bourrer" ?)
- **Q17** — Twake Pass : pour qu'il n'y ait vraiment qu'un secret, Pass devrait devenir client du trousseau (sa clé gardée dans le trousseau). Faut-il associer l'équipe Pass dès maintenant (leur soumettre le format et l'étude du partage) ?
  - *Recommandation* : oui, après ta validation de l'étude ; dis-moi qui contacter ou transmets toi-même.
  - <u>**Réponse**</u> : ils sont en train de revoir T Pass, on verra ça plus tard avec eux, mais note de le faire.
