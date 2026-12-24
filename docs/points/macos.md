# Point d'étape — chantier « macos »

_Fichier de décisions entre Ben et la session du chantier « macos » (créé le 2026-12-24). Ben répond directement dans ce fichier, sur les lignes « Réponse » (« ok » valide la recommandation). Règles de format : listes à puces (pas de tableaux), aucun retour à la ligne à l'intérieur d'un paragraphe ou d'une puce, une section numérotée par passage._

## 1. Objet du chantier

- Livrer la version macOS (lot 10, issue 15) : extension File Provider et `twake-core` par UniFFI, en suivant `guides/portage-macos.md`.
- Ordre prévu : lever le doute de faisabilité, écrire l'ADR de conception, puis le squelette, le branchement de l'application et la parité avec Linux et Windows.

## 2. Ce qui a été fait

- **Faisabilité démontrée** (2026-12-24) : un prototype jetable (`prototypes/macos-file-provider`) tourne dans le Finder d'un Mac Apple Silicon, sous macOS 27.2.1, en lecture, en écriture, hors ligne et avec deux comptes. Mesures et mode d'emploi : `prototypes/macos-file-provider/NOTES.md`.
- **Limite de l'essai** : tout s'est fait contre un faux serveur local. Un vrai serveur Twake, le Trousseau, la notarisation, Intel et les macOS plus anciens ne sont pas vérifiés.
- **À trancher dans l'ADR** : l'extension s'arrête quelques secondes après sa dernière activité, donc l'écoute du serveur doit vivre ailleurs (dans l'application, ou dans un service de son paquet) ; journal des suppressions à enregistrer dans la base ; verrou entre processus autour de la synchro ; transport entre l'application et l'extension (XPC et socket Unix fonctionnent tous les deux).

## 3. Questions pour Ben

- **Q1** — Un espace Twake de test pour le Mac, afin de passer du faux serveur local à un vrai serveur ?
  - *Recommandation* : un espace à part sur ton instance de test (par exemple `mac`), comme `winui` pour Windows, pour ne gêner aucun autre chantier.
  - <u>**Réponse**</u> :
- **Q2** — Quelle équipe Apple signe l'application ? Son identifiant entre dans le conteneur partagé entre l'application et l'extension et dans l'accès au Trousseau : en changer plus tard obligerait les utilisateurs à se reconnecter et à resynchroniser.
  - *Recommandation* : l'équipe Linagora (choix de Michel-Marie, le 2026-12-24).
  - <u>**Réponse**</u> :
