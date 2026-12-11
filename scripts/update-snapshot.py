#!/usr/bin/env python3
"""Aggiorna automaticamente i dati pubblicati della Fantacalcio PWA.

Genera/aggiorna:
  - data/catalog-snapshot.json  (catalogo, statistiche, classifica, calendario ESPN)
  - data/espn-injuries.json     (infortuni dall'endpoint ESPN Serie A)

Uso:
  python3 scripts/update-snapshot.py              # catalogo + infortuni
  python3 scripts/update-snapshot.py --catalog-only
  python3 scripts/update-snapshot.py --injuries-only

Regole di sicurezza:
  - timeout e User-Agent espliciti, un retry;
  - validazione minima (giocatori >= 600, squadre = 20): risposte vuote o
    incomplete NON sovrascrivono i dati buoni già pubblicati;
  - scrittura atomica e solo se il contenuto cambia davvero (il solo
    timestamp non basta), così GitHub Actions committa solo cambiamenti reali;
  - ogni JSON dichiara fonte, URL e orario di recupero (UTC).
"""
import argparse
import json
import os
import sys
import time
import unicodedata
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

BASE = "https://site.api.espn.com/apis/site/v2/sports/soccer/ita.1"
STANDINGS = "https://site.api.espn.com/apis/v2/sports/soccer/ita.1/standings"
INJURIES_URL = f"{BASE}/injuries"
ROOT = Path(__file__).resolve().parents[1]
ROLE = {"G": "P", "D": "D", "M": "C", "F": "A"}
MIN_PLAYERS = 600
EXPECTED_TEAMS = 20


def now_iso():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def get_json(url, timeout=30, retries=1):
    last_error = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, headers={
                "User-Agent": "Mozilla/5.0 (Fantacalcio PWA auto-update; +https://github.com)",
                "Accept": "application/json",
            })
            with urllib.request.urlopen(req, timeout=timeout) as response:
                return json.load(response)
        except Exception as exc:  # rete, HTTP, JSON non valido
            last_error = exc
            if attempt < retries:
                time.sleep(2)
    raise RuntimeError(f"GET {url} fallita: {last_error}")


def read_json(path):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except Exception:
        return None


def write_if_changed(path, payload, ignore_keys=("fetchedAt", "generatedAt")):
    """Scrive solo se il contenuto (timestamp esclusi) è cambiato. Ritorna True se scritto."""
    path = Path(path)
    previous = read_json(path)
    def strip(data):
        if not isinstance(data, dict):
            return data
        return {k: v for k, v in data.items() if k not in ignore_keys}
    if previous is not None and strip(previous) == strip(payload):
        print(f"Nessun cambiamento reale: {path.name} non riscritto")
        return False
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp, path)
    print(f"Scritto {path}")
    return True


def stat_map(athlete):
    out = {}
    cats = (((athlete.get("statistics") or {}).get("splits") or {}).get("categories") or [])
    for cat in cats:
        for stat in cat.get("stats") or []:
            out[stat.get("name")] = stat.get("value") or 0
    return out


def season_months(now=None):
    """Mesi Aug–May della stagione in corso, per il calendario completo."""
    now = now or datetime.now(timezone.utc)
    start_year = now.year if now.month >= 8 else now.year - 1
    months = []
    year, month = start_year, 8
    for _ in range(10):
        months.append(f"{year}{month:02d}")
        month += 1
        if month > 12:
            month = 1
            year += 1
    return months


