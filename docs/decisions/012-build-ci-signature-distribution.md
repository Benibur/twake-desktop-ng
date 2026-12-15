# 012 — Build, CI, signature et distribution des versions de test

_Date : 2026-12-13 — Statut : **accepté** par Ben le 2026-12-15 ; initialement proposé (environnement de test, § 6 et § 10) Décidé par Ben le 2026-12-13 : **GitHub, sur son compte (`Benibur`), dépôt public** ; signature Windows et macOS reportée._

## Décision proposée
- **Build Linux** (deb, rpm, AppImage) sur le serveur, dans un conteneur Ubuntu 22.04 (glibc la plus ancienne).
- **Build Windows et macOS** sur une CI avec machines de chaque OS : GitHub Actions par défaut ; le Mac
  de test sert d'exécuteur auto-hébergé. Le choix de la forge (GitHub ou GitLab de Linagora) revient à Ben.
- **Signature** : certificat auto-signé de confiance dans les VM pour les versions internes ; pour les
  versions diffusées, Azure Artifact Signing ou un certificat OV (Windows) et Developer ID + notarisation (macOS).
- **Distribution** : page `builds.tdesk.dev.sonadresse.com` derrière Authelia ; flux de mise à jour
  `electron-updater` sur `updates.tdesk.dev.sonadresse.com`, hors SSO mais protégé par un jeton
  d'en-tête ; canaux `test` puis `stable`.

## Conséquences
- Les secrets de signature restent dans la CI ou dans `$HOME`.
- La mise à jour automatique sous macOS exige la signature Developer ID ; sous Windows, la signature
  doit être reconnue par la machine.
- Le PC de Ben joint directement la stack de test (vrai certificat).
