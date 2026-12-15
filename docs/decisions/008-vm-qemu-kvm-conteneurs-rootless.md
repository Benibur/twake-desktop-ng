# 008 — VM de test : QEMU/KVM dans des conteneurs Docker rootless

_Date : 2026-12-13 — Statut : **accepté** par Ben le 2026-12-15 ; initialement proposé (environnement de test, § 7) Décidé par Ben le 2026-12-13 : espace disque accordé (environ 150 Go ; 295 Go libres vérifiés), Windows 11 en **version d'évaluation** (90 jours, à reconstruire automatiquement). VM du serveur limitées à Windows 11, Ubuntu 24.04 et Fedora (60 à 70 Go) ; autres distributions en conteneur ; le PC de Ben suit le canal de mise à jour automatique._

## Contexte
Les tests Windows 11 et Linux (bureau GNOME réel) demandent des VM sur le serveur, pilotables par
Claude Code et remises à zéro avant chaque test. Le serveur est partagé, sans sudo pour les agents,
avec Docker rootless. Vérifié : AMD-V, `/dev/kvm` ouvert dans un conteneur rootless avec `crun` et
`keep_original_groups` (méthode de l'ADR 002 d'AndroidBF), `qemu-img` présent sur l'hôte.

## Options
1. libvirt système ou `qemu:///session` : paquets et démon à installer par sudo.
2. Proxmox : distribution complète, incompatible avec le serveur.
3. VirtualBox ou VMware : modules noyau, sudo.
4. **QEMU/KVM dans une image de conteneur maison (`tdesk-qemu`), pilotée par QMP.**
5. dockur/windows : très pratique, mais mode rootless non documenté.

## Décision proposée
Option 4. Images de base construites sans intervention (Packer + `autounattend.xml` pour Windows,
autoinstall, kickstart et preseed pour Linux), jamais modifiées. Chaque campagne travaille sur un
disque différentiel qcow2 jetable. Consoles RDP publiées sur `127.0.0.1:8230-8239` seulement.

## Conséquences
- Aucune installation sur l'hôte ; tout est versionné dans `infra/vm/`.
- Environ 130 à 150 Go de disque (accord de Ben requis, règle des 20 Go).
- Licence Windows : version d'évaluation de 90 jours reconstruite chaque trimestre, ou licence Linagora.
- dockur/windows reste un plan B pour la première image Windows.