def fetch_catalog(previous=None):
    teams_payload = get_json(f"{BASE}/teams?limit=100")
    teams, players, season = [], [], None
    for entry in teams_payload["sports"][0]["leagues"][0]["teams"]:
        team = entry["team"]
        teams.append({"id": str(team["id"]), "name": team["displayName"],
                      "abbreviation": team.get("abbreviation", "")})
        roster = get_json(f"{BASE}/teams/{team['id']}/roster")
        season = roster.get("season") or season
        for athlete in roster.get("athletes") or []:
            stats = stat_map(athlete)
            pos = (athlete.get("position") or {}).get("abbreviation", "")
            players.append({
                "id": str(athlete["id"]),
                "name": athlete.get("displayName") or athlete.get("fullName"),
                "team": team["displayName"],
                "teamId": str(team["id"]),
                "role": ROLE.get(pos, "C"),
                "age": athlete.get("age"),
                "jersey": athlete.get("jersey", ""),
                "appearances": stats.get("appearances", 0),
                "subIns": stats.get("subIns", 0),
                "goals": stats.get("totalGoals", 0),
                "assists": stats.get("goalAssists", 0),
                "yellowCards": stats.get("yellowCards", 0),
                "redCards": stats.get("redCards", 0),
                "ownGoals": stats.get("ownGoals", 0),
                "saves": stats.get("saves", 0),
                "goalsConceded": stats.get("goalsConceded", 0),
                "espnInjuries": athlete.get("injuries") or [],
            })
    standings = []
    try:
        payload = get_json(STANDINGS)
        entries = payload["children"][0]["standings"]["entries"]
        for entry in entries:
            stats = {s["name"]: s.get("value") for s in entry.get("stats") or []}
            standings.append({
                "team": entry["team"]["displayName"],
                "teamId": str(entry["team"]["id"]),
                "rank": stats.get("rank"),
                "points": stats.get("points"),
                "played": stats.get("gamesPlayed"),
                "goalDiff": stats.get("pointDifferential"),
            })
        standings.sort(key=lambda row: row["rank"] or 99)
    except Exception as exc:
        print(f"::warning::Classifica non disponibile ({exc}): mantengo la precedente se esiste")
        standings = (previous or {}).get("standings") or []
    fixtures, seen = [], set()
    for ym in season_months():
        try:
            payload = get_json(f"{BASE}/scoreboard?dates={ym}")
        except Exception as exc:
            print(f"::warning::Calendario {ym} non disponibile: {exc}")
            continue
        for event in payload.get("events") or []:
            if event["id"] in seen:
                continue
            seen.add(event["id"])
            competitors = (event.get("competitions") or [{}])[0].get("competitors") or []
            home = next((c for c in competitors if c.get("homeAway") == "home"), {})
            away = next((c for c in competitors if c.get("homeAway") == "away"), {})
            fixtures.append({
                "id": str(event["id"]),
                "date": event.get("date"),
                "homeTeam": (home.get("team") or {}).get("displayName", ""),
                "awayTeam": (away.get("team") or {}).get("displayName", ""),
                "homeScore": home.get("score"),
                "awayScore": away.get("score"),
                "status": (((event.get("status") or {}).get("type") or {}).get("description") or ""),
            })
    fixtures.sort(key=lambda row: row["date"] or "")
    if len(fixtures) < 100 and (previous or {}).get("fixtures"):
        print("::warning::Calendario incompleto: mantengo quello precedente")
        fixtures = previous["fixtures"]
    return {
        "source": "ESPN public API — Italian Serie A (ita.1)",
        "sourceUrl": f"{BASE}/teams",
        "fetchedAt": now_iso(),
        "season": season,
        "teams": teams,
        "players": players,
        "standings": standings,
        "fixtures": fixtures,
    }


def validate_catalog(snapshot):
    errors = []
    if len(snapshot.get("players") or []) < MIN_PLAYERS:
        errors.append(f"giocatori {len(snapshot.get('players') or [])} < {MIN_PLAYERS}")
    if len(snapshot.get("teams") or []) != EXPECTED_TEAMS:
        errors.append(f"squadre {len(snapshot.get('teams') or [])} != {EXPECTED_TEAMS}")
    if not snapshot.get("standings"):
        errors.append("classifica vuota")
    return errors


def normalize_text(value):
    text = unicodedata.normalize("NFD", str(value or ""))
    text = "".join(ch for ch in text if unicodedata.category(ch) != "Mn")
    return " ".join("".join(ch if ch.isalnum() else " " for ch in text.lower()).split())


def map_status(raw):
    status = normalize_text(raw)
    if not status or status == "active":
        return None
    if any(word in status for word in ("out", "injured reserve", "suspend", "season")) or status == "ir":
        return ("out", 0)
    if "doubt" in status:
        return ("doubt", 25)
    if "question" in status or "day to day" in status:
        return ("doubt", 50)
    if "probable" in status:
        return ("probable_starter", 75)
    return ("doubt", 50)


