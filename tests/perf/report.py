#!/usr/bin/env python3
"""Markdown summary (French, for docs/environnement/mesures-performances.md) of a results.json written by
tests/core/bench_large.py. Usage: report.py <results.json>"""
import json
import sys

r = json.load(open(sys.argv[1]))
mb = lambda kb: f"{kb / 1024:.0f} Mo"
ok = lambda b: "oui" if b else "**NON**"
rows = []


def row(what, value, threshold="", passed=None):
    rows.append(f"| {what} | {value} | {threshold} | {'' if passed is None else ok(passed)} |")


a, a2, b, c = r.get("a_initial_sync"), r.get("a2_service_first_sync"), r.get("b_restart_no_change"), r.get("c_1000_changes")
if a:
    row("(a) synchro initiale, commande `sync` (100 000 éléments)", f"{a['seconds']:.1f} s, pic {mb(a['process']['max_rss_kb'])}",
        "< 60 s (< 5 min au départ)", a["seconds"] < 60)
if a2:
    p = a2["process_at_up_to_date"]
    row("(a) synchro initiale par le service (`mount`, base vide) → « à jour »", f"{a2['seconds_to_up_to_date']:.1f} s, "
        f"pic {mb(p['hwm_kb'])}, {mb(a2['process_idle_5s']['rss_kb'])} au repos", "< 60 s", a2["seconds_to_up_to_date"] < 60)
if b:
    row("(b) redémarrage sans changement → « à jour »", f"{b['seconds_to_up_to_date']:.2f} s, {mb(b['process_after']['rss_kb'])}",
        "< 5 s", b["seconds_to_up_to_date"] < 5)
if c:
    row(f"(c) {c['local']['changes'] + c['server']['changes']} changements (moitié poste hors ligne, moitié serveur) → à jour des deux côtés",
        f"{c['seconds_to_up_to_date']:.1f} s, arbre identique au serveur : {ok(c['check']['identical'])}", "< 30 s", c["pass"])
d = r.get("d_latency_realtime")
if d:
    s = d.get("create_mount", {})
    row("(d) en ligne : création sur le serveur visible dans le montage", f"médiane {s.get('median', '?')} s, max {s.get('max', '?')} s",
        "< 2 s", (s.get("max") or 99) < 2)
e = r.get("e_browse")
if e:
    for f in e["rpc"]["folders"]:
        t, dd = f["tree_list_files"], f["tree_list_dirs_only"]
        row(f"`tree.list` {f['label']} `{f['path']}` ({f['children']} éléments dont {f['child_folders']} dossiers)",
            f"avec fichiers : 1er {t['first_ms']} ms, p50 {t['p50_ms']} ms, p95 {t['p95_ms']} ms ; dossiers seuls : p50 {dd['p50_ms']} ms")
    row("`item.info` (200 fichiers au hasard)", f"p50 {e['rpc']['item_info']['p50_ms']} ms, p95 {e['rpc']['item_info']['p95_ms']} ms")
    dw = e.get("drive_window", {})
    if "first_screen_ms" in dw:
        fs_ = dw["first_screen_ms"]
        row(f"Fenêtre Drive hors ligne, `{dw['path']}` : ouverture du dossier (document du dossier, 1re page de dossiers et de fichiers)",
            f"{fs_['median']} ms (dont service {fs_['rpc_median']} ms) ; {fs_['files']} fichiers, {fs_['folders']} dossiers")
        al = dw["all_file_pages"]
        row("Fenêtre Drive hors ligne : défilement jusqu'au bout (pages de 100)", f"{al['pages']} pages, {al['ms']} ms ({al['per_page_ms']} ms/page)")
    w = e["fuse"]
    row(f"FUSE `ls -R` du montage entier ({w['entries']} entrées)", f"à froid {w['ls_R_cold_ms'] / 1000:.2f} s, à chaud {w['ls_R_warm_ms'] / 1000:.2f} s ; `ls -lR` à chaud {w['ls_lR_warm_ms'] / 1000:.2f} s")
    row("FUSE `find` du montage entier", f"à froid {w['find_cold_ms'] / 1000:.2f} s, à chaud {w['find_warm_ms'] / 1000:.2f} s ; `find -size +1k` {w['find_size_warm_ms'] / 1000:.2f} s")
    row("Redémarrages successifs → « à jour »", ", ".join(f"{x:.2f} s" for x in e["restart_to_up_to_date_s"]), "< 5 s", max(e["restart_to_up_to_date_s"]) < 5)
    row("Mémoire du service après les parcours", f"{mb(w['process_after_find']['rss_kb'])} (pic {mb(w['process_after_find']['hwm_kb'])})")
db = r.get("db_bytes_final") or (b or {}).get("db_bytes")
if db:
    row("Taille de la base SQLite", f"{db['total'] / 1e6:.0f} Mo")

print(f"Mesures du {r['date'][:10]}, instance `large`, latence ajoutée {r.get('network', {}).get('rtt_added_ms', 0)} ms aller-retour.\n")
print("| Mesure | Résultat | Seuil | Respecté |\n|---|---|---|---|")
print("\n".join(rows))
