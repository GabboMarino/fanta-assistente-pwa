#!/usr/bin/env python3
"""Test offline per scripts/update-snapshot.py (nessuna rete)."""
import importlib.util
import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("update_snapshot", ROOT / "scripts" / "update-snapshot.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

failures = []

def check(name, condition):
    print(("OK  " if condition else "FAIL"), name)
    if not condition:
        failures.append(name)

# Forma piatta {team, athlete, status, injury}
flat = mod.parse_espn_injuries({"injuries": [{
    "team": {"id": 114, "displayName": "Napoli"},
    "athlete": {"id": 123, "displayName": "Alex Meret"},
    "status": "Out",
    "injury": {"type": "Shoulder", "location": "Shoulder"},
    "returnDate": "2027-01-15T00:00Z",
}]})
check("forma piatta: 1 giocatore", len(flat) == 1)
check("forma piatta: out/0%", flat and flat[0]["status"] == "out" and flat[0]["starterProb"] == 0)
check("forma piatta: nome/squadra/id", flat and flat[0]["matchName"] == "Alex Meret"
      and flat[0]["team"] == "Napoli" and flat[0]["playerId"] == "123")

# Forma per squadra {team, injuries:[{athlete,status,details}]}
by_team = mod.parse_espn_injuries({"injuries": [{
    "team": {"id": 104, "displayName": "AS Roma"},
    "injuries": [{
        "athlete": {"id": 456, "displayName": "Manu Koné"},
        "status": "Questionable",
        "details": {"type": "Muscle", "detail": "Thigh", "returnDate": "2026-12-20T00:00Z"},
    }],
}]})
check("forma per squadra: dubbio 50%", len(by_team) == 1 and by_team[0]["status"] == "doubt"
      and by_team[0]["starterProb"] == 50)

# Forma per atleta {id, displayName, injuries:[...]} + Active ignorato
by_athlete = mod.parse_espn_injuries({"athletes": [
    {"id": 789, "displayName": "Moise Kean",
     "injuries": [{"status": "Out for season", "type": "Leg"}]},
    {"id": 790, "displayName": "Giocatore Sano",
     "injuries": [{"status": "Active"}]},
]})
check("forma per atleta: solo indisponibile", len(by_athlete) == 1
      and by_athlete[0]["matchName"] == "Moise Kean" and by_athlete[0]["status"] == "out")


# Forma REALE endpoint ESPN: elemento-squadra {id, displayName, injuries:[{athlete,...}]}
real = mod.parse_espn_injuries({"injuries": [{
    "id": "114", "displayName": "Napoli",
    "injuries": [{
        "id": "555", "athlete": {"id": "999003", "displayName": "Alex Meret"},
        "status": "Out", "type": {"name": "Shoulder", "abbreviation": "SHO"},
        "details": {"side": "Left", "fantasyStatus": "Out",
                    "returnDate": "2027-01-15T00:00Z"},
        "shortComment": "Meret out",
    }],
}, {"id": "239", "displayName": "Torino", "injuries": []}]})
check("forma reale ESPN: 1 giocatore non squadra", len(real) == 1
      and real[0]["matchName"] == "Alex Meret" and real[0]["team"] == "Napoli"
      and real[0]["teamId"] == "114" and real[0]["status"] == "out")
check("forma reale ESPN: tipo leggibile", real and "Shoulder" in real[0]["reason"]
      and "object" not in real[0]["reason"])
check("vuoto ESPN riconosciuto", mod.espn_injuries_payload_recognized({"injuries": []}) is True)
check("formato sconosciuto non riconosciuto",
      mod.espn_injuries_payload_recognized({"foo": 1}) is False)

check("payload vuoto -> lista vuota", mod.parse_espn_injuries({"injuries": []}) == [])
check("payload strano -> lista vuota", mod.parse_espn_injuries({"foo": 1}) == [])

# Validazione catalogo
good = {"players": [{}] * 650, "teams": [{}] * 20, "standings": [{}] * 20}
bad = {"players": [{}] * 10, "teams": [{}] * 3, "standings": []}
check("catalogo valido", mod.validate_catalog(good) == [])
check("catalogo incompleto respinto", len(mod.validate_catalog(bad)) == 3)

# write_if_changed: timestamp da solo non riscrive; contenuto nuovo sì
with tempfile.TemporaryDirectory() as tmp:
    path = Path(tmp) / "data.json"
    check("prima scrittura", mod.write_if_changed(path, {"fetchedAt": "t1", "players": [1]}) is True)
    check("solo timestamp cambiato: nessuna riscrittura",
          mod.write_if_changed(path, {"fetchedAt": "t2", "players": [1]}) is False)
    check("contenuto cambiato: riscrive",
          mod.write_if_changed(path, {"fetchedAt": "t3", "players": [1, 2]}) is True)
    check("file finale corretto", json.loads(path.read_text())["players"] == [1, 2])

# Mesi stagione Aug-May
months = mod.season_months()
check("mesi stagione 10 valori", len(months) == 10 and months[0].endswith("08") and months[-1].endswith("05"))

if failures:
    print(f"\n{len(failures)} test falliti: {failures}")
    sys.exit(1)
print("\nTutti i test Python superati")