def make_entry(player_id, name, team, team_id, raw_status, type_, detail, return_date, comment):
    mapped = map_status(raw_status)
    if not mapped or not name:
        return None
    status, prob = mapped
    bits = " — ".join(str(b) for b in (type_, detail) if b)
    reason = f"Segnalato da ESPN ({raw_status})" if raw_status else "Segnalato da ESPN"
    if bits:
        reason += f": {bits}"
    if return_date:
        reason += f" · rientro stimato {return_date}"
    if comment:
        reason += f" · {comment}"
    return {
        "playerId": str(player_id) if player_id else None,
        "matchName": name,
        "team": team or "",
        "teamId": str(team_id) if team_id else None,
        "status": status,
        "starterProb": prob,
        "reason": reason,
        "returnDate": return_date,
        "sourceIds": ["espn-injuries"],
        "origin": "espn",
    }


def espn_injuries_payload_recognized(payload):
    """Risposta ESPN valida anche se vuota (lista, o injuries/athletes lista)."""
    return isinstance(payload, list) or (
        isinstance(payload, dict)
        and (isinstance(payload.get("injuries"), list) or isinstance(payload.get("athletes"), list)))


def parse_espn_injuries(payload):
    """Parsing difensivo delle forme note dell'endpoint ESPN /injuries."""
    entries = []

    def from_injury(base, injury):
        if not isinstance(injury, dict):
            return
        details = injury.get("details") or {}
        def type_name(value):
            return (value.get("name") or value.get("abbreviation")) if isinstance(value, dict) else value
        entry = make_entry(
            base.get("playerId"), base.get("name"), base.get("team"), base.get("teamId"),
            injury.get("status") or details.get("fantasyStatus") or base.get("rawStatus"),
            type_name(injury.get("type")) or type_name(details.get("type")) or injury.get("typeDetail"),
            details.get("detail") if details.get("detail") != type_name(details.get("type"))
            else injury.get("detail") or details.get("side"),
            injury.get("returnDate") or details.get("returnDate") or base.get("returnDate"),
            injury.get("shortComment") or base.get("comment"),
        )
        if entry:
            entries.append(entry)

    roots = []
    if isinstance(payload, list):
        roots += payload
    if isinstance(payload, dict):
        if isinstance(payload.get("injuries"), list):
            roots += payload["injuries"]
        if isinstance(payload.get("athletes"), list):
            roots += payload["athletes"]
    for item in roots:
        if not isinstance(item, dict):
            continue
        team = item.get("team") or {}
        team_name = team.get("displayName") or team.get("name") or item.get("teamName") or ""
        team_id = team.get("id") or item.get("teamId")
        if isinstance(item.get("athlete"), dict) and (item.get("status") or item.get("injury")):
            athlete = item["athlete"]
            from_injury({
                "playerId": athlete.get("id"),
                "name": athlete.get("displayName") or athlete.get("fullName"),
                "team": team_name, "teamId": team_id,
                "rawStatus": item.get("status"), "returnDate": item.get("returnDate"),
                "comment": item.get("shortComment"),
            }, item.get("injury") or {"status": item.get("status")})
            continue
        # Forma reale endpoint: elemento-squadra {id, displayName, injuries:[{athlete,...}]}
        # prima della forma per atleta, altrimenti la squadra diventa un "giocatore".
        if isinstance(item.get("injuries"), list) and item.get("displayName") and \
                any(isinstance(sub, dict) and sub.get("athlete") for sub in item["injuries"]):
            for sub in item["injuries"]:
                if not isinstance(sub, dict) or not isinstance(sub.get("athlete"), dict):
                    continue
                athlete = sub["athlete"]
                from_injury({
                    "playerId": athlete.get("id"),
                    "name": athlete.get("displayName") or athlete.get("fullName"),
                    "team": item["displayName"], "teamId": item.get("id"),
                    "rawStatus": sub.get("status"), "returnDate": sub.get("returnDate"),
                    "comment": sub.get("shortComment"),
                }, sub)
            continue
        if isinstance(item.get("injuries"), list) and (item.get("displayName") or item.get("fullName")):
            for injury in item["injuries"]:
                from_injury({
                    "playerId": item.get("id"),
                    "name": item.get("displayName") or item.get("fullName"),
                    "team": team_name, "teamId": team_id,
                }, injury)
            continue
        nested = item.get("injuries") if isinstance(item.get("injuries"), list) else \
            item.get("athletes") if isinstance(item.get("athletes"), list) else []
        for sub in nested:
            if not isinstance(sub, dict):
                continue
            athlete = sub.get("athlete") if isinstance(sub.get("athlete"), dict) else sub
            base = {
                "playerId": athlete.get("id"),
                "name": athlete.get("displayName") or athlete.get("fullName"),
                "team": team_name or (athlete.get("team") or {}).get("displayName", ""),
                "teamId": team_id,
                "rawStatus": sub.get("status"),
                "returnDate": sub.get("returnDate"),
                "comment": sub.get("shortComment"),
            }
            if isinstance(sub.get("injuries"), list) and sub["injuries"]:
                for injury in sub["injuries"]:
                    from_injury(base, injury)
            else:
                from_injury(base, sub.get("injury") or sub)
    severity = {"out": 0, "doubt": 1, "probable_bench": 2, "ballottaggio": 3, "probable_starter": 4}
    by_key = {}
    for entry in entries:
        key = entry["playerId"] or f"{normalize_text(entry['matchName'])}|{normalize_text(entry['team'])}"
        previous = by_key.get(key)
        if previous is None or severity[entry["status"]] < severity[previous["status"]]:
            by_key[key] = entry
    return sorted(by_key.values(), key=lambda e: (e["team"], e["matchName"]))


