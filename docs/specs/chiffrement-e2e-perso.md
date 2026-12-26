# Spécification — Chiffrement de bout en bout côté client (« coffre personnel »)

_Version 0.2 — 2026-12-22 — Statut : orientations validées par Ben le 2026-12-22 (voir § 11). Chantier prévu dans
une discussion dédiée. Première version **sans partage** : chiffrement pour soi seul._

## 1. But

Permettre à l'utilisateur de garder dans son Twake Drive des fichiers que **ni la plateforme ni son opérateur ne
peuvent lire**, tout en les utilisant normalement sur ses postes (dossier Twake Drive, éditeur Office local, hors
ligne), **sans rien changer au serveur** (cozy-stack n'est pas modifié ; il stocke des contenus opaques).

## 2. Modèle de menace

- **Protège contre** : lecture des contenus (et des noms, voir § 4) par la plateforme, son opérateur, un accès
  illégitime au stockage ou aux sauvegardes du serveur, une fuite de jeton OAuth.
- **Ne protège pas contre** : un poste compromis pendant que le coffre est déverrouillé ; l'analyse des
  **métadonnées visibles** (structure de l'arborescence, nombre d'éléments, tailles approximatives, dates,
  fréquence des modifications) ; la suppression ou la corruption des contenus par le serveur (détectée, pas évitée).
- **Perte du secret** : sans phrase de passe ni clé de secours, les données sont **définitivement perdues**.

## 3. Périmètre

**v1** : un ou plusieurs **coffres** (dossiers chiffrés) dans le Drive personnel ; contenus et noms chiffrés ;
déverrouillage par phrase de passe sur chaque poste ; clé de secours ; Linux et Windows (même cœur Rust) ;
édition Office locale ; recherche locale (si l'index chiffré est retenu, voir `index-plein-texte.md` Q4).

**Hors v1** : partage d'un coffre ou d'un fichier chiffré (clés par destinataire), drives partagés, accès depuis
Drive web ou mobile (ils voient des noms et contenus illisibles), rotation de la clé maîtresse,
clés matérielles (FIDO2 / YubiKey), chiffrement de tout le Drive.

## 4. Choix de conception à trancher (recommandation en gras)

| Sujet | Options | Recommandation |
|---|---|---|
| Unité chiffrée | tout le Drive ; **un dossier « coffre »** ; fichier par fichier | **Coffre** : modèle mental simple (comme Cryptomator ou le coffre-fort de OneDrive), coexistence avec le reste du Drive. |
| Noms | en clair ; **chiffrés** | **Chiffrés** (le nom révèle souvent autant que le contenu). Structure des dossiers visible. |
| Format des contenus | maison ; **age** (format ouvert, crate `age`) | **age** (X25519 + ChaCha20-Poly1305 par blocs de 64 Kio, lecture à accès aléatoire possible) : l'utilisateur peut déchiffrer ses fichiers **sans notre application** (outil `rage`), ce qui évite l'enfermement. |
| Chiffrement des noms | aléatoire ; déterministe (AES-SIV, comme Cryptomator) | à évaluer au prototype : déterministe évite des renommages inutiles côté serveur mais fuit l'égalité des noms dans un même dossier ; plafond de 255 octets après encodage à vérifier. |
| Conservation de la clé sur le poste | mémoire seulement (verrouillage auto) ; **trousseau du système, option « garder déverrouillé sur cet appareil »** | trousseau en option, verrouillage auto par défaut après inactivité (Q4). |

## 5. Gestion des clés

- **Clé maîtresse** du coffre : 256 bits aléatoires (identité age X25519), générée sur le premier poste.
- **Enveloppes** stockées **sur le serveur** dans un fichier du coffre (`.twake-coffre.json`, illisible sans
  secret) pour que les autres postes puissent déverrouiller :
  - clé maîtresse chiffrée par une clé dérivée de la **phrase de passe** (Argon2id, paramètres forts et stockés) ;
  - clé maîtresse chiffrée par une **clé de secours** (affichée et à imprimer une seule fois à la création).
- **Changer de phrase de passe** : on réenveloppe seulement la clé maîtresse (immédiat, aucun fichier rechiffré).
- La phrase de passe et la clé maîtresse ne quittent **jamais** le poste en clair ; jamais dans les journaux.

## 6. Intégration au moteur de synchro

- Le chiffrement se fait **à la frontière réseau du service** : le serveur ne reçoit que des contenus age et des
  noms chiffrés ; le dossier Twake Drive montre les noms et contenus **en clair** quand le coffre est déverrouillé.
- **Cache et dossier « en attente d'envoi »** : contenus gardés **chiffrés** sur le disque ; déchiffrement à la
  lecture (accès aléatoire par blocs) ; rien en clair sur le disque hors des fichiers ouverts par les applications.
- **Empreintes** : l'empreinte md5 vue par le serveur est celle du contenu chiffré ; le service garde en plus
  l'empreinte du contenu en clair pour détecter les vrais changements (un même contenu rechiffré ne repart pas).
- **Conflits, corbeille, déplacements, « Récupérés »** : mêmes règles qu'ailleurs, sur les noms chiffrés ; les
  copies de conflit ont un nom chiffré.
- **Coffre verrouillé** : le dossier est visible mais vide, avec un élément « Déverrouiller le coffre… » ; les
  changements distants sont suivis (métadonnées), les contenus restent chiffrés ; une écriture dans un coffre
  verrouillé est refusée.
- **Sortir un fichier du coffre** (déplacement vers le Drive normal) : action explicite avec avertissement (le
  fichier sera déchiffré et renvoyé en clair, nouvelle version) ; **entrer** dans le coffre : chiffré et renvoyé,
  la version en clair est supprimée du serveur **y compris son historique** (avertissement : les anciennes versions
  en clair existent tant qu'elles ne sont pas purgées ; à vérifier sur cozy-stack).
- **Partage** : refusé pour un élément du coffre (le service bloque ; l'interface l'explique).

## 7. Effets sur les autres fonctions

- **Éditeur Office** : toujours **en local** pour un document du coffre (le serveur OnlyOffice ne peut pas le lire),
  aucun mode collaboratif ; l'éditeur reçoit le contenu en clair du service, jamais du serveur.
- **Fenêtre Drive** : par l'interception, elle **peut** montrer les noms en clair et ouvrir les fichiers du coffre
  déverrouillé (étape 2) ; Drive web ailleurs montre des noms illisibles et un fichier `LISEZ-MOI` explique que le
  dossier est chiffré par Twake Desktop NG.
- **Vignettes, aperçus et recherche du serveur** : indisponibles pour le coffre ; recherche locale seulement.
- **Autres clients** (Drive web, mobile, cozy-desktop) : risque qu'ils renomment ou modifient des fichiers chiffrés
  → détecté (authentification age échoue), fichier mis de côté, jamais de perte silencieuse.

## 8. Exigences de qualité et tests

- Bibliothèques reconnues uniquement (age, argon2, chacha20poly1305 de RustCrypto) ; aucune primitive maison ;
  revue de sécurité externe avant toute diffusion hors test.
- Tests : aller-retour chiffrement/déchiffrement de gros fichiers (accès aléatoire), noms longs et non ASCII après
  chiffrement (plafond 255 octets), changement de phrase de passe, clé de secours, deuxième poste, coffre verrouillé
  pendant une synchro, fichier chiffré altéré sur le serveur, conflit dans le coffre, entrée / sortie du coffre,
  aucune donnée en clair sur le disque ni dans les journaux (recherche automatique), plantage pendant un envoi.
- Domaine « chiffrement » ajouté au catalogue des tests.

## 9. Étapes proposées

1. Prototype : format age + noms chiffrés + enveloppes sur la stack de test ; un coffre, Linux, sans Office.
2. Intégration complète au service (cache chiffré, verrouillage, conflits), Office local, Windows, fenêtre Drive.
3. Clé de secours imprimable, changement de phrase de passe, revue de sécurité, documentation utilisateur.

## 10. Questions pour Ben

- **Q1** Unité chiffrée : un dossier « coffre » plutôt que tout le Drive ? (coffre)
- **Q2** Noms chiffrés ? (oui)
- **Q3** Format age (déchiffrable sans notre application) ? (oui)
- **Q4** Garder le coffre déverrouillé sur un poste (trousseau du système), ou verrouillage automatique après
  inactivité par défaut ? (verrouillage auto par défaut, option pour rester déverrouillé)
- **Q5** Clé de secours obligatoire à la création ? (oui)
- **Q6** Stocker l'enveloppe de la clé aussi dans le gestionnaire de mots de passe Twake (Cozy Pass / Bitwarden)
  pour la récupération ? (plus tard, à étudier)
- **Q7** Préparer dès la v1 le format pour le futur partage (une enveloppe par destinataire) ? (oui, sans l'activer)

## 11. Décisions de Ben (2026-12-22)

- **Unité chiffrée** : l'utilisateur **choisit les dossiers** qu'il veut chiffrer (plusieurs coffres possibles). La
  vraie difficulté est le partage des clés et leur révocation : la v1 chiffre **uniquement pour l'utilisateur** ; un
  partage « à la Bitwarden » viendra plus tard.
- Noms chiffrés : oui. Format age : oui. Verrouillage automatique par défaut, option « rester déverrouillé sur ce
  poste » : oui.
- **Gestion des clés (clé de secours, récupération)** : à traiter proprement plus tard ; la v1 ne l'impose pas
  (risque de perte à afficher clairement à la création d'un coffre).
- Enveloppe dans le gestionnaire de mots de passe Twake : plus tard.
- Format prêt pour le partage : oui, mais **le partage exigera une étude solide d'architecture et de sécurité**
  avant toute implémentation.

## 12. Orientation à long terme (Ben, 2026-12-22)

Le coffre personnel est la première étape d'un basculement **progressif vers une architecture entièrement chiffrée de
bout en bout** : à terme, le serveur ne voit que des données chiffrées, y compris les données dérivées (index de
recherche, etc.), calculées seulement sur les postes.

## 13. Compatibilité avec le multi-compte (points de vigilance, 2026-12-26)

Le multi-compte est dans `main` depuis le 2026-12-24 (ADR 034, `specs/multi-compte.md`). Une vérification d'ensemble avec deux comptes (`perso` et `pro`) est prévue une fois ce chantier fusionné (étude détaillée : `specs/coffre-chiffre-etude.md` sur la branche du chantier) ; d'ici là, à garder en tête :

- **Un trousseau par compte** : chaque compte Twake (chaque espace) a ses dossiers chiffrés, son trousseau Twake, son secret et ses moyens de récupération ; rien n'est partagé entre comptes, même pour une même personne. Une clé d'un compte ne doit jamais servir à déchiffrer les données d'un autre.
- **Secrets sur le poste** : le coffre du système a déjà un élément par compte, choisi par `--instance` / `TWAKE_INSTANCE` (`core/crates/twake-core/src/secrets.rs`) ; les secrets du trousseau Twake (clé déverrouillée, option « rester déverrouillé ») doivent suivre la même règle, et le retrait d'un compte doit les effacer avec le reste (`removeAccount` dans `app/src/main/main.ts`, partie locale d'abord).
- **Verrouillage et déverrouillage** : par compte. La demande de phrase secrète, les notifications et l'élément « Déverrouiller… » doivent nommer le compte (libellé et couleur) dès qu'il y en a plusieurs ; verrouiller la session verrouille tous les comptes.
- **Cache et « en attente d'envoi »** : déjà séparés par compte (dossiers du service) ; les contenus chiffrés sur le disque y restent.
- **Index plein texte** : l'option d'indexer les dossiers chiffrés est à régler par compte (index par compte).
- **Éditeur et fenêtres d'applications** : le compte d'un document est celui du dossier qui le contient (déjà le cas pour l'éditeur Office) ; une fenêtre d'application ne doit recevoir que les fichiers déchiffrés de son propre compte.
- **Retrait d'un appareil, rotation de clé** : par compte ; le retrait d'un compte sur ce poste n'est pas le retrait de l'appareil des autres comptes.
- **Windows** : un seul compte pour l'instant (ADR 034, § Windows).