def update_catalog():
    path = ROOT / "data" / "catalog-snapshot.json"
    previous = read_json(path)
    snapshot = fetch_catalog(previous)
    errors = validate_catalog(snapshot)
    if errors:
        print(f"::error::Catalogo ESPN non valido ({'; '.join(errors)}): NON sovrascrivo i dati buoni")
        return False
    changed = write_if_changed(path, snapshot)
    print(f"Catalogo: {len(snapshot['players'])} giocatori, {len(snapshot['teams'])} squadre, "
          f"{len(snapshot['standings'])} righe classifica, {len(snapshot['fixtures'])} partite"
          f"{' (aggiornato)' if changed else ' (invariato)'}")
    return True


def update_injuries():
    path = ROOT / "data" / "espn-injuries.json"
    previous = read_json(path) or {}
    payload = get_json(INJURIES_URL)
    players = parse_espn_injuries(payload)
    if not players:
        if previous.get("players"):
            print("::warning::Endpoint ESPN injuries vuoto/non riconosciuto: mantengo l'ultimo elenco buono pubblicato")
            return True  # dati buoni preservati: non è un fallimento da bloccare
        if espn_injuries_payload_recognized(payload):
            # ESPN ha risposto bene ma segnala 0 infortunati: pubblica un file
            # vuoto con timestamp, cosi' l'app lo dichiara senza sembrare un errore.
            document = {
                "source": "ESPN public API — infortuni Serie A (endpoint injuries)",
                "sourceUrl": INJURIES_URL,
                "fetchedAt": now_iso(),
                "generatedAt": now_iso(),
                "note": "ESPN non segnala infortunati in questo momento (0). "
                        "L'app usa lo snapshot curato data/availability.json.",
                "players": [],
            }
            write_if_changed(path, document)
            print("Infortuni ESPN: 0 giocatori segnalati (risposta valida vuota, file aggiornato)")
            return True
        print("::warning::Endpoint ESPN injuries formato non riconosciuto e nessun elenco precedente")
        return False
    document = {
        "source": "ESPN public API — infortuni Serie A (endpoint injuries)",
        "sourceUrl": INJURIES_URL,
        "fetchedAt": now_iso(),
        "generatedAt": now_iso(),
        "note": "Generato automaticamente da scripts/update-snapshot.py (GitHub Actions). "
                "Lo snapshot curato data/availability.json ha precedenza dove più specifico.",
        "players": players,
    }
    changed = write_if_changed(path, document)
    print(f"Infortuni ESPN: {len(players)} giocatori segnalati{' (aggiornato)' if changed else ' (invariato)'}")
    return True


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog-only", action="store_true")
    parser.add_argument("--injuries-only", action="store_true")
    args = parser.parse_args(argv)
    results = []
    if not args.injuries_only:
        try:
            results.append(("catalogo", update_catalog()))
        except Exception as exc:
            print(f"::error::Aggiornamento catalogo fallito, dati precedenti preservati: {exc}")
            results.append(("catalogo", False))
    if not args.catalog_only:
        try:
            results.append(("infortuni", update_injuries()))
        except Exception as exc:
            print(f"::error::Aggiornamento infortuni fallito, dati precedenti preservati: {exc}")
            results.append(("infortuni", False))
    # Successo se almeno una parte è andata bene o ha preservato dati buoni;
    # fallimento totale solo se tutto è fallito.
    if results and not any(ok for _, ok in results):
        print("Aggiornamento automatico fallito in tutte le parti: nessun file sovrascritto")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
