"use strict";
/* Fantacalcio PWA — vanilla JS, dati utente in localStorage.
   Catalogo: fetch live ESPN con fallback cache locale/snapshot incluso.
   Fantamedia, valore, probabilità e previsioni sono stime trasparenti
   dell'app calcolate dalle statistiche ESPN, non dati ufficiali Fantacalcio. */

const ESPN_BASE = "https://site.api.espn.com/apis/site/v2/sports/soccer/ita.1";
const ESPN_STANDINGS = "https://site.api.espn.com/apis/v2/sports/soccer/ita.1/standings";
const ESPN_INJURIES = `${ESPN_BASE}/injuries`;
const STORAGE_KEY = "fantacalcio-pwa-v1";
// Aggiornamento automatico: a ogni apertura e poi ogni 6 ore se l'app resta
// aperta (o quando torna visibile/online dopo almeno 6 ore). È un intervallo
// prudente: dati freschi senza martellare le fonti pubbliche.
const AUTO_REFRESH_MS = 6 * 60 * 60 * 1000;
const AVAILABILITY_STALE_MS = 5 * 24 * 60 * 60 * 1000;
const ROLE_ORDER = ["P", "D", "C", "A"];
const ROLE_LABEL = { P: "Portieri", D: "Difensori", C: "Centrocampisti", A: "Attaccanti" };
const MODULES = [
  { name: "4-3-3", D: 4, C: 3, A: 3 },
  { name: "3-4-3", D: 3, C: 4, A: 3 },
  { name: "4-4-2", D: 4, C: 4, A: 2 },
  { name: "3-5-2", D: 3, C: 5, A: 2 },
  { name: "5-3-2", D: 5, C: 3, A: 2 },
  { name: "4-5-1", D: 4, C: 5, A: 1 },
  { name: "5-4-1", D: 5, C: 4, A: 1 },
];
const DEFAULT_RULES = {
  bonusGol: 3, bonusAssist: 1, malusAmmonizione: -0.5, malusEspulsione: -1,
  bonusPortaInviolata: 1, malusGolSubito: -1, modificatoreDifesa: true,
  capitanoAttivo: true, sostituzioni: 5,
};
// Normalizza le regole salvate/importate: i dati vecchi in localStorage non
// hanno capitanoAttivo/sostituzioni e ricevono i default senza perdere
// rosa o regole esistenti; valori strani vengono riportati in un range sano.
function normalizeRules(rules) {
  const merged = { ...DEFAULT_RULES, ...(rules || {}) };
  merged.modificatoreDifesa = merged.modificatoreDifesa !== false;
  merged.capitanoAttivo = merged.capitanoAttivo !== false;
  const subs = Number(merged.sostituzioni);
  merged.sostituzioni = Number.isFinite(subs) ? clamp(Math.round(subs), 0, 11) : DEFAULT_RULES.sostituzioni;
  return merged;
}
const SECTIONS = [
  { group: "Principale", id: "home", label: "Home" },
  { group: "La mia squadra", id: "squad", label: "La mia squadra" },
  { group: "La mia squadra", id: "lineup", label: "Crea formazione" },
  { group: "La mia squadra", id: "notifications", label: "Notifiche rosa" },
  { group: "Decisioni", id: "trade", label: "Analizza scambio" },
  { group: "Decisioni", id: "auction", label: "Asta" },
  { group: "Decisioni", id: "market", label: "Mercato e statistiche" },
  { group: "Altro", id: "availability", label: "Infortunati e probabili" },
  { group: "Altro", id: "transparency", label: "Trasparenza e fonti" },
];

function normalizeText(value) {
  return String(value || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}
function clamp(value, min, max) { return Math.min(max, Math.max(min, value)); }
function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round((Number(value) || 0) * factor) / factor;
}
function fmt(value, digits = 2) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "n.d.";
  return Number(value).toLocaleString("it-IT", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
function fmtDate(value) {
  if (!value) return "dato non disponibile";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString("it-IT", { dateStyle: "medium", timeStyle: "short" });
}
function searchPlayers(players, query, role = "") {
  const tokens = normalizeText(query).split(" ").filter(Boolean);
  return (players || []).filter((player) => {
    if (role && (player.effectiveRole || player.role) !== role) return false;
    if (!tokens.length) return true;
    const haystack = normalizeText(`${player.name} ${player.team}`);
    return tokens.every((token) => haystack.includes(token));
  });
}
function availabilityFor(player, availability) {
  if (!availability || !Array.isArray(availability.players)) return null;
  const wanted = normalizeText(player.name);
  return availability.players.find((entry) =>
    (entry.playerId && String(entry.playerId) === String(player.id)) ||
    (normalizeText(entry.matchName) === wanted &&
      (!entry.team || normalizeText(entry.team) === normalizeText(player.team)))) || null;
}
/* ---- Infortuni ESPN: parsing difensivo + merge con lo snapshot curato ----
   L'endpoint /injuries di ESPN non è un'API ufficiale documentata e il formato
   può variare: accettiamo le forme note (lista per squadra con athletes[],
   lista piatta con athlete/injury, lista per atleta con injuries[]) e
   ignoriamo in sicurezza ciò che non riconosciamo. Lo snapshot curato
   data/availability.json (probabili, dubbi, ballottaggi, rientri Fantacalcio)
   ha sempre precedenza; ESPN aggiunge solo indisponibili non già presenti. */
function espnInjuryStatus(rawStatus) {
  const status = normalizeText(rawStatus);
  if (!status || status === "active") return null;
  if (/(out|injured reserve|ir|suspend|season)/.test(status)) return { status: "out", starterProb: 0 };
  if (/doubt/.test(status)) return { status: "doubt", starterProb: 25 };
  if (/(question|day to day|game time)/.test(status)) return { status: "doubt", starterProb: 50 };
  if (/probable/.test(status)) return { status: "probable_starter", starterProb: 75 };
  return { status: "doubt", starterProb: 50 };
}
function espnInjuryEntry({ playerId, name, team, teamId, rawStatus, type, detail, returnDate, comment }) {
  const mapped = espnInjuryStatus(rawStatus);
  if (!mapped || !name) return null;
  const bits = [type, detail].filter(Boolean).join(" — ");
  const reason = `Segnalato da ESPN${rawStatus ? ` (${rawStatus})` : ""}${bits ? `: ${bits}` : ""}` +
    `${returnDate ? ` · rientro stimato ${fmtDate(returnDate)}` : ""}` +
    `${comment ? ` · ${comment}` : ""}`;
  return {
    playerId: playerId ? String(playerId) : null,
    matchName: name,
    team: team || "",
    teamId: teamId ? String(teamId) : null,
    status: mapped.status,
    starterProb: mapped.starterProb,
    reason,
    returnDate: returnDate || null,
    sourceIds: ["espn-injuries"],
    origin: "espn",
  };
}
function parseEspnInjuries(payload) {
  const entries = [];
  const push = (entry) => { if (entry) entries.push(entry); };
  const fromInjury = (base, injury) => {
    if (!injury || typeof injury !== "object") return;
    const details = injury.details || {};
    const typeName = (value) => (value && typeof value === "object" ? value.name || value.abbreviation : value);
    push(espnInjuryEntry({
      ...base,
      rawStatus: injury.status || details.fantasyStatus || base.rawStatus,
      type: typeName(injury.type) || typeName(details.type) || injury.typeDetail || details.detail,
      detail: details.detail && details.detail !== typeName(details.type) ? details.detail
        : injury.detail || details.side,
      returnDate: injury.returnDate || details.returnDate || base.returnDate,
      comment: injury.shortComment || base.comment,
    }));
  };
  const roots = [];
  if (Array.isArray(payload)) roots.push(...payload);
  if (Array.isArray(payload?.injuries)) roots.push(...payload.injuries);
  if (Array.isArray(payload?.athletes)) roots.push(...payload.athletes);
  for (const item of roots) {
    if (!item || typeof item !== "object") continue;
    const team = item.team || {};
    const teamName = team.displayName || team.name || item.teamName || "";
    const teamId = team.id || item.teamId || null;
    // Forma piatta: {team, athlete, status, injury:{type,location}, returnDate}
    if (item.athlete && (item.status || item.injury)) {
      fromInjury({
        playerId: item.athlete.id, name: item.athlete.displayName || item.athlete.fullName,
        team: teamName, teamId, rawStatus: item.status, returnDate: item.returnDate,
        comment: item.shortComment,
      }, item.injury || { status: item.status });
      continue;
    }
    // Forma reale dell'endpoint: elemento-squadra {id, displayName, injuries:[{athlete,...}]}
    // Va riconosciuta PRIMA della forma per atleta, altrimenti la squadra
    // viene scambiata per un giocatore.
    if (Array.isArray(item.injuries) && item.displayName &&
        item.injuries.some((sub) => sub && typeof sub === "object" && sub.athlete)) {
      for (const sub of item.injuries) {
        if (!sub || typeof sub !== "object" || !sub.athlete) continue;
        fromInjury({
          playerId: sub.athlete.id,
          name: sub.athlete.displayName || sub.athlete.fullName,
          team: item.displayName, teamId: item.id,
          rawStatus: sub.status, returnDate: sub.returnDate, comment: sub.shortComment,
        }, sub);
      }
      continue;
    }
    // Forma per atleta: {id, displayName, team?, injuries:[...]}
    if (Array.isArray(item.injuries) && (item.displayName || item.fullName)) {
      for (const injury of item.injuries) {
        fromInjury({
          playerId: item.id, name: item.displayName || item.fullName, team: teamName, teamId,
        }, injury);
      }
      continue;
    }
    // Forma per squadra: {team, injuries:[{athlete, status, details...}]} o {team, athletes:[...]}
    const nested = Array.isArray(item.injuries) ? item.injuries : Array.isArray(item.athletes) ? item.athletes : [];
    for (const sub of nested) {
      if (!sub || typeof sub !== "object") continue;
      const athlete = sub.athlete || sub;
      const base = {
        playerId: athlete.id, name: athlete.displayName || athlete.fullName,
        team: teamName || athlete.team?.displayName || "", teamId,
        rawStatus: sub.status, returnDate: sub.returnDate, comment: sub.shortComment,
      };
      if (Array.isArray(sub.injuries) && sub.injuries.length) {
        for (const injury of sub.injuries) fromInjury(base, injury);
      } else {
        fromInjury(base, sub.injury || sub);
      }
    }
  }
  // Deduplica per giocatore tenendo lo stato più grave (out prima dei dubbi).
  const severity = { out: 0, doubt: 1, probable_bench: 2, ballottaggio: 3, probable_starter: 4 };
  const byKey = new Map();
  for (const entry of entries) {
    const key = entry.playerId || `${normalizeText(entry.matchName)}|${normalizeText(entry.team)}`;
    const previous = byKey.get(key);
    if (!previous || severity[entry.status] < severity[previous.status]) byKey.set(key, entry);
  }
  return [...byKey.values()];
}
function espnInjuriesPayloadRecognized(payload) {
  // Risposta ESPN valida anche se vuota: lista alla radice oppure
  // {injuries:[...]} / {athletes:[...]}. Diverso da formato sconosciuto.
  return Array.isArray(payload) || Array.isArray(payload?.injuries) || Array.isArray(payload?.athletes);
}
function espnInjuriesFromCatalog(players) {
  // Fallback: le rose ESPN includono già injuries[] per atleta.
  const entries = [];
  for (const player of players || []) {
    for (const injury of player.espnInjuries || []) {
      const entry = espnInjuryEntry({
        playerId: player.id, name: player.name, team: player.team, teamId: player.teamId,
        rawStatus: injury?.status,
        type: injury?.type || injury?.details?.type,
        detail: injury?.details?.detail,
        returnDate: injury?.returnDate || injury?.details?.returnDate,
        comment: injury?.shortComment,
      });
      if (entry) entries.push(entry);
    }
  }
  return parseEspnInjuries({ injuries: entries.map((entry) => ({
    athlete: { id: entry.playerId, displayName: entry.matchName },
    team: { id: entry.teamId, displayName: entry.team },
    status: entry.status === "out" ? "Out" : entry.status === "doubt" ? "Questionable" : "Probable",
    injury: { type: entry.reason },
    returnDate: entry.returnDate,
  })) });
}
function mergeAvailability(curated, espnEntries, espnMeta = {}) {
  const base = curated && typeof curated === "object" ? curated : { players: [], sources: [] };
  const curatedPlayers = (base.players || []).map((entry) => ({ origin: "curated", ...entry }));
  const curatedKeys = new Set(curatedPlayers.map((entry) =>
    `${normalizeText(entry.matchName)}|${normalizeText(entry.team || "")}`));
  const curatedNames = new Set(curatedPlayers.map((entry) => normalizeText(entry.matchName)));
  const added = (espnEntries || []).filter((entry) => {
    const key = `${normalizeText(entry.matchName)}|${normalizeText(entry.team || "")}`;
    // Lo snapshot curato ha precedenza: se il giocatore è già presente
    // (stesso nome, con o senza squadra coincidente) non lo duplichiamo.
    return !curatedKeys.has(key) && !curatedNames.has(normalizeText(entry.matchName));
  });
  const sources = [...(base.sources || [])];
  if (!sources.some((source) => source.id === "espn-injuries")) {
    sources.push({
      id: "espn-injuries",
      name: "ESPN — infortuni Serie A (endpoint injuries, aggiornamento automatico)",
      url: ESPN_INJURIES,
    });
  }
  return {
    ...base,
    players: [...curatedPlayers, ...added],
    sources,
    espnInjuriesAt: espnMeta.fetchedAt || null,
    espnInjuriesCount: (espnEntries || []).length,
    espnInjuriesAdded: added.length,
    espnInjuriesError: espnMeta.error || null,
    espnInjuriesNote: espnMeta.note || null,
    espnInjuriesOrigin: espnMeta.origin || null,
  };
}
function isAvailabilityStale(availabilityData, now = new Date()) {
  if (!availabilityData?.snapshotAt) return true;
  const age = now.getTime() - new Date(availabilityData.snapshotAt).getTime();
  return !Number.isFinite(age) || age > AVAILABILITY_STALE_MS;
}
function nextFixtureFor(player, fixtures, now = new Date()) {
  return (fixtures || [])
    .filter((fixture) => new Date(fixture.date) >= new Date(now.getTime() - 3 * 3600 * 1000))
    .filter((fixture) => fixture.homeTeam === player.team || fixture.awayTeam === player.team)
    .sort((a, b) => new Date(a.date) - new Date(b.date))[0] || null;
}
function computePlayer(player, context = {}) {
  const rules = normalizeRules(context.rules);
  const appearances = Number(player.appearances) || 0;
  const goals = Number(player.goals) || 0;
  const assists = Number(player.assists) || 0;
  const yellow = Number(player.yellowCards) || 0;
  const red = Number(player.redCards) || 0;
  const ownGoals = Number(player.ownGoals) || 0;
  const saves = Number(player.saves) || 0;
  const conceded = Number(player.goalsConceded) || 0;
  let fantamedia = null;
  if (appearances > 0) {
    let bonus = goals * rules.bonusGol + assists * rules.bonusAssist +
      yellow * rules.malusAmmonizione + red * rules.malusEspulsione + ownGoals * -2;
    if (player.role === "P") {
      // Porta inviolata non è nel feed: stimata in modo prudente da gol subiti
      // e parate. È dichiarata come stima in Trasparenza.
      bonus += conceded * rules.malusGolSubito + saves * 0.04;
    }
    fantamedia = round(6 + bonus / appearances);
  }
  const availability = availabilityFor(player, context.availability);
  const teamStanding = (context.standings || []).find((row) => row.team === player.team);
  const played = Number(teamStanding?.played) || 14;
  const startsApprox = Math.max(0, appearances - (Number(player.subIns) || 0));
  // Stima trasparente: quota di partenze da titolare quando è stato impiegato,
  // pesata per numero di presenze. Le probabili nello snapshot hanno precedenza.
  const startRate = appearances ? startsApprox / appearances : 0;
  const reliability = Math.min(1, appearances / 10);
  let starterProb = appearances === 0
    ? 5
    : clamp(Math.round(100 * (0.25 + 0.65 * startRate) * (0.55 + 0.45 * reliability)), 5, 98);
  void played;
  if (availability && Number.isFinite(Number(availability.starterProb))) {
    starterProb = Number(availability.starterProb);
  }
  const fixture = nextFixtureFor(player, context.fixtures, context.now || new Date());
  const opponent = fixture ? (fixture.homeTeam === player.team ? fixture.awayTeam : fixture.homeTeam) : null;
  const opponentRank = opponent ? (context.standings || []).find((row) => row.team === opponent)?.rank : null;
  const difficultyFactor = opponentRank ? (opponentRank <= 5 ? 0.92 : opponentRank >= 16 ? 1.05 : 1) : 1;
  const predictedNext = fantamedia === null || starterProb === 0
    ? 0
    : round(fantamedia * (0.55 + 0.45 * starterProb / 100) * difficultyFactor);
  let value = 1;
  if (fantamedia !== null) {
    value = 5 + Math.max(0, fantamedia - 5.8) * 35 + Math.min(14, appearances);
    if (player.age && player.age <= 24) value += 5;
    if (player.age && player.age >= 32) value -= 4;
    if (availability?.status === "out") value *= 0.35;
    else if (availability?.status === "doubt") value *= 0.75;
    else if (availability?.status === "probable_bench") value *= 0.65;
    value = Math.max(1, Math.round(value));
  }
  const previous = context.previousValues?.[player.id];
  const trendScore = previous && Number.isFinite(previous.value)
    ? round(value - previous.value, 1)
    : null;
  return {
    ...player,
    fantamedia,
    value,
    starterProb,
    predictedNext,
    availability,
    unavailable: availability?.status === "out",
    nextFixture: fixture,
    opponent,
    opponentRank,
    trendScore,
    trendLabel: trendScore === null ? "Dato non disponibile" : trendScore >= 3 ? "In crescita" : trendScore <= -3 ? "In calo" : "Stabile",
    score: predictedNext,
  };
}
function enrichPlayers(players, context) {
  return (players || []).map((player) => computePlayer(player, context));
}
function lineupForModule(squad, module, rulesInput) {
  const rules = normalizeRules(rulesInput);
  const available = squad.filter((player) => !player.unavailable && player.starterProb > 0);
  const byRole = {};
  for (const role of ROLE_ORDER) {
    byRole[role] = available
      .filter((player) => (player.effectiveRole || player.role) === role)
      .sort((a, b) => b.score - a.score || b.value - a.value);
  }
  const needed = { P: 1, D: module.D, C: module.C, A: module.A };
  const starters = [];
  const missing = [];
  for (const role of ROLE_ORDER) {
    starters.push(...byRole[role].slice(0, needed[role]));
    if (byRole[role].length < needed[role]) missing.push(`${ROLE_LABEL[role]}: ${byRole[role].length}/${needed[role]}`);
  }
  const starterIds = new Set(starters.map((player) => player.id));
  const rest = available.filter((player) => !starterIds.has(player.id));
  // Panchina protetta coerente con le sostituzioni consentite: la panchina
  // resta di almeno 7 riserve (di più se la lega consente più subentri), ma
  // l'ordine mette subito la copertura di ogni ruolo — portiere, poi a
  // rotazione difesa/centrocampo/attacco con i profili più sicuri — così le
  // prime posizioni, quelle che possono davvero subentrare entro il massimo
  // di sostituzioni, coprono tutti i reparti. I dubbi restano dietro alle
  // coperture più sicure dello stesso reparto.
  const benchSize = Math.max(7, rules.sostituzioni);
  const benchOrder = [];
  const take = (role) => {
    const candidate = rest
      .filter((player) => (player.effectiveRole || player.role) === role && !benchOrder.includes(player))
      .sort((a, b) => b.starterProb - a.starterProb || b.score - a.score)[0];
    if (candidate) benchOrder.push(candidate);
    return Boolean(candidate);
  };
  take("P");
  let progressed = true;
  while (benchOrder.length < benchSize && progressed) {
    progressed = false;
    for (const role of ["D", "C", "A"]) {
      if (benchOrder.length >= benchSize) break;
      if (take(role)) progressed = true;
    }
  }
  if (benchOrder.length < benchSize) {
    for (const player of [...rest].sort((a, b) => b.score - a.score)) {
      if (benchOrder.length >= benchSize) break;
      if (!benchOrder.includes(player)) benchOrder.push(player);
    }
  }
  const total = round(starters.reduce((sum, player) => sum + player.predictedNext, 0));
  const captain = rules.capitanoAttivo
    ? [...starters].sort((a, b) => b.predictedNext - a.predictedNext || b.fantamedia - a.fantamedia)[0] || null
    : null;
  return { module: module.name, starters, bench: benchOrder.slice(0, benchSize), captain, total, missing, sostituzioni: rules.sostituzioni, capitanoAttivo: rules.capitanoAttivo };
}
function bestLineup(squad, rulesInput) {
  const rules = normalizeRules(rulesInput);
  const options = MODULES.map((module) => lineupForModule(squad, module, rules))
    .sort((a, b) => (a.missing.length - b.missing.length) || b.total - a.total);
  return { best: options[0], alternatives: options };
}
function tradeValue(player) {
  const future = player.age ? clamp((30 - player.age) * 0.8, -6, 8) : 0;
  const availabilityFactor = player.unavailable ? 0.35 : player.availability?.status === "doubt" ? 0.8 : 1;
  return Math.max(1, Math.round((player.value + future) * availabilityFactor));
}
function analyzeTrade(give, get) {
  const sum = (players, fn) => players.reduce((total, player) => total + fn(player), 0);
  const giveValue = sum(give, tradeValue);
  const getValue = sum(get, tradeValue);
  const giveFm = give.length ? round(sum(give, (p) => p.fantamedia || 0) / give.length) : 0;
  const getFm = get.length ? round(sum(get, (p) => p.fantamedia || 0) / get.length) : 0;
  const ratio = giveValue ? getValue / giveValue : 1;
  const score = clamp(Math.round(5 + (ratio - 1) * 7 + (getFm - giveFm) * 0.7), 1, 10);
  const verdict = score >= 7 ? "ACCETTA" : score >= 5 ? "RILANCIA" : "RIFIUTA";
  const reasons = [
    `Valore stimato: dai ${giveValue}, ricevi ${getValue} (${getValue >= giveValue ? "+" : ""}${getValue - giveValue}).`,
    `Fantamedia media stimata: dai ${fmt(giveFm)}, ricevi ${fmt(getFm)}.`,
  ];
  const unavailable = [...give, ...get].filter((player) => player.unavailable);
  if (unavailable.length) reasons.push(`Attenzione disponibilità: ${unavailable.map((p) => p.name).join(", ")} risulta indisponibile nello snapshot infortunati.`);
  const young = get.filter((player) => player.age && player.age <= 24);
  if (young.length) reasons.push(`Valore futuro a tuo favore: ${young.map((p) => `${p.name} (${p.age} anni)`).join(", ")}.`);
  if (verdict === "RILANCIA") reasons.push("Lo scambio è vicino all'equilibrio: chiedi un giocatore in più, crediti o un profilo con più titolarità.");
  if (verdict === "RIFIUTA") reasons.push("Perdi valore e/o rendimento: senza una contropartita migliore non conviene.");
  if (verdict === "ACCETTA") reasons.push("Guadagni valore complessivo senza sacrificare troppo rendimento immediato.");
  return { score, verdict, giveValue, getValue, giveFm, getFm, reasons };
}
function auctionBudget(credits, squad) {
  const targets = { P: 3, D: 8, C: 8, A: 6 };
  const base = { P: 0.10, D: 0.25, C: 0.35, A: 0.30 };
  const missing = {};
  let missingTotal = 0;
  for (const role of ROLE_ORDER) {
    const owned = squad.filter((p) => (p.effectiveRole || p.role) === role).length;
    missing[role] = Math.max(0, targets[role] - owned);
    missingTotal += missing[role];
  }
  const weights = {};
  let weightTotal = 0;
  for (const role of ROLE_ORDER) {
    weights[role] = missingTotal === 0 ? base[role] : base[role] * (0.35 + missing[role] / Math.max(1, targets[role]));
    weightTotal += weights[role];
  }
  const result = {};
  for (const role of ROLE_ORDER) {
    result[role] = {
      missing: missing[role],
      budget: Math.max(0, Math.round(credits * weights[role] / weightTotal)),
      percent: Math.round(weights[role] / weightTotal * 100),
    };
  }
  return result;
}
function maxAuctionPrice(player, creditsLeft, creditsTotal) {
  const scale = creditsTotal ? clamp(creditsTotal / 1000, 0.4, 2) : 1;
  return Math.max(1, Math.min(Math.max(1, creditsLeft), Math.round(tradeValue(player) * scale)));
}


/* ---- Notifiche eventi rosa: funzioni pure (testate) ----
   Fonte: ESPN scoreboard/summary (keyEvents/details). Formato verificato
   dal vivo il 2026-12-14 su Napoli-Milan: keyEvents[].participants[0] è
   marcatore/ammonito, participants[1] è l'assistman sul gol; la sostituzione
   per infortunio ha testo "...replaces X because of an injury" con
   participants[1] = giocatore uscito. Parser difensivo anche sulla forma
   competitions[].details[] (athletesInvolved + flag yellowCard/redCard). */
const EVENT_TYPES = ["goal", "assist", "yellow", "red", "injury"];
const EVENT_LABEL = {
  goal: "Gol", assist: "Assist", yellow: "Cartellino giallo",
  red: "Cartellino rosso", injury: "Infortunio / indisponibilità",
};
const DEFAULT_NOTIFICATION_PREFS = { goal: true, assist: true, yellow: true, red: true, injury: true };
const EVENT_POLL_MS = 60 * 1000;
// Server push (Cloudflare Worker) per le notifiche anche ad app chiusa.
// Al server vanno solo: subscription push, id/nomi/squadre dei giocatori
// in rosa, preferenze eventi e un id anonimo generato sul telefono.
// Nessun nome, nessuna email, nessun account.
const PUSH_SERVER_URL = "https://fanta-notifiche.gabrymary81.workers.dev";
const VAPID_PUBLIC_KEY = "BPHK1ZH3YRt0vPoKGqeqty7Qr6erEHIXLk7ZK6tBfurqyA-5QzBx3zqb7lpuc89qOCwrAa8dagwyv83DE8uWU18";
function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
function isValidPushUserId(id) { return /^[A-Za-z0-9_-]{16,80}$/.test(String(id || "")); }
function ensurePushUserId(existing) {
  if (isValidPushUserId(existing)) return existing;
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID().replace(/-/g, "");
  let id = "";
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
  for (let i = 0; i < 32; i++) id += alphabet[Math.floor(Math.random() * alphabet.length)];
  return id;
}
// Contratto server (verificato nel codice del Worker): POST /subscribe
// {userId, subscription:{endpoint,keys:{p256dh,auth}}, squad:[{id,name,team}], prefs}
function buildPushSubscribePayload({ userId, subscription, squad, prefs }) {
  const sub = subscription && typeof subscription.toJSON === "function"
    ? subscription.toJSON() : subscription;
  return {
    userId,
    subscription: { endpoint: sub?.endpoint, keys: { p256dh: sub?.keys?.p256dh, auth: sub?.keys?.auth } },
    squad: (squad || []).slice(0, 40).map((player) => ({
      id: String(player.id), name: String(player.name).slice(0, 80),
      team: String(player.team || "").slice(0, 60),
    })),
    prefs: normalizeNotificationPrefs(prefs),
  };
}
// Payload inviato dal server: {title, body, tag, url}
function parsePushPayload(data) {
  let parsed = data;
  if (typeof data === "string") { try { parsed = JSON.parse(data); } catch { parsed = null; } }
  if (!parsed || typeof parsed !== "object") {
    return { title: "Avviso rosa", body: typeof data === "string" ? data : "", tag: "fanta-rosa", url: "./" };
  }
  return {
    title: String(parsed.title || "Avviso rosa"),
    body: String(parsed.body || ""),
    tag: String(parsed.tag || "fanta-rosa"),
    url: String(parsed.url || "./"),
  };
}
function normalizeNotificationPrefs(prefs) {
  const out = { ...DEFAULT_NOTIFICATION_PREFS };
  for (const type of EVENT_TYPES) if (prefs && prefs[type] === false) out[type] = false;
  return out;
}
function defaultNotificationsState() {
  return {
    prefs: { ...DEFAULT_NOTIFICATION_PREFS },
    seenKeys: [], history: [], baselineDone: false,
    injuryBaseline: null, lastCheckAt: null, lastError: null,
    pushUserId: null, pushEnabled: false, pushStatus: "off",
    pushLastSyncAt: null, pushLastError: null,
  };
}
function normalizeNotificationsState(raw) {
  const base = defaultNotificationsState();
  if (!raw || typeof raw !== "object") return base;
  return {
    prefs: normalizeNotificationPrefs(raw.prefs),
    seenKeys: Array.isArray(raw.seenKeys) ? raw.seenKeys.slice(-500) : [],
    history: Array.isArray(raw.history) ? raw.history.slice(0, 50) : [],
    baselineDone: raw.baselineDone === true,
    injuryBaseline: raw.injuryBaseline && typeof raw.injuryBaseline === "object" ? raw.injuryBaseline : null,
    lastCheckAt: raw.lastCheckAt || null,
    lastError: raw.lastError || null,
    pushUserId: isValidPushUserId(raw.pushUserId) ? raw.pushUserId : null,
    pushEnabled: raw.pushEnabled === true,
    pushStatus: ["off", "active", "error"].includes(raw.pushStatus) ? raw.pushStatus : "off",
    pushLastSyncAt: raw.pushLastSyncAt || null,
    pushLastError: raw.pushLastError || null,
  };
}
function eventAthlete(participant) {
  const athlete = participant?.athlete || participant || {};
  return {
    id: athlete.id ? String(athlete.id) : null,
    name: athlete.displayName || athlete.fullName || athlete.shortName || "",
  };
}
function makeSquadEvent({ matchId, matchLabel, type, player, minute, text }) {
  if (!type || (!player.id && !player.name)) return null;
  return {
    key: `${matchId || "?"}:${type}:${player.id || normalizeText(player.name)}:${minute || ""}`,
    type, playerId: player.id, playerName: player.name,
    minute: minute || "", matchId: matchId ? String(matchId) : null,
    matchLabel: matchLabel || "", text: text || "",
  };
}
function parseEspnMatchEvents(payload, meta = {}) {
  const events = [];
  const push = (event) => { if (event) events.push(event); };
  const matchId = meta.matchId || payload?.header?.id || payload?.id || null;
  const matchLabel = meta.matchLabel || "";
  // Forma summary: keyEvents[]
  for (const item of payload?.keyEvents || []) {
    const typeText = normalizeText(item?.type?.text || item?.type?.type || "");
    const minute = item?.clock?.displayValue || "";
    const participants = (item?.participants || []).map(eventAthlete);
    const text = item?.text || "";
    if (item?.scoringPlay && !/own goal|autogol/.test(typeText) && participants[0]) {
      push(makeSquadEvent({ matchId, matchLabel, type: "goal", player: participants[0], minute, text }));
      if (participants[1] && /assisted by/i.test(text)) {
        push(makeSquadEvent({ matchId, matchLabel, type: "assist", player: participants[1], minute, text }));
      }
    } else if (/yellow card/.test(typeText) && participants[0]) {
      push(makeSquadEvent({ matchId, matchLabel, type: "yellow", player: participants[0], minute, text }));
    } else if (/red card/.test(typeText) && participants[0]) {
      push(makeSquadEvent({ matchId, matchLabel, type: "red", player: participants[0], minute, text }));
    } else if (/substitution/.test(typeText) && /because of an injury/i.test(text) && participants[1]) {
      push(makeSquadEvent({ matchId, matchLabel, type: "injury", player: participants[1], minute, text }));
    } else if (/delay/.test(typeText) && /injury/i.test(text)) {
      const found = text.match(/injury\s+(.+?)\s*\(/i);
      if (found) push(makeSquadEvent({ matchId, matchLabel, type: "injury",
        player: { id: null, name: found[1].trim() }, minute, text }));
    }
  }
  // Forma scoreboard: competitions[].details[] (niente assist in questa forma)
  const competitions = payload?.competitions || payload?.header?.competitions || [];
  for (const competition of competitions) {
    for (const detail of competition?.details || []) {
      const minute = detail?.clock?.displayValue || "";
      const athletes = (detail?.athletesInvolved || []).map(eventAthlete);
      if (!athletes[0]) continue;
      if (detail.scoringPlay && !detail.ownGoal) {
        push(makeSquadEvent({ matchId, matchLabel, type: "goal", player: athletes[0], minute, text: detail.type?.text || "" }));
      } else if (detail.yellowCard) {
        push(makeSquadEvent({ matchId, matchLabel, type: "yellow", player: athletes[0], minute, text: detail.type?.text || "" }));
      } else if (detail.redCard) {
        push(makeSquadEvent({ matchId, matchLabel, type: "red", player: athletes[0], minute, text: detail.type?.text || "" }));
      }
    }
  }
  // Deduplica interna (stesso evento in keyEvents e details)
  const seen = new Set();
  return events.filter((event) => {
    const dedupeKey = `${event.type}:${normalizeText(event.playerName)}:${event.minute}`;
    if (seen.has(dedupeKey)) return false;
    seen.add(dedupeKey);
    return true;
  });
}
function matchSquadEvents(events, squadPlayers) {
  const byId = new Map((squadPlayers || []).map((p) => [String(p.id), p]));
  const byName = new Map((squadPlayers || []).map((p) => [normalizeText(p.name), p]));
  const matched = [];
  for (const event of events || []) {
    const player = (event.playerId && byId.get(String(event.playerId))) ||
      byName.get(normalizeText(event.playerName));
    if (player) matched.push({ ...event, playerId: String(player.id), playerName: player.name, team: player.team || "" });
  }
  return matched;
}
// Baseline: al primo controllo gli eventi già successi vengono registrati
// come "già visti" (e mostrati in elenco) senza notificare, per non fare
// spam di gol/cartellini vecchi. Dopo, si notifica solo il nuovo.
function selectNewEvents(events, seenKeys, prefs, { baseline = false } = {}) {
  const seen = new Set(seenKeys || []);
  const enabled = normalizeNotificationPrefs(prefs);
  const fresh = [];
  for (const event of events || []) {
    if (!enabled[event.type]) continue;
    if (seen.has(event.key)) continue;
    seen.add(event.key);
    fresh.push(event);
  }
  return { notify: baseline ? [] : fresh, recorded: fresh, seenKeys: [...seen].slice(-500) };
}
// Infortuni/indisponibilità: avvisa solo chi DIVENTA indisponibile rispetto
// alla baseline precedente (primo controllo = baseline, nessun avviso).
function injuryBaselineDiff(squadPlayers, previousBaseline) {
  const current = {};
  for (const player of squadPlayers || []) {
    current[String(player.id)] = player.unavailable === true;
  }
  if (!previousBaseline) return { alerts: [], baseline: current };
  const alerts = (squadPlayers || [])
    .filter((player) => player.unavailable && previousBaseline[String(player.id)] === false)
    .map((player) => ({
      key: `injury-status:${player.id}:${player.availability?.reason || "out"}`,
      type: "injury", playerId: String(player.id), playerName: player.name,
      team: player.team || "", minute: "", matchId: null, matchLabel: "",
      text: player.availability?.reason || "Segnalato indisponibile dalla fonte infortuni.",
    }));
  return { alerts, baseline: current };
}
function squadEventTitle(event) {
  const icons = { goal: "⚽ Gol", assist: "🎯 Assist", yellow: "🟨 Giallo", red: "🟥 Rosso", injury: "🚑 Infortunio" };
  return `${icons[event.type] || "Avviso"}: ${event.playerName}`;
}
function squadEventBody(event) {
  const bits = [event.minute, event.matchLabel].filter(Boolean).join(" · ");
  return bits || event.text || EVENT_LABEL[event.type] || "";
}

/* ---------------- Stato e dati ---------------- */
const defaultState = () => ({
  teamName: "La mia squadra",
  creditsTotal: 1000,
  rules: { ...DEFAULT_RULES },
  squad: [], // {playerId, paid, roleOverride}
  catalogCache: null,
  previousValues: null,
  lastRefreshAttempt: null,
  lastRefreshError: null,
  lastDataSuccessAt: null,
  nextRefreshAt: null,
  espnInjuriesCache: null, // {fetchedAt, players:[...]} ultimo elenco ESPN buono
  lastInjuriesSuccessAt: null,
  lastInjuriesError: null,
  notifications: defaultNotificationsState(),
});
let state = defaultState();
let catalog = { players: [], teams: [], standings: [], fixtures: [], season: null, fetchedAt: null, source: "non caricato", origin: null };
let availability = null;
let curatedAvailability = null;
let refreshInFlight = null;
let autoRefreshTimer = null;
let currentSection = "home";
let deferredInstallPrompt = null;
const ui = {
  squadSearch: "", squadRole: "",
  tradeGive: [], tradeGet: [], tradeGiveSearch: "", tradeGetSearch: "", tradeResult: null,
  auctionSearch: "", auctionTargetId: null, auctionOffer: 1, auctionMessage: "",
  marketSearch: "", compareA: null, compareB: null,
};

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      state = { ...defaultState(), ...parsed, rules: normalizeRules(parsed.rules), notifications: normalizeNotificationsState(parsed.notifications) };
    }
  } catch (error) {
    console.warn("Dati locali non leggibili", error);
  }
}
function saveState() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); }
  catch (error) { toast("Impossibile salvare sul telefono: spazio locale non disponibile"); }
}
function context() {
  return {
    rules: state.rules,
    availability,
    standings: catalog.standings,
    fixtures: catalog.fixtures,
    previousValues: state.previousValues,
  };
}
function enrichedCatalog() { return enrichPlayers(catalog.players, context()); }
function playerById(id) { return enrichedCatalog().find((player) => String(player.id) === String(id)) || null; }
function enrichedSquad() {
  const all = enrichedCatalog();
  return state.squad.map((entry) => {
    const player = all.find((candidate) => String(candidate.id) === String(entry.playerId));
    if (!player) return null;
    return { ...player, paid: Number(entry.paid) || 0, roleOverride: entry.roleOverride || "", effectiveRole: entry.roleOverride || player.role };
  }).filter(Boolean);
}
function creditsSpent() { return state.squad.reduce((sum, entry) => sum + (Number(entry.paid) || 0), 0); }
function creditsLeft() { return state.creditsTotal - creditsSpent(); }

async function fetchJson(url, { timeoutMs = 20000, cache = "default" } = {}) {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json" },
      cache,
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} da ${url}`);
    return await response.json();
  } catch (error) {
    if (error?.name === "AbortError") throw new Error(`Timeout dopo ${Math.round(timeoutMs / 1000)}s da ${url}`);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
function statMap(athlete) {
  const out = {};
  const categories = athlete?.statistics?.splits?.categories || [];
  for (const category of categories) {
    for (const stat of category.stats || []) out[stat.name] = stat.value || 0;
  }
  return out;
}
const KNOWN_TEAMS = [
  { id: "103", name: "AC Milan", abbreviation: "MIL" }, { id: "104", name: "AS Roma", abbreviation: "ROMA" },
  { id: "105", name: "Atalanta", abbreviation: "ATA" }, { id: "107", name: "Bologna", abbreviation: "BOL" },
  { id: "2925", name: "Cagliari", abbreviation: "CAG" }, { id: "2572", name: "Como", abbreviation: "COMO" },
  { id: "109", name: "Fiorentina", abbreviation: "FIO" }, { id: "4057", name: "Frosinone", abbreviation: "FRO" },
  { id: "3263", name: "Genoa", abbreviation: "GEN" }, { id: "110", name: "Internazionale", abbreviation: "INT" },
  { id: "111", name: "Juventus", abbreviation: "JUV" }, { id: "112", name: "Lazio", abbreviation: "LAZ" },
  { id: "113", name: "Lecce", abbreviation: "LEC" }, { id: "4007", name: "Monza", abbreviation: "MON" },
  { id: "114", name: "Napoli", abbreviation: "NAP" }, { id: "115", name: "Parma", abbreviation: "PAR" },
  { id: "3997", name: "Sassuolo", abbreviation: "SAS" }, { id: "239", name: "Torino", abbreviation: "TOR" },
  { id: "118", name: "Udinese", abbreviation: "UDI" }, { id: "17530", name: "Venezia", abbreviation: "VEN" },
];
async function fetchLiveCatalog() {
  const roleMap = { G: "P", D: "D", M: "C", F: "A" };
  // L'endpoint /teams può non esporre CORS nel browser: le rose ESPN invece sì.
  // Proviamo ad aggiornare l'elenco squadre, ma non blocchiamo il catalogo se fallisce.
  let teams = KNOWN_TEAMS;
  try {
    const teamsPayload = await fetchJson(`${ESPN_BASE}/teams?limit=100`);
    const fetched = teamsPayload.sports[0].leagues[0].teams
      .map(({ team }) => ({ id: String(team.id), name: team.displayName, abbreviation: team.abbreviation || "" }));
    if (fetched.length >= 18) teams = fetched;
  } catch (error) {
    console.warn("Elenco squadre ESPN non leggibile dal browser, uso ID noti", error);
  }
  const teamEntries = teams.map((team) => ({ team: { id: team.id, displayName: team.name } }));
  const rosterResults = await Promise.allSettled(teamEntries.map(({ team }) => fetchJson(`${ESPN_BASE}/teams/${team.id}/roster`)));
  const players = [];
  let season = null;
  rosterResults.forEach((result, index) => {
    if (result.status !== "fulfilled") return;
    const team = teamEntries[index].team;
    season = result.value.season || season;
    for (const athlete of result.value.athletes || []) {
      const stats = statMap(athlete);
      players.push({
        id: String(athlete.id), name: athlete.displayName || athlete.fullName,
        team: team.displayName, teamId: String(team.id),
        role: roleMap[athlete.position?.abbreviation] || "C",
        age: athlete.age || null, jersey: athlete.jersey || "",
        appearances: stats.appearances || 0, subIns: stats.subIns || 0,
        goals: stats.totalGoals || 0, assists: stats.goalAssists || 0,
        yellowCards: stats.yellowCards || 0, redCards: stats.redCards || 0,
        ownGoals: stats.ownGoals || 0, saves: stats.saves || 0,
        goalsConceded: stats.goalsConceded || 0,
        espnInjuries: athlete.injuries || [],
      });
    }
  });
  if (!players.length) throw new Error("ESPN non ha restituito giocatori");
  let standings = [];
  try {
    const payload = await fetchJson(ESPN_STANDINGS);
    standings = (payload.children?.[0]?.standings?.entries || []).map((entry) => {
      const stats = Object.fromEntries((entry.stats || []).map((stat) => [stat.name, stat.value]));
      return { team: entry.team.displayName, teamId: String(entry.team.id), rank: stats.rank, points: stats.points, played: stats.gamesPlayed, goalDiff: stats.pointDifferential };
    }).sort((a, b) => (a.rank || 99) - (b.rank || 99));
  } catch (error) { console.warn("Classifica non disponibile", error); }
  const fixtures = [];
  const seen = new Set();
  const now = new Date();
  for (let offset = 0; offset < 3; offset++) {
    const date = new Date(now.getFullYear(), now.getMonth() + offset, 1);
    const ym = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, "0")}`;
    try {
      const payload = await fetchJson(`${ESPN_BASE}/scoreboard?dates=${ym}`);
      for (const event of payload.events || []) {
        if (seen.has(event.id)) continue;
        seen.add(event.id);
        const competitors = event.competitions?.[0]?.competitors || [];
        const home = competitors.find((c) => c.homeAway === "home") || {};
        const away = competitors.find((c) => c.homeAway === "away") || {};
        fixtures.push({
          id: String(event.id), date: event.date,
          homeTeam: home.team?.displayName || "", awayTeam: away.team?.displayName || "",
          homeScore: home.score, awayScore: away.score,
          status: event.status?.type?.description || "",
        });
      }
    } catch (error) { console.warn(`Calendario ${ym} non disponibile`, error); }
  }
  fixtures.sort((a, b) => new Date(a.date) - new Date(b.date));
  return {
    players, teams, standings, fixtures, season,
    fetchedAt: new Date().toISOString(),
    source: "ESPN public API — Italian Serie A (ita.1), fetch live dal telefono",
    sourceUrl: `${ESPN_BASE}/teams`,
  };
}
async function fetchEspnInjuries() {
  // 1) Endpoint ESPN diretto dal telefono (se CORS/formato lo permettono).
  try {
    const payload = await fetchJson(ESPN_INJURIES, { cache: "no-cache" });
    const players = parseEspnInjuries(payload);
    if (!players.length && espnInjuriesPayloadRecognized(payload)) {
      // ESPN ha risposto correttamente ma non segnala infortunati:
      // non e' un errore di parsing, vale lo snapshot curato dichiarato.
      const fetchedAt = new Date().toISOString();
      state.lastInjuriesSuccessAt = fetchedAt;
      state.lastInjuriesError = null;
      return { players: [], fetchedAt, origin: "live ESPN dal telefono", error: null,
        note: "ESPN non segnala infortunati in questo momento (0): uso lo snapshot curato qui sotto." };
    }
    if (!players.length) throw new Error("endpoint ESPN injuries: formato risposta non riconosciuto");
    const fetchedAt = new Date().toISOString();
    state.espnInjuriesCache = { fetchedAt, players };
    state.lastInjuriesSuccessAt = fetchedAt;
    state.lastInjuriesError = null;
    return { players, fetchedAt, origin: "live ESPN dal telefono", error: null };
  } catch (liveError) {
    // 2) File pubblicato e aggiornato da GitHub Actions (stesso dominio: niente CORS).
    try {
      const published = await fetchJson("data/espn-injuries.json", { cache: "no-cache" });
      const players = Array.isArray(published?.players) ? published.players : [];
      if (!players.length && (published?.fetchedAt || published?.generatedAt)) {
        return { players: [], fetchedAt: published.fetchedAt || published.generatedAt,
          origin: "file pubblicato aggiornato automaticamente (GitHub Actions)", error: null,
          note: "ESPN non segnala infortunati in questo momento (0): uso lo snapshot curato qui sotto." };
      }
      if (players.length) {
        return {
          players,
          fetchedAt: published.fetchedAt || published.generatedAt || null,
          origin: "file pubblicato aggiornato automaticamente (GitHub Actions)",
          error: `Fetch diretta ESPN non riuscita: ${liveError.message}`,
        };
      }
      throw new Error("file infortuni pubblicato vuoto o non ancora generato");
    } catch (publishedError) {
      // 3) Ultima cache buona sul telefono, dichiarata come tale.
      if (state.espnInjuriesCache?.players?.length) {
        return {
          players: state.espnInjuriesCache.players,
          fetchedAt: state.espnInjuriesCache.fetchedAt,
          origin: "cache locale sul telefono (ultimi dati buoni)",
          error: `ESPN non raggiungibile: ${liveError.message}; pubblicato: ${publishedError.message}`,
        };
      }
      // 4) Infortuni già presenti nelle rose ESPN del catalogo.
      const fromCatalog = espnInjuriesFromCatalog(catalog.players);
      if (fromCatalog.length) {
        return {
          players: fromCatalog,
          fetchedAt: catalog.fetchedAt,
          origin: "rose ESPN del catalogo",
          error: `Endpoint injuries non utilizzabile: ${liveError.message}`,
        };
      }
      state.lastInjuriesError = `${liveError.message}; pubblicato: ${publishedError.message}`;
      return { players: [], fetchedAt: null, origin: null, error: state.lastInjuriesError };
    }
  }
}
async function loadAvailability() {
  try {
    curatedAvailability = await fetchJson("data/availability.json", { cache: "no-cache" });
  } catch (error) {
    curatedAvailability = {
      players: [], sources: [], snapshotAt: null,
      note: `Snapshot curato infortunati/probabili non disponibile: ${error.message}`,
    };
  }
  const espn = await fetchEspnInjuries();
  if (espn.error && espn.origin) state.lastInjuriesError = espn.error;
  availability = mergeAvailability(curatedAvailability, espn.players, espn);
  saveState();
  return availability;
}
async function loadCatalog({ forceLive = false } = {}) {
  if (!forceLive && state.catalogCache?.players?.length) {
    catalog = { ...state.catalogCache, origin: state.catalogCache.origin || "cache locale sul telefono" };
    return catalog;
  }
  try {
    const previous = catalog.players.length ? enrichedCatalog() : [];
    const live = await fetchLiveCatalog();
    if (live.players.length < 600 || (live.teams || []).length < 18) {
      throw new Error(`risposta ESPN incompleta (${live.players.length} giocatori, ${(live.teams || []).length} squadre): mantengo i dati precedenti`);
    }
    // Non cancellare calendario/classifica buoni con risposte parziali vuote.
    if (!live.fixtures?.length && catalog.fixtures?.length) live.fixtures = catalog.fixtures;
    if (!live.standings?.length && catalog.standings?.length) live.standings = catalog.standings;
    if (previous.length && catalog.fetchedAt && catalog.fetchedAt.slice(0, 10) !== live.fetchedAt.slice(0, 10)) {
      state.previousValues = Object.fromEntries(previous.map((p) => [p.id, { value: p.value, fantamedia: p.fantamedia }]));
    }
    catalog = { ...live, origin: "live ESPN dal telefono" };
    state.catalogCache = catalog;
    state.lastRefreshError = null;
    state.lastDataSuccessAt = live.fetchedAt;
  } catch (error) {
    state.lastRefreshError = error.message;
    if (state.catalogCache?.players?.length) {
      catalog = {
        ...state.catalogCache,
        origin: `cache locale sul telefono (dati del ${fmtDate(state.catalogCache.fetchedAt)})`,
      };
    } else {
      try {
        const snapshot = await fetchJson("data/catalog-snapshot.json", { cache: "no-cache" });
        catalog = {
          ...snapshot,
          origin: "snapshot incluso nell'app (aggiornato automaticamente alla pubblicazione)",
          source: `${snapshot.source} — snapshot incluso nell'app (fetch live fallita)`,
        };
        state.catalogCache = catalog;
      } catch (snapshotError) {
        catalog = { players: [], teams: [], standings: [], fixtures: [], season: null, fetchedAt: null, source: "dato non disponibile", origin: null };
        state.lastRefreshError = `${error.message}; snapshot: ${snapshotError.message}`;
      }
    }
  }
  saveState();
  return catalog;
}
async function refreshAllData({ manual = false } = {}) {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    state.lastRefreshAttempt = new Date().toISOString();
    state.nextRefreshAt = new Date(Date.now() + AUTO_REFRESH_MS).toISOString();
    saveState();
    await loadCatalog({ forceLive: true });
    await loadAvailability();
    if (typeof document !== "undefined") checkSquadEvents();
    saveState();
    if (typeof document !== "undefined" && document.getElementById("app")) render();
    if (manual && typeof document !== "undefined") {
      toast(state.lastRefreshError
        ? "Aggiornamento live non riuscito: uso cache/snapshot, dettagli in Home"
        : "Dati aggiornati automaticamente da ESPN");
    }
    return { catalog, availability };
  })();
  try { return await refreshInFlight; }
  finally { refreshInFlight = null; }
}
function scheduleAutoRefresh() {
  if (typeof window === "undefined") return;
  if (autoRefreshTimer) clearInterval(autoRefreshTimer);
  autoRefreshTimer = setInterval(() => { refreshAllData(); }, AUTO_REFRESH_MS);
  const maybeRefresh = () => {
    const last = state.lastRefreshAttempt ? new Date(state.lastRefreshAttempt).getTime() : 0;
    if (Date.now() - last >= AUTO_REFRESH_MS) refreshAllData();
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") maybeRefresh();
  });
  window.addEventListener("online", maybeRefresh);
}

/* ---------------- UI helpers ---------------- */
const $ = (selector, root = document) => root.querySelector(selector);
function toast(message) {
  const element = $("#toast");
  if (!element) return;
  element.textContent = message;
  element.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { element.hidden = true; }, 3200);
}
function availabilityBadge(player) {
  const entry = player.availability;
  if (!entry) return "";
  if (entry.status === "out") return `<span class="badge out">INDISPONIBILE</span>`;
  if (entry.status === "doubt") return `<span class="badge doubt">IN DUBBIO ${player.starterProb}%</span>`;
  if (entry.status === "ballottaggio") return `<span class="badge doubt">BALLOTTAGGIO ${player.starterProb}%</span>`;
  if (entry.status === "probable_bench") return `<span class="badge doubt">PROBABILE PANCHINA ${player.starterProb}%</span>`;
  if (entry.status === "probable_starter") return `<span class="badge ok">PROBABILE TITOLARE ${player.starterProb}%</span>`;
  return "";
}
function playerCard(player, actionsHtml = "", extraHtml = "") {
  const role = player.effectiveRole || player.role;
  return `<article class="player">
    <div class="player-left">
      <span class="role ${role}" aria-label="Ruolo ${role}">${role}</span>
      <div class="player-main">
        <div class="player-name">${escapeHtml(player.name)} ${availabilityBadge(player)}</div>
        <div class="player-meta">${escapeHtml(player.team)} · Fantamedia stimata ${fmt(player.fantamedia)} · Valore ${player.value} · Titolarità ${player.starterProb}%</div>
        <div class="player-meta">Presenze ${player.appearances || 0} · Gol ${player.goals || 0} · Assist ${player.assists || 0}${player.opponent ? ` · Prossima: vs ${escapeHtml(player.opponent)}` : " · Prossima partita: dato non disponibile"}</div>
        ${player.availability ? `<div class="small ${player.unavailable ? "bad" : "warn"}">${escapeHtml(player.availability.reason)}</div>` : ""}
        ${extraHtml}
      </div>
    </div>
    ${actionsHtml ? `<div class="player-actions">${actionsHtml}</div>` : ""}
  </article>`;
}
function dataStatusHtml() {
  const season = catalog.season?.displayName || "2026-27 Italian Serie A";
  const stale = isAvailabilityStale(availability);
  return `<div class="notice ${state.lastRefreshError ? "error" : "success"}">
    <strong>Serie A · Stagione 2026-27</strong> (${escapeHtml(season)})<br>
    Fonte catalogo: ${escapeHtml(catalog.source)}<br>
    Origine dati mostrati: <strong>${escapeHtml(catalog.origin || "dato non disponibile")}</strong><br>
    Ultimo aggiornamento catalogo riuscito: <strong>${fmtDate(catalog.fetchedAt)}</strong> · Giocatori: ${catalog.players.length} · Squadre: ${(catalog.teams || []).length} · Classifica: ${(catalog.standings || []).length} righe · Partite calendario: ${(catalog.fixtures || []).length}<br>
    Infortuni ESPN: <strong>${availability?.espnInjuriesAt ? fmtDate(availability.espnInjuriesAt) : "dato non disponibile"}</strong>${availability?.espnInjuriesOrigin ? ` · ${escapeHtml(availability.espnInjuriesOrigin)}` : ""} · segnalati ${availability?.espnInjuriesCount ?? 0}, aggiunti allo snapshot curato ${availability?.espnInjuriesAdded ?? 0}<br>
    Probabili/ballottaggi curati: snapshot ${escapeHtml(availability?.matchday || "?")}ª giornata del <strong>${fmtDate(availability?.snapshotAt)}</strong>${stale ? ` <span class="bad">— ATTENZIONE: snapshot vecchio, probabili e ballottaggi potrebbero non essere più validi.</span>` : ""}<br>
    Aggiornamento automatico: a ogni apertura e poi ogni 6 ore · Prossimo tentativo automatico: <strong>${state.nextRefreshAt ? fmtDate(state.nextRefreshAt) : "alla prossima apertura"}</strong>
    ${state.lastRefreshError ? `<br><span class="bad">Ultimo tentativo catalogo fallito (${fmtDate(state.lastRefreshAttempt)}): ${escapeHtml(state.lastRefreshError)}. Uso cache/snapshot se disponibile.</span>` : ""}
    ${availability?.espnInjuriesNote ? `<br><span class="small">${escapeHtml(availability.espnInjuriesNote)}</span>` : ""}
    ${availability?.espnInjuriesError ? `<br><span class="warn">Infortuni ESPN: ${escapeHtml(availability.espnInjuriesError)}</span>` : ""}
    <br><span class="small">Fantamedia, valore, titolarità stimata e previsioni sono calcoli dell'app dalle statistiche ESPN, non dati ufficiali Fantacalcio.</span>
  </div>`;
}
function installHtml() {
  return `<section class="card">
    <h2>Installa l'app sul telefono</h2>
    <p><strong>iPhone / iPad (Safari):</strong> tocca <strong>Condividi</strong> → <strong>Aggiungi a schermata Home</strong> → <strong>Aggiungi</strong>.</p>
    <p><strong>Android / Chrome:</strong> tocca <strong>Installa app</strong> se compare, oppure menu ⋮ → <strong>Installa app</strong> / <strong>Aggiungi a schermata Home</strong>.</p>
    <div class="actions"><button class="primary-btn" data-action="install" type="button">Installa app</button></div>
    <p class="muted small">Ogni amico che apre lo stesso link avrà dati separati sul proprio telefono: rosa, crediti e regole sono salvati in locale, non su un server.</p>
  </section>`;
}
function renderNav() {
  let lastGroup = "";
  $("#mainNav").innerHTML = SECTIONS.map((section) => {
    const group = section.group !== lastGroup ? `<div class="nav-group">${section.group}</div>` : "";
    lastGroup = section.group;
    const active = section.id === currentSection;
    return `${group}<button class="nav-item ${active ? "active" : ""}" data-section="${section.id}" type="button">
      <span>${section.label}</span>${active ? '<span class="here">Sei qui</span>' : ""}
    </button>`;
  }).join("");
  $("#sectionTitle").textContent = SECTIONS.find((s) => s.id === currentSection)?.label || "Fantacalcio";
}
function openMenu(open) {
  $("#drawer").classList.toggle("open", open);
  $("#drawer").setAttribute("aria-hidden", String(!open));
  $("#menuBtn").setAttribute("aria-expanded", String(open));
  $("#scrim").hidden = !open;
}
function go(section) {
  currentSection = section;
  openMenu(false);
  render();
  $("#app").focus({ preventScroll: true });
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function renderHome() {
  const squad = enrichedSquad();
  const unavailable = squad.filter((player) => player.unavailable);
  const nextFixtures = catalog.fixtures.filter((f) => new Date(f.date) >= new Date(Date.now() - 3 * 3600 * 1000)).slice(0, 10);
  return `
    <section class="hero">
      <h1>${escapeHtml(state.teamName)}</h1>
      <p>Assistente Fantacalcio personale: formazione, scambi, asta e mercato, con la tua rosa salvata su questo telefono.</p>
    </section>
    ${dataStatusHtml()}
    <section class="card">
      <h2>La tua situazione</h2>
      <div class="grid">
        <div class="stat"><span class="muted">Giocatori in rosa</span><strong>${squad.length}</strong></div>
        <div class="stat"><span class="muted">Crediti spesi</span><strong>${creditsSpent()}</strong></div>
        <div class="stat"><span class="muted">Crediti rimasti</span><strong>${creditsLeft()}</strong><span class="muted">su ${state.creditsTotal}</span></div>
        <div class="stat"><span class="muted">Indisponibili in rosa</span><strong>${unavailable.length}</strong></div>
      </div>
      ${unavailable.length ? `<div class="notice error"><strong>Da non schierare:</strong> ${unavailable.map((p) => escapeHtml(p.name)).join(", ")}.</div>` : ""}
      ${squad.length === 0 ? `<div class="notice">La rosa è vuota. Inserisci i tuoi giocatori oppure carica la rosa di esempio modificabile.</div>
      <div class="actions"><button class="primary-btn" data-action="load-example" type="button">Carica rosa di esempio</button>
      <button class="secondary-btn" data-go="squad" type="button">Inserisci la mia rosa</button></div>` : ""}
    </section>
    <section class="card">
      <h2>Accessi rapidi</h2>
      <div class="quick">
        <button data-go="lineup" type="button">Crea formazione<span>${state.rules.capitanoAttivo ? "Modulo, titolari, panchina e capitano" : "Modulo, titolari e panchina protetta"}</span></button>
        <button data-go="trade" type="button">Analizza scambio<span>Voto, verdetto e motivazione</span></button>
        <button data-go="auction" type="button">Asta<span>Budget, prezzo massimo e offerte</span></button>
        <button data-go="market" type="button">Mercato<span>Migliori acquisti e confronti</span></button>
      </div>
    </section>
    ${installHtml()}
    <section class="card">
      <h2>Prossime partite</h2>
      ${nextFixtures.length ? `<div class="table-wrap"><table><thead><tr><th>Data</th><th>Partita</th><th>Stato</th></tr></thead><tbody>
        ${nextFixtures.map((f) => `<tr><td>${fmtDate(f.date)}</td><td>${escapeHtml(f.homeTeam)} – ${escapeHtml(f.awayTeam)}</td><td>${escapeHtml(f.status || "Programmata")}</td></tr>`).join("")}
      </tbody></table></div>` : `<p class="warn">Calendario: dato non disponibile. Controlla la connessione e premi Aggiorna.</p>`}
    </section>`;
}
function renderSquad() {
  const squad = enrichedSquad();
  const all = enrichedCatalog();
  const ownedIds = new Set(state.squad.map((entry) => String(entry.playerId)));
  const results = searchPlayers(all, ui.squadSearch, ui.squadRole)
    .filter((player) => !ownedIds.has(String(player.id)))
    .sort((a, b) => (b.fantamedia || 0) - (a.fantamedia || 0))
    .slice(0, 30);
  const grouped = ROLE_ORDER.map((role) => {
    const players = squad.filter((p) => p.effectiveRole === role).sort((a, b) => (b.fantamedia || 0) - (a.fantamedia || 0));
    return `<h3>${ROLE_LABEL[role]} (${players.length})</h3>` + (players.length ? players.map((player) => playerCard(player, `
      <label class="small">Pagato <input class="paid-input" type="number" min="0" max="5000" value="${player.paid}" data-paid="${player.id}" aria-label="Crediti pagati per ${escapeHtml(player.name)}"></label>
      <label class="small">Ruolo lega <select class="role-select" data-role-override="${player.id}" aria-label="Ruolo nella tua lega per ${escapeHtml(player.name)}">
        <option value="" ${!player.roleOverride ? "selected" : ""}>${player.role} catalogo</option>
        ${ROLE_ORDER.map((r) => `<option value="${r}" ${player.roleOverride === r ? "selected" : ""}>${r}</option>`).join("")}
      </select></label>
      <button class="mini danger" data-remove-squad="${player.id}" type="button">Rimuovi</button>`)).join("") : `<p class="muted">Nessun giocatore.</p>`);
  }).join("");
  const r = state.rules;
  return `
    <section class="card">
      <h2>La mia squadra</h2>
      ${dataStatusHtml()}
      <div class="form-grid">
        <div><label for="teamName">Nome squadra</label><input id="teamName" value="${escapeHtml(state.teamName)}" maxlength="40"></div>
        <div><label for="creditsTotal">Crediti totali</label><input id="creditsTotal" type="number" min="0" max="10000" value="${state.creditsTotal}"></div>
      </div>
      <details>
        <summary>Regole della mia lega</summary>
        <div class="form-grid">
          <div><label>Bonus gol</label><input id="rule-bonusGol" type="number" step="0.5" value="${r.bonusGol}"></div>
          <div><label>Bonus assist</label><input id="rule-bonusAssist" type="number" step="0.5" value="${r.bonusAssist}"></div>
          <div><label>Malus ammonizione</label><input id="rule-malusAmmonizione" type="number" step="0.5" value="${r.malusAmmonizione}"></div>
          <div><label>Malus espulsione</label><input id="rule-malusEspulsione" type="number" step="0.5" value="${r.malusEspulsione}"></div>
          <div><label>Bonus porta inviolata</label><input id="rule-bonusPortaInviolata" type="number" step="0.5" value="${r.bonusPortaInviolata}"></div>
          <div><label>Malus gol subito</label><input id="rule-malusGolSubito" type="number" step="0.5" value="${r.malusGolSubito}"></div>
          <div><label for="rule-sostituzioni">Sostituzioni (massimo subentri)</label><input id="rule-sostituzioni" type="number" min="0" max="11" step="1" value="${r.sostituzioni}"></div>
        </div>
        <label><input id="rule-modificatoreDifesa" type="checkbox" ${r.modificatoreDifesa ? "checked" : ""} style="width:auto"> Modificatore difesa attivo</label>
        <label><input id="rule-capitanoAttivo" type="checkbox" ${r.capitanoAttivo ? "checked" : ""} style="width:auto"> Capitano attivo</label>
        <p class="muted small">Le regole ricalcolano fantamedia stimata e formazione. Il modificatore è registrato e mostrato; il suo punteggio esatto dipende dalla tabella della tua lega, non inclusa nel feed ESPN. Se il capitano non è attivo nella tua lega, togli la spunta: la formazione non mostrerà nessun capitano. Le sostituzioni indicano quante riserve possono subentrare al massimo e ordinano la panchina protetta di conseguenza.</p>
      </details>
      <div class="actions">
        <button class="primary-btn" data-action="save-settings" type="button">Salva squadra e regole</button>
        <button class="secondary-btn" data-action="load-example" type="button">Carica rosa di esempio</button>
        <button class="secondary-btn" data-action="export-user" type="button">Esporta i miei dati JSON</button>
        <label class="secondary-btn" style="margin:0">Importa JSON<input id="importFile" type="file" accept="application/json" hidden></label>
        <button class="danger-btn" data-action="clear-squad" type="button">Svuota rosa</button>
      </div>
      <p><strong>${squad.length} giocatori</strong> · Spesi <strong>${creditsSpent()}</strong> · Rimasti <strong>${creditsLeft()}</strong> su ${state.creditsTotal}</p>
      ${grouped}
    </section>
    <section class="card">
      <h2>Aggiungi dal catalogo Serie A</h2>
      <div class="form-grid">
        <div><label for="squadSearch">Cerca nome o squadra (anche senza accenti)</label><input id="squadSearch" value="${escapeHtml(ui.squadSearch)}" placeholder="Es. Kone, Raimondo, Roma"></div>
        <div><label for="squadRole">Ruolo</label><select id="squadRole">
          <option value="">Tutti</option>${ROLE_ORDER.map((role) => `<option value="${role}" ${ui.squadRole === role ? "selected" : ""}>${role} — ${ROLE_LABEL[role]}</option>`).join("")}
        </select></div>
      </div>
      ${catalog.players.length === 0 ? `<p class="bad">Catalogo: dato non disponibile. Premi Aggiorna quando hai connessione.</p>` : ""}
      ${results.map((player) => playerCard(player, `
        <label class="small">Pagato <input class="paid-input" id="paid-${player.id}" type="number" min="0" max="5000" value="1"></label>
        <button class="mini primary" data-add-squad="${player.id}" type="button">Aggiungi</button>`)).join("") || `<p class="muted">Nessun giocatore trovato.</p>`}
    </section>`;
}
function renderLineup() {
  const squad = enrichedSquad();
  if (!squad.length) {
    return `<section class="card"><h2>Crea formazione</h2><p>La rosa è vuota: inserisci prima i tuoi giocatori.</p>
      <div class="actions"><button class="primary-btn" data-go="squad" type="button">Vai alla mia squadra</button>
      <button class="secondary-btn" data-action="load-example" type="button">Carica rosa di esempio</button></div></section>`;
  }
  const { best, alternatives } = bestLineup(squad, state.rules);
  const excluded = squad.filter((player) => player.unavailable);
  const groupedStarters = ROLE_ORDER.map((role) => {
    const players = best.starters.filter((p) => p.effectiveRole === role);
    return `<h3>${ROLE_LABEL[role]}</h3>` + players.map((player) => playerCard(player, best.captain?.id === player.id ? `<span class="badge info">CAPITANO</span>` : "")).join("");
  }).join("");
  return `
    <section class="card">
      <h2>Crea formazione</h2>
      ${dataStatusHtml()}
      <div class="grid">
        <div class="stat"><span class="muted">Modulo consigliato</span><strong>${best.module}</strong></div>
        <div class="stat"><span class="muted">Rendimento atteso stimato</span><strong>${fmt(best.total, 1)}</strong></div>
        ${state.rules.capitanoAttivo ? `<div class="stat"><span class="muted">Capitano</span><strong style="font-size:1.15rem">${best.captain ? escapeHtml(best.captain.name) : "n.d."}</strong></div>` : ""}
        <div class="stat"><span class="muted">Sostituzioni max</span><strong>${state.rules.sostituzioni}</strong></div>
      </div>
      ${best.missing.length ? `<div class="notice error"><strong>Rosa incompleta per questo modulo:</strong> ${best.missing.join("; ")}.</div>` : ""}
      ${excluded.length ? `<div class="notice error"><strong>Esclusi perché indisponibili:</strong> ${excluded.map((p) => `${escapeHtml(p.name)} (${escapeHtml(p.availability.reason)})`).join("; ")}.</div>` : ""}
      <p>Il calcolo esclude gli indisponibili, penalizza dubbi e ballottaggi con la loro probabilità di titolarità, considera fantamedia stimata, prossima avversaria e ruolo efficace nella tua lega. ${state.rules.modificatoreDifesa ? "Modificatore difesa segnalato attivo nelle tue regole: valuta la solidità dei difensori scelti." : "Modificatore difesa non attivo nelle tue regole."} ${state.rules.capitanoAttivo ? "Capitano attivo nelle tue regole." : "Niente capitano nelle tue regole."} Possono subentrare al massimo ${state.rules.sostituzioni} riserve.</p>
    </section>
    <section class="pitch"><h2>Titolari ${best.module}</h2>${groupedStarters}</section>
    <section class="card">
      <h2>Panchina protetta (ordine consigliato, massimo ${state.rules.sostituzioni} subentri)</h2>
      ${best.bench.length ? best.bench.map((player, index) => playerCard(player, `<span class="badge info">${index + 1}ª riserva</span>`)).join("") : `<p class="muted">Nessuna riserva disponibile.</p>`}
      <p class="muted small">Ordine costruito per coprire subito ogni ruolo con i profili più sicuri — porta, difesa, centrocampo, attacco — così le prime riserve sono quelle che possono subentrare entro il massimo di ${state.rules.sostituzioni} sostituzioni della tua lega. Le riserve oltre possono entrare solo se restano subentri disponibili e il ruolo è compatibile.</p>
    </section>
    <section class="card">
      <h2>Moduli alternativi</h2>
      <div class="table-wrap"><table><thead><tr><th>Modulo</th><th>Rendimento atteso</th><th>Note</th></tr></thead><tbody>
      ${alternatives.map((option) => `<tr><td><strong>${option.module}</strong></td><td>${fmt(option.total, 1)}</td><td>${option.missing.length ? `Incompleto: ${option.missing.join("; ")}` : "Completo"}</td></tr>`).join("")}
      </tbody></table></div>
    </section>`;
}

function chipsHtml(ids, side) {
  if (!ids.length) return `<p class="muted">Nessun giocatore selezionato.</p>`;
  return `<div class="chips">${ids.map((id) => {
    const player = playerById(id);
    return player ? `<span class="chip">${escapeHtml(player.name)} <button data-remove-trade="${side}:${id}" type="button" aria-label="Rimuovi ${escapeHtml(player.name)}">×</button></span>` : "";
  }).join("")}</div>`;
}
function renderTrade() {
  const squad = enrichedSquad();
  const all = enrichedCatalog();
  const giveResults = searchPlayers(squad, ui.tradeGiveSearch)
    .filter((p) => !ui.tradeGive.includes(String(p.id))).slice(0, 20);
  const ownedIds = new Set(state.squad.map((entry) => String(entry.playerId)));
  const getResults = searchPlayers(all, ui.tradeGetSearch)
    .filter((p) => !ui.tradeGet.includes(String(p.id)) && !ownedIds.has(String(p.id)))
    .sort((a, b) => (b.fantamedia || 0) - (a.fantamedia || 0)).slice(0, 20);
  const ready = ui.tradeGive.length > 0 && ui.tradeGet.length > 0;
  const result = ui.tradeResult;
  return `<section class="card">
    <h2>Analizza scambio</h2>
    <p>Seleziona uno o più giocatori per lato. La ricerca funziona anche senza accenti: “Kone” trova Koné.</p>
    <div class="grid2">
      <div>
        <h3>DAI — dalla tua rosa</h3>
        ${chipsHtml(ui.tradeGive, "give")}
        <label for="tradeGiveSearch">Cerca nella tua rosa</label>
        <input id="tradeGiveSearch" value="${escapeHtml(ui.tradeGiveSearch)}" placeholder="Nome del tuo giocatore">
        ${squad.length ? giveResults.map((p) => playerCard(p, `<button class="mini primary" data-add-trade="give:${p.id}" type="button">Aggiungi</button>`)).join("") : `<p class="warn">Rosa vuota: inserisci prima i tuoi giocatori.</p>`}
      </div>
      <div>
        <h3>RICEVI — dal catalogo Serie A</h3>
        ${chipsHtml(ui.tradeGet, "get")}
        <label for="tradeGetSearch">Cerca nome o squadra</label>
        <input id="tradeGetSearch" value="${escapeHtml(ui.tradeGetSearch)}" placeholder="Es. Lautaro, Kone, Roma">
        ${getResults.map((p) => playerCard(p, `<button class="mini primary" data-add-trade="get:${p.id}" type="button">Aggiungi</button>`)).join("") || `<p class="muted">Nessun giocatore trovato.</p>`}
      </div>
    </div>
    <div class="actions">
      <button class="primary-btn" data-action="analyze-trade" type="button" ${ready ? "" : "disabled"}>Analizza lo scambio</button>
      <button class="secondary-btn" data-action="clear-trade" type="button">Svuota</button>
    </div>
    ${ready ? "" : `<p class="muted">Per analizzare serve almeno un giocatore DAI e uno RICEVI.</p>`}
    ${result ? `<div class="notice ${result.verdict === "ACCETTA" ? "success" : result.verdict === "RIFIUTA" ? "error" : ""}">
      <div class="score">Voto ${result.score}/10 — ${result.verdict}</div>
      <p><strong>Dai:</strong> ${result.giveNames.join(", ")} → <strong>Ricevi:</strong> ${result.getNames.join(", ")}</p>
      <ul>${result.reasons.map((reason) => `<li>${escapeHtml(reason)}</li>`).join("")}</ul>
      <p class="small muted">Valutazione stimata da fantamedia, valore, età/valore futuro e disponibilità. Non è una garanzia di rendimento.</p>
    </div>` : ""}
  </section>`;
}
function renderAuction() {
  const squad = enrichedSquad();
  const credits = Math.max(0, creditsLeft());
  const budget = auctionBudget(credits || state.creditsTotal, squad);
  const all = enrichedCatalog();
  const ownedIds = new Set(state.squad.map((entry) => String(entry.playerId)));
  const results = searchPlayers(all, ui.auctionSearch)
    .filter((p) => !ownedIds.has(String(p.id)))
    .sort((a, b) => (b.fantamedia || 0) - (a.fantamedia || 0)).slice(0, 20);
  const target = ui.auctionTargetId ? playerById(ui.auctionTargetId) : null;
  const maxPrice = target ? maxAuctionPrice(target, credits || state.creditsTotal, state.creditsTotal) : null;
  return `<section class="card">
    <h2>Asta</h2>
    <p>Crediti rimasti: <strong>${credits}</strong> su ${state.creditsTotal}. Budget consigliato per completare la rosa (obiettivo 3P, 8D, 8C, 6A):</p>
    <div class="grid">
      ${ROLE_ORDER.map((role) => `<div class="stat"><span class="muted">${ROLE_LABEL[role]}</span><strong>${budget[role].budget}</strong><span class="muted">${budget[role].percent}% · mancano ${budget[role].missing}</span>
      <div class="progress"><div style="width:${budget[role].percent}%"></div></div></div>`).join("")}
    </div>
    <h3>Obiettivo d'asta</h3>
    <label for="auctionSearch">Cerca un giocatore</label>
    <input id="auctionSearch" value="${escapeHtml(ui.auctionSearch)}" placeholder="Nome o squadra">
    ${results.map((p) => playerCard(p, `<button class="mini primary" data-auction-target="${p.id}" type="button">Scegli</button>`)).join("") || `<p class="muted">Nessun giocatore trovato.</p>`}
    ${target ? `<div class="notice success">
      <h3>${escapeHtml(target.name)} (${escapeHtml(target.team)})</h3>
      <p>Prezzo massimo consigliato: <strong>${maxPrice} crediti</strong> · Valore stimato ${tradeValue(target)} · Fantamedia stimata ${fmt(target.fantamedia)} · Titolarità ${target.starterProb}%</p>
      <label for="auctionOffer">Offerta attuale / tua offerta simulata</label>
      <input id="auctionOffer" type="number" min="1" max="10000" value="${ui.auctionOffer}">
      <div class="actions">
        <button class="primary-btn" data-action="simulate-bid" type="button">Simula offerta</button>
        <button class="secondary-btn" data-action="opponent-bid" type="button">Simula rilancio avversario</button>
      </div>
      ${ui.auctionMessage ? `<p><strong>${escapeHtml(ui.auctionMessage)}</strong></p>` : ""}
    </div>` : `<p class="muted">Scegli un obiettivo per vedere prezzo massimo e simulare le offerte.</p>`}
  </section>`;
}
function renderMarket() {
  const squadIds = new Set(state.squad.map((entry) => String(entry.playerId)));
  const all = enrichedCatalog().filter((player) => !squadIds.has(String(player.id)));
  const bestBuys = [...all].filter((p) => !p.unavailable && p.appearances >= 3)
    .sort((a, b) => (b.predictedNext + b.value / 25) - (a.predictedNext + a.value / 25)).slice(0, 15);
  const rising = all.filter((p) => p.trendScore !== null).sort((a, b) => b.trendScore - a.trendScore).slice(0, 10);
  const falling = all.filter((p) => p.trendScore !== null).sort((a, b) => a.trendScore - b.trendScore).slice(0, 10);
  const searchResults = searchPlayers(enrichedCatalog(), ui.marketSearch)
    .sort((a, b) => (b.fantamedia || 0) - (a.fantamedia || 0)).slice(0, 20);
  const comparePlayers = [ui.compareA, ui.compareB].filter(Boolean).map(playerById).filter(Boolean);
  return `<section class="card">
    <h2>Mercato e statistiche</h2>
    ${dataStatusHtml()}
    <h3>Migliori acquisti stimati (fuori dalla tua rosa)</h3>
    ${bestBuys.map((p) => playerCard(p)).join("") || `<p class="warn">Dato non disponibile: catalogo vuoto.</p>`}
  </section>
  <section class="card">
    <h2>In crescita / in calo</h2>
    ${rising.length ? `<div class="grid2"><div><h3>In crescita</h3>${rising.map((p) => playerCard(p, `<span class="badge ok">Trend ${p.trendScore > 0 ? "+" : ""}${p.trendScore}</span>`)).join("")}</div>
    <div><h3>In calo</h3>${falling.map((p) => playerCard(p, `<span class="badge out">Trend ${p.trendScore}</span>`)).join("")}</div></div>`
      : `<div class="notice">Trend: <strong>dato non disponibile</strong> finché l'app non ha almeno due snapshot del catalogo in giorni diversi. Aggiorna i dati nei prossimi giorni e il confronto verrà calcolato dalla variazione di valore stimato.</div>`}
  </section>
  <section class="card">
    <h2>Confronta giocatori</h2>
    <label for="marketSearch">Cerca e aggiungi al confronto (max 2)</label>
    <input id="marketSearch" value="${escapeHtml(ui.marketSearch)}" placeholder="Nome o squadra">
    ${searchResults.map((p) => playerCard(p, `<button class="mini primary" data-compare="${p.id}" type="button">Confronta</button>`)).join("")}
    ${comparePlayers.length ? `<div class="actions"><button class="secondary-btn" data-action="clear-compare" type="button">Svuota confronto</button></div>
    <div class="table-wrap"><table><thead><tr><th>Statistica</th>${comparePlayers.map((p) => `<th>${escapeHtml(p.name)}</th>`).join("")}</tr></thead><tbody>
      ${[["Squadra", (p) => p.team], ["Ruolo catalogo", (p) => p.role], ["Età", (p) => p.age ?? "n.d."], ["Presenze", (p) => p.appearances], ["Gol", (p) => p.goals], ["Assist", (p) => p.assists], ["Ammonizioni", (p) => p.yellowCards], ["Fantamedia stimata", (p) => fmt(p.fantamedia)], ["Valore stimato", (p) => p.value], ["Titolarità", (p) => `${p.starterProb}%`], ["Prossima avversaria", (p) => p.opponent || "dato non disponibile"]].map(([label, fn]) => `<tr><td>${label}</td>${comparePlayers.map((p) => `<td>${escapeHtml(fn(p))}</td>`).join("")}</tr>`).join("")}
    </tbody></table></div>` : ""}
  </section>`;
}
function renderAvailability() {
  const sources = availability?.sources || [];
  const sourceById = Object.fromEntries(sources.map((source) => [source.id, source]));
  const squadNames = new Set(enrichedSquad().map((p) => normalizeText(p.name)));
  return `<section class="card">
    <h2>Infortunati e probabili</h2>
    <div class="notice">
      <strong>Snapshot ${escapeHtml(availability?.matchday || "")}ª giornata · ${fmtDate(availability?.snapshotAt)}</strong><br>
      ${escapeHtml(availability?.note || "Dato non disponibile")}
    </div>
    ${(availability?.players || []).map((entry) => {
      const player = enrichedCatalog().find((p) => normalizeText(p.name) === normalizeText(entry.matchName));
      const inSquad = squadNames.has(normalizeText(entry.matchName));
      return `<article class="player"><div class="player-main">
        <div class="player-name">${escapeHtml(entry.matchName)} <span class="muted">(${escapeHtml(entry.team)})</span>
        ${entry.status === "out" ? `<span class="badge out">INDISPONIBILE</span>` : entry.status === "doubt" ? `<span class="badge doubt">IN DUBBIO ${entry.starterProb}%</span>` : `<span class="badge info">${escapeHtml(entry.status)} ${entry.starterProb}%</span>`}
        ${inSquad ? `<span class="badge info">Nella tua rosa</span>` : ""}</div>
        <p>${escapeHtml(entry.reason)}</p>
        <p class="small muted">Fonti: ${(entry.sourceIds || []).map((id) => sourceById[id] ? `<a href="${escapeHtml(sourceById[id].url)}" target="_blank" rel="noopener">${escapeHtml(sourceById[id].name)}</a>` : escapeHtml(id)).join(" · ") || "dato non disponibile"}</p>
        ${player ? `<p class="small muted">Fantamedia stimata ${fmt(player.fantamedia)} · Valore ${player.value}</p>` : ""}
      </div></article>`;
    }).join("") || `<p class="warn">Snapshot infortunati: dato non disponibile.</p>`}
    <h3>Cosa si aggiorna da solo e cosa no</h3>
    <p><strong>Automatico:</strong> catalogo, statistiche, classifica e calendario ESPN a ogni apertura e ogni 6 ore; infortuni dall'endpoint ESPN (direttamente dal telefono oppure dal file <code>data/espn-injuries.json</code> aggiornato da GitHub Actions alla pubblicazione). Gli indisponibili ESPN vengono aggiunti a questo elenco e esclusi dalla formazione.</p>
    <p><strong>Semi-manuale:</strong> probabili formazioni, ballottaggi e rientri in ottica Fantacalcio non hanno una fonte API pubblica affidabile. Restano nello snapshot curato <code>data/availability.json</code>, che ha precedenza su ESPN dove è più specifico e va aggiornato a ogni giornata da chi mantiene l'app. ${isAvailabilityStale(availability) ? `<span class="bad">Questo snapshot è vecchio (oltre 5 giorni): trattalo come non affidabile finché non viene aggiornato.</span>` : ""}</p>
    <p class="small muted">Ultimo aggiornamento infortuni ESPN: ${availability?.espnInjuriesAt ? fmtDate(availability.espnInjuriesAt) : "dato non disponibile"}${availability?.espnInjuriesOrigin ? ` · ${escapeHtml(availability.espnInjuriesOrigin)}` : ""}. Prossimo tentativo automatico: ${state.nextRefreshAt ? fmtDate(state.nextRefreshAt) : "alla prossima apertura"}.</p>
  </section>`;
}
function renderTransparency() {
  return `<section class="card">
    <h2>Trasparenza e fonti</h2>
    ${dataStatusHtml()}
    <h3>Fonti</h3>
    <ul>
      <li><a href="${ESPN_BASE}/teams" target="_blank" rel="noopener">ESPN public API — squadre Serie A</a></li>
      <li><a href="${ESPN_STANDINGS}" target="_blank" rel="noopener">ESPN public API — classifica Serie A</a></li>
      <li><a href="${ESPN_BASE}/scoreboard" target="_blank" rel="noopener">ESPN public API — calendario/risultati</a></li>
      <li><a href="${ESPN_INJURIES}" target="_blank" rel="noopener">ESPN public API — infortuni Serie A (aggiornamento automatico)</a></li>
      ${(availability?.sources || []).map((source) => `<li><a href="${escapeHtml(source.url)}" target="_blank" rel="noopener">${escapeHtml(source.name)}</a></li>`).join("")}
    </ul>
    <p>Snapshot infortunati/probabili: <strong>${fmtDate(availability?.snapshotAt)}</strong>, ${escapeHtml(availability?.matchday || "")}ª giornata.</p>
    <h3>Limiti noti</h3>
    <ul>
      <li>ESPN fornisce rose, statistiche, classifica e calendario, ma non quotazioni ufficiali Fantacalcio, voti ufficiali o probabili formazioni complete.</li>
      <li>Fantamedia, valore, titolarità stimata, trend e previsioni sono calcoli trasparenti dell'app, non dati ufficiali e non garanzie.</li>
      <li>La porta inviolata non è nel feed ESPN: per i portieri l'app usa una stima prudente da gol subiti e parate.</li>
      <li>Gli infortuni ESPN si aggiornano automaticamente (endpoint diretto, file pubblicato da GitHub Actions o cache locale, in quest'ordine, con origine e orario dichiarati). Probabili formazioni e ballottaggi restano uno snapshot curato datato in <code>data/availability.json</code>, aggiornato dal manutentore a ogni giornata perché non esiste una fonte API pubblica affidabile.</li>
      <li>L'app si aggiorna a ogni apertura e ogni 6 ore mentre resta aperta. Se sei offline o ESPN non risponde, usa gli ultimi dati buoni in cache e lo dichiara con data e ora.</li>
      <li>Nessun account: rosa, crediti e regole stanno in localStorage sul telefono di ciascun utente. Se cancella i dati del browser, deve reimportare il JSON esportato. Solo se attiva le notifiche ad app chiusa, al piccolo server push vanno la subscription del telefono, id/nomi/squadre dei giocatori in rosa e le preferenze eventi, con un id anonimo: nessun nome e nessuna email.</li>
      <li>Se la fetch ESPN fallisce per rete/CORS, l'app mostra errore e orario del tentativo e usa cache locale o snapshot incluso, dichiarandolo.</li>
    </ul>
    <h3>Esportazioni</h3>
    <div class="actions">
      <button class="primary-btn" data-action="export-user" type="button">Esporta i miei dati JSON</button>
      <button class="secondary-btn" data-action="export-catalog-json" type="button">Esporta catalogo JSON</button>
      <button class="secondary-btn" data-action="export-catalog-csv" type="button">Esporta catalogo CSV</button>
    </div>
  </section>
  ${installHtml()}`;
}

/* ---------------- Notifiche eventi rosa (runtime) ---------------- */
let eventPollTimer = null;
let eventCheckInFlight = null;
function notificationPermission() {
  if (typeof Notification === "undefined") return "unsupported";
  return Notification.permission; // granted | denied | default
}
async function showSystemNotification(event) {
  if (notificationPermission() !== "granted") return false;
  const options = { body: squadEventBody(event), tag: event.key, icon: "icons/icon-192.png" };
  try {
    const registration = await navigator.serviceWorker?.getRegistration?.();
    if (registration?.showNotification) { await registration.showNotification(squadEventTitle(event), options); return true; }
  } catch (error) { console.warn("showNotification SW fallita", error); }
  try { new Notification(squadEventTitle(event), options); return true; }
  catch (error) { console.warn("Notification fallita", error); return false; }
}
function recordNotificationHistory(events, notified) {
  const now = new Date().toISOString();
  const entries = events.map((event) => ({ ...event, at: now, notified }));
  state.notifications.history = [...entries.reverse(), ...state.notifications.history].slice(0, 50);
}
async function fetchTodaySquadEvents(squad) {
  const teamIds = new Set(squad.map((player) => String(player.teamId || "")).filter(Boolean));
  const today = new Date();
  const ymd = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, "0")}${String(today.getDate()).padStart(2, "0")}`;
  const payload = await fetchJson(`${ESPN_BASE}/scoreboard?dates=${ymd}`, { cache: "no-cache", timeoutMs: 15000 });
  const matches = (payload.events || []).filter((event) => {
    const competitors = event.competitions?.[0]?.competitors || [];
    const involvesSquad = competitors.some((c) => teamIds.has(String(c.team?.id)));
    const stateName = event.status?.type?.state || "";
    return involvesSquad && stateName !== "pre"; // in corso o finite oggi
  });
  const all = [];
  for (const match of matches.slice(0, 10)) {
    const competitors = match.competitions?.[0]?.competitors || [];
    const label = competitors.map((c) => c.team?.displayName || "").filter(Boolean).join(" – ");
    let events = parseEspnMatchEvents(match, { matchId: match.id, matchLabel: label });
    try {
      const summary = await fetchJson(`${ESPN_BASE}/summary?event=${match.id}`, { cache: "no-cache", timeoutMs: 15000 });
      const fromSummary = parseEspnMatchEvents(summary, { matchId: match.id, matchLabel: label });
      if (fromSummary.length) events = fromSummary; // summary ha anche assist/infortunio
    } catch (error) { console.warn("Summary ESPN non disponibile, uso scoreboard", error); }
    all.push(...events);
  }
  return all;
}
async function checkSquadEvents({ manual = false } = {}) {
  if (eventCheckInFlight) return eventCheckInFlight;
  eventCheckInFlight = (async () => {
    const squad = enrichedSquad();
    const notif = state.notifications;
    if (!squad.length) {
      notif.lastCheckAt = new Date().toISOString();
      notif.lastError = "Rosa vuota: inserisci i tuoi giocatori per ricevere gli avvisi.";
      saveState();
      if (manual) toast(notif.lastError);
      return { notify: [] };
    }
    try {
      const rawEvents = await fetchTodaySquadEvents(squad);
      const matched = matchSquadEvents(rawEvents, squad);
      const baseline = !notif.baselineDone;
      const selected = selectNewEvents(matched, notif.seenKeys, notif.prefs, { baseline });
      notif.seenKeys = selected.seenKeys;
      // Infortuni/indisponibilità rispetto alla baseline precedente
      let injuryAlerts = [];
      if (notif.prefs.injury) {
        const diff = injuryBaselineDiff(squad, notif.injuryBaseline);
        injuryAlerts = baseline ? [] : diff.alerts.filter((a) => !notif.seenKeys.includes(a.key));
        notif.injuryBaseline = diff.baseline;
        for (const alert of injuryAlerts) notif.seenKeys.push(alert.key);
      }
      const toNotify = [...selected.notify, ...injuryAlerts];
      const recordedOnly = baseline ? selected.recorded : [];
      if (recordedOnly.length) recordNotificationHistory(recordedOnly, false);
      if (toNotify.length) {
        recordNotificationHistory(toNotify, true);
        for (const event of toNotify) await showSystemNotification(event);
        toast(toNotify.length === 1
          ? `${squadEventTitle(toNotify[0])} ${squadEventBody(toNotify[0])}`
          : `${toNotify.length} nuovi avvisi sulla tua rosa: apri Notifiche rosa`);
      }
      notif.baselineDone = true;
      notif.lastCheckAt = new Date().toISOString();
      notif.lastError = null;
      saveState();
      if (manual && !toNotify.length) toast("Controllo fatto: nessun nuovo evento per la tua rosa");
      if (typeof document !== "undefined" && document.getElementById("app") &&
          (currentSection === "notifications" || toNotify.length)) render();
      return { notify: toNotify, baseline };
    } catch (error) {
      notif.lastCheckAt = new Date().toISOString();
      notif.lastError = `Controllo eventi non riuscito: ${error.message}`;
      saveState();
      if (manual) toast(notif.lastError);
      if (typeof document !== "undefined" && currentSection === "notifications") render();
      return { notify: [], error };
    }
  })();
  try { return await eventCheckInFlight; }
  finally { eventCheckInFlight = null; }
}
function scheduleEventPolling() {
  if (typeof window === "undefined") return;
  if (eventPollTimer) clearInterval(eventPollTimer);
  // Controllo ogni 60 secondi mentre l'app è aperta; quando torna visibile
  // o torna online, controllo immediato (gli eventi nel frattempo arrivano
  // tutti insieme, senza duplicati grazie alle chiavi salvate).
  eventPollTimer = setInterval(() => { checkSquadEvents(); }, EVENT_POLL_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") checkSquadEvents();
  });
  window.addEventListener("online", () => checkSquadEvents());
}
/* ---- Push ad app chiusa: iscrizione al server ---- */
let pushSyncTimer = null;
let pushSyncInFlight = null;
async function pushServerPost(path, payload) {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 15000) : null;
  try {
    const response = await fetch(`${PUSH_SERVER_URL}${path}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload), signal: controller?.signal,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok !== true) throw new Error(data.error || `server push: risposta ${response.status}`);
    return data;
  } finally { if (timer) clearTimeout(timer); }
}
async function getPushSubscription(createIfMissing) {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    throw new Error("notifiche push non supportate da questo browser (su iPhone serve l'app in schermata Home)");
  }
  const registration = await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription && createIfMissing) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
    });
  }
  return subscription;
}
async function syncPushSubscription({ createIfMissing = false } = {}) {
  if (pushSyncInFlight) return pushSyncInFlight;
  pushSyncInFlight = (async () => {
    const notif = state.notifications;
    try {
      if (notificationPermission() !== "granted") throw new Error("permesso notifiche non concesso");
      const subscription = await getPushSubscription(createIfMissing);
      if (!subscription) throw new Error("nessuna iscrizione push su questo telefono");
      notif.pushUserId = ensurePushUserId(notif.pushUserId);
      await pushServerPost("/subscribe", buildPushSubscribePayload({
        userId: notif.pushUserId, subscription,
        squad: enrichedSquad(), prefs: notif.prefs,
      }));
      notif.pushEnabled = true;
      notif.pushStatus = "active";
      notif.pushLastSyncAt = new Date().toISOString();
      notif.pushLastError = null;
      saveState();
      return true;
    } catch (error) {
      notif.pushStatus = "error";
      notif.pushLastError = error.message;
      saveState();
      console.warn("Sincronizzazione push fallita", error);
      return false;
    } finally {
      if (typeof document !== "undefined" && currentSection === "notifications") render();
    }
  })();
  try { return await pushSyncInFlight; }
  finally { pushSyncInFlight = null; }
}
// Rosa o preferenze cambiate: re-invia al server (con piccola attesa per
// raggruppare modifiche ravvicinate), solo se le push sono attive.
function schedulePushSync() {
  if (!state.notifications.pushEnabled) return;
  if (pushSyncTimer) clearTimeout(pushSyncTimer);
  pushSyncTimer = setTimeout(() => { syncPushSubscription(); }, 800);
}
async function enablePushNotifications() {
  if (typeof Notification === "undefined") {
    toast("Notifiche non supportate da questo browser: aggiungi l'app alla schermata Home");
    return;
  }
  const result = await Notification.requestPermission();
  if (result !== "granted") {
    toast("Notifiche non attivate: controlla le impostazioni del telefono");
    render();
    return;
  }
  toast("Attivazione notifiche ad app chiusa…");
  const ok = await syncPushSubscription({ createIfMissing: true });
  toast(ok ? "Notifiche ad app chiusa: attive" :
    "Permesso concesso, ma server non raggiungibile: per ora avvisi solo ad app aperta, riprova tra poco");
  render();
  checkSquadEvents();
}
async function disablePushNotifications() {
  const notif = state.notifications;
  try {
    if (isValidPushUserId(notif.pushUserId)) {
      await pushServerPost("/unsubscribe", { userId: notif.pushUserId });
    }
  } catch (error) { console.warn("Disiscrizione server fallita", error); }
  try {
    const subscription = await getPushSubscription(false);
    if (subscription) await subscription.unsubscribe();
  } catch (error) { console.warn("Disiscrizione telefono fallita", error); }
  notif.pushEnabled = false;
  notif.pushStatus = "off";
  notif.pushLastError = null;
  saveState();
  toast("Notifiche ad app chiusa disattivate");
  render();
}
function renderNotifications() {
  const notif = state.notifications;
  const permission = notificationPermission();
  const pushActive = permission === "granted" && notif.pushEnabled && notif.pushStatus === "active";
  const permissionHtml = pushActive
    ? `<div class="notice success"><strong>Notifiche ad app chiusa: attive.</strong> Anche con l'app chiusa e il telefono bloccato ricevi l'avviso quando un tuo giocatore fa gol, assist, prende un cartellino o si fa male.${notif.pushLastSyncAt ? ` Ultima sincronizzazione col server: ${fmtDate(notif.pushLastSyncAt)}.` : ""}</div>
       <div class="actions"><button class="secondary-btn" data-action="disable-notifications" type="button">Disattiva notifiche ad app chiusa</button></div>`
    : permission === "denied"
      ? `<div class="notice error">Notifiche del telefono <strong>bloccate</strong>: le hai negate. Per attivarle vai nelle impostazioni del telefono/browser per questo sito e consenti le notifiche. Intanto gli avvisi restano visibili qui nell'app.</div>`
      : permission === "unsupported"
        ? `<div class="notice error">Questo browser non supporta le notifiche del telefono. Su iPhone funzionano solo con l'app aggiunta alla schermata Home (iOS recente); su Android installa l'app da Chrome. Gli avvisi restano comunque visibili qui nell'app.</div>`
        : permission === "granted"
          ? `<div class="notice error">Permesso notifiche concesso, ma le notifiche ad app chiusa <strong>non sono ancora attive</strong>${notif.pushLastError ? `: ${escapeHtml(notif.pushLastError)}` : ""}. Per ora gli avvisi valgono solo mentre l'app è aperta: tocca Riprova.</div>
             <div class="actions"><button class="primary-btn" data-action="enable-notifications" type="button">Riprova ad attivare</button></div>`
          : `<div class="notice">Tocca il pulsante per ricevere le notifiche sul telefono <strong>anche ad app chiusa</strong>, non solo gli avvisi dentro l'app.</div>
             <div class="actions"><button class="primary-btn" data-action="enable-notifications" type="button">Attiva notifiche sul telefono</button></div>`;
  const toggles = EVENT_TYPES.map((type) => `
    <label><input type="checkbox" data-notif-pref="${type}" ${notif.prefs[type] ? "checked" : ""} style="width:auto">
    ${EVENT_LABEL[type]}</label>`).join("");
  const history = notif.history.length ? notif.history.map((entry) => `
    <article class="player"><div class="player-left"><div class="player-main">
      <div class="player-name">${escapeHtml(squadEventTitle(entry))}</div>
      <div class="player-meta">${escapeHtml(squadEventBody(entry))}${entry.team ? ` · ${escapeHtml(entry.team)}` : ""}</div>
      <div class="player-meta">Avviso del ${fmtDate(entry.at)}${entry.notified ? "" : " · già successo al primo controllo, registrato senza notifica"}</div>
    </div></div></article>`).join("")
    : `<p class="muted">Nessun avviso ancora. Quando un tuo giocatore segna, fa assist, prende un cartellino o si fa male, lo trovi qui.</p>`;
  return `
    <section class="card">
      <h2>Avvisi sui tuoi giocatori</h2>
      <p>Ti avviso quando un giocatore della tua rosa fa <strong>gol</strong>, fa <strong>assist</strong>, prende un <strong>giallo</strong> o un <strong>rosso</strong>, oppure risulta <strong>infortunato/indisponibile</strong>.</p>
      ${permissionHtml}
      <h3>Cosa vuoi ricevere</h3>
      <div class="form-grid">${toggles}</div>
      <div class="actions">
        <button class="primary-btn" data-action="check-events-now" type="button">Controlla ora</button>
      </div>
      <p class="muted small">Ultimo controllo: <strong>${notif.lastCheckAt ? fmtDate(notif.lastCheckAt) : "mai"}</strong> · Fonte: ESPN (partite di oggi) · Controllo automatico ogni 60 secondi mentre l'app è aperta.
      ${notif.lastError ? `<br><span class="warn">${escapeHtml(notif.lastError)}</span>` : ""}</p>
      <div class="notice">Come funziona davvero: ${pushActive
        ? "un piccolo server controlla le partite e ti manda la notifica anche ad app chiusa e telefono bloccato. Dentro l'app resta comunque l'elenco completo degli avvisi, senza duplicati."
        : "finché le notifiche ad app chiusa non risultano attive qui sopra, gli avvisi arrivano mentre l'app è aperta o in background recente; alla riapertura trovi comunque tutto l'elenco qui sotto, senza duplicati."}
      L'infortunio in partita può non essere segnalato subito dalla fonte ESPN: a volte arriva solo con l'aggiornamento infortuni successivo.
      <br>Privacy: al server delle notifiche vanno solo l'iscrizione push di questo telefono, gli id/nomi/squadre dei giocatori della tua rosa e le tue preferenze qui sopra, con un id anonimo generato sul telefono. Nessun nome, nessuna email, nessun account. Con “Disattiva” l'iscrizione viene cancellata dal server e dal telefono.</div>
    </section>
    <section class="card">
      <h2>Ultimi avvisi</h2>
      ${history}
    </section>`;
}

function render() {
  renderNav();
  const views = {
    home: renderHome, squad: renderSquad, lineup: renderLineup, trade: renderTrade,
    auction: renderAuction, market: renderMarket, availability: renderAvailability,
    transparency: renderTransparency, notifications: renderNotifications,
  };
  $("#app").innerHTML = (views[currentSection] || renderHome)();
  bindDynamic();
}

function download(filename, content, type = "application/json") {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function exportUserData() {
  const payload = {
    exportedAt: new Date().toISOString(),
    app: "Fantacalcio PWA",
    teamName: state.teamName,
    creditsTotal: state.creditsTotal,
    creditsSpent: creditsSpent(),
    creditsLeft: creditsLeft(),
    rules: state.rules,
    squad: enrichedSquad().map((player) => ({
      playerId: player.id, name: player.name, team: player.team,
      role: player.role, roleOverride: player.roleOverride || undefined, paid: player.paid,
    })),
  };
  download("fantacalcio-miei-dati.json", JSON.stringify(payload, null, 2));
  toast("Dati esportati");
}
async function loadExampleSquad() {
  try {
    const example = await fetchJson("data/example-squad.json");
    const all = enrichedCatalog();
    const squad = [];
    const missing = [];
    for (const entry of example.players) {
      const player = all.find((candidate) =>
        normalizeText(candidate.name) === normalizeText(entry.matchName) &&
        normalizeText(candidate.team) === normalizeText(entry.team));
      if (player) squad.push({ playerId: player.id, paid: entry.paid, roleOverride: entry.roleOverride || "" });
      else missing.push(entry.matchName);
    }
    if (!squad.length) throw new Error("catalogo non caricato o giocatori di esempio non trovati");
    state.teamName = example.teamName;
    state.creditsTotal = example.creditsTotal;
    state.rules = normalizeRules(example.rules);
    state.squad = squad;
    saveState(); schedulePushSync();
    toast(`Rosa di esempio caricata: ${squad.length} giocatori${missing.length ? `, non trovati: ${missing.join(", ")}` : ""}`);
    render();
  } catch (error) {
    toast(`Rosa di esempio non caricata: ${error.message}`);
  }
}
async function importUserData(file) {
  try {
    const payload = JSON.parse(await file.text());
    const all = enrichedCatalog();
    const entries = payload.squad || payload.players || [];
    const squad = [];
    const missing = [];
    for (const entry of entries) {
      const player = all.find((candidate) => String(candidate.id) === String(entry.playerId)) ||
        all.find((candidate) => normalizeText(candidate.name) === normalizeText(entry.name || entry.matchName) &&
          (!entry.team || normalizeText(candidate.team) === normalizeText(entry.team)));
      if (player) squad.push({ playerId: player.id, paid: Number(entry.paid) || 0, roleOverride: entry.roleOverride || "" });
      else missing.push(entry.name || entry.matchName || entry.playerId);
    }
    if (!squad.length) throw new Error("nessun giocatore riconosciuto nel file");
    state.teamName = payload.teamName || state.teamName;
    state.creditsTotal = Number(payload.creditsTotal) || state.creditsTotal;
    state.rules = normalizeRules(payload.rules);
    state.squad = squad;
    saveState(); schedulePushSync();
    toast(`Importati ${squad.length} giocatori${missing.length ? `, non trovati: ${missing.join(", ")}` : ""}`);
    render();
  } catch (error) {
    toast(`Importazione fallita: ${error.message}`);
  }
}
function bindDynamic() {
  document.querySelectorAll("[data-go]").forEach((button) => {
    button.addEventListener("click", () => go(button.dataset.go));
  });
  const bindSearch = (id, key) => {
    const input = document.getElementById(id);
    if (!input) return;
    input.addEventListener("input", () => {
      ui[key] = input.value;
      const position = input.selectionStart;
      render();
      const next = document.getElementById(id);
      if (next) { next.focus(); next.setSelectionRange(position, position); }
    });
  };
  bindSearch("squadSearch", "squadSearch");
  bindSearch("tradeGiveSearch", "tradeGiveSearch");
  bindSearch("tradeGetSearch", "tradeGetSearch");
  bindSearch("auctionSearch", "auctionSearch");
  bindSearch("marketSearch", "marketSearch");
  const squadRole = $("#squadRole");
  if (squadRole) squadRole.addEventListener("change", () => { ui.squadRole = squadRole.value; render(); });

  document.querySelectorAll("[data-add-squad]").forEach((button) => button.addEventListener("click", () => {
    const id = button.dataset.addSquad;
    const paid = Number(document.getElementById(`paid-${id}`)?.value) || 0;
    if (!state.squad.some((entry) => String(entry.playerId) === String(id))) {
      state.squad.push({ playerId: id, paid, roleOverride: "" });
      saveState(); schedulePushSync();
      toast("Giocatore aggiunto alla rosa");
      render();
    }
  }));
  document.querySelectorAll("[data-remove-squad]").forEach((button) => button.addEventListener("click", () => {
    state.squad = state.squad.filter((entry) => String(entry.playerId) !== String(button.dataset.removeSquad));
    saveState(); schedulePushSync(); render();
  }));
  document.querySelectorAll("[data-paid]").forEach((input) => input.addEventListener("change", () => {
    const entry = state.squad.find((item) => String(item.playerId) === String(input.dataset.paid));
    if (entry) { entry.paid = Number(input.value) || 0; saveState(); render(); }
  }));
  document.querySelectorAll("[data-role-override]").forEach((select) => select.addEventListener("change", () => {
    const entry = state.squad.find((item) => String(item.playerId) === String(select.dataset.roleOverride));
    if (entry) { entry.roleOverride = select.value; saveState(); toast("Ruolo nella tua lega aggiornato"); render(); }
  }));
  document.querySelectorAll("[data-add-trade]").forEach((button) => button.addEventListener("click", () => {
    const [side, id] = button.dataset.addTrade.split(":");
    const list = side === "give" ? ui.tradeGive : ui.tradeGet;
    if (!list.includes(id)) list.push(id);
    ui.tradeResult = null;
    render();
  }));
  document.querySelectorAll("[data-remove-trade]").forEach((button) => button.addEventListener("click", () => {
    const [side, id] = button.dataset.removeTrade.split(":");
    if (side === "give") ui.tradeGive = ui.tradeGive.filter((item) => item !== id);
    else ui.tradeGet = ui.tradeGet.filter((item) => item !== id);
    ui.tradeResult = null;
    render();
  }));
  document.querySelectorAll("[data-auction-target]").forEach((button) => button.addEventListener("click", () => {
    ui.auctionTargetId = button.dataset.auctionTarget;
    const target = playerById(ui.auctionTargetId);
    ui.auctionOffer = target ? Math.max(1, Math.round(maxAuctionPrice(target, Math.max(1, creditsLeft()), state.creditsTotal) * 0.7)) : 1;
    ui.auctionMessage = "";
    render();
  }));
  document.querySelectorAll("[data-compare]").forEach((button) => button.addEventListener("click", () => {
    const id = button.dataset.compare;
    if (!ui.compareA) ui.compareA = id;
    else if (!ui.compareB && ui.compareA !== id) ui.compareB = id;
    else { ui.compareA = id; ui.compareB = null; }
    render();
  }));
  document.querySelectorAll("[data-notif-pref]").forEach((input) => input.addEventListener("change", () => {
    state.notifications.prefs[input.dataset.notifPref] = input.checked;
    saveState(); schedulePushSync();
    toast(input.checked ? "Avviso attivato" : "Avviso disattivato");
  }));
  const importFile = $("#importFile");
  if (importFile) importFile.addEventListener("change", () => {
    if (importFile.files[0]) importUserData(importFile.files[0]);
  });
  document.querySelectorAll("[data-action]").forEach((button) => button.addEventListener("click", async () => {
    const action = button.dataset.action;
    if (action === "load-example") await loadExampleSquad();
    if (action === "export-user") exportUserData();
    if (action === "clear-squad" && confirm("Svuotare la rosa salvata su questo telefono?")) {
      state.squad = []; saveState(); schedulePushSync(); render();
    }
    if (action === "save-settings") {
      state.teamName = $("#teamName").value.trim() || "La mia squadra";
      state.creditsTotal = Number($("#creditsTotal").value) || 0;
      for (const key of ["bonusGol", "bonusAssist", "malusAmmonizione", "malusEspulsione", "bonusPortaInviolata", "malusGolSubito"]) {
        const input = document.getElementById(`rule-${key}`);
        if (input) state.rules[key] = Number(input.value) || 0;
      }
      const modifier = document.getElementById("rule-modificatoreDifesa");
      if (modifier) state.rules.modificatoreDifesa = modifier.checked;
      const captainRule = document.getElementById("rule-capitanoAttivo");
      if (captainRule) state.rules.capitanoAttivo = captainRule.checked;
      const subsRule = document.getElementById("rule-sostituzioni");
      if (subsRule) state.rules.sostituzioni = subsRule.value;
      state.rules = normalizeRules(state.rules);
      saveState(); toast("Squadra e regole salvate"); render();
    }
    if (action === "analyze-trade") {
      const give = ui.tradeGive.map(playerById).filter(Boolean);
      const get = ui.tradeGet.map(playerById).filter(Boolean);
      ui.tradeResult = { ...analyzeTrade(give, get), giveNames: give.map((p) => p.name), getNames: get.map((p) => p.name) };
      render();
    }
    if (action === "clear-trade") { ui.tradeGive = []; ui.tradeGet = []; ui.tradeResult = null; render(); }
    if (action === "clear-compare") { ui.compareA = null; ui.compareB = null; render(); }
    if (action === "simulate-bid" || action === "opponent-bid") {
      const target = playerById(ui.auctionTargetId);
      if (!target) return;
      let offer = Number(document.getElementById("auctionOffer")?.value) || ui.auctionOffer || 1;
      if (action === "opponent-bid") offer += offer < 50 ? 1 : 5;
      ui.auctionOffer = offer;
      const maxPrice = maxAuctionPrice(target, Math.max(1, creditsLeft()), state.creditsTotal);
      const winProb = clamp(Math.round(100 / (1 + Math.exp(-(offer - maxPrice * 0.82) / Math.max(3, maxPrice * 0.12)))), 3, 97);
      ui.auctionMessage = offer > creditsLeft()
        ? `Fermati: ${offer} supera i crediti rimasti (${creditsLeft()}).`
        : offer >= maxPrice
          ? `Fermati o rilancia solo se è il tuo obiettivo principale: sei al prezzo massimo consigliato (${maxPrice}). Probabilità stimata di aggiudicazione ${winProb}%.`
          : offer >= maxPrice * 0.8
            ? `Cautela: sei vicino al massimo consigliato (${maxPrice}). Probabilità stimata ${winProb}%.`
            : `Puoi rilanciare: margine fino a ${maxPrice} crediti. Probabilità stimata a ${offer}: ${winProb}%.`;
      render();
    }
    if (action === "export-catalog-json") {
      download("fantacalcio-catalogo.json", JSON.stringify({ exportedAt: new Date().toISOString(), catalog, availability }, null, 2));
    }
    if (action === "export-catalog-csv") {
      const rows = [["id", "nome", "squadra", "ruolo", "eta", "presenze", "gol", "assist", "ammonizioni", "espulsioni", "fantamedia_stimata", "valore_stimato", "titolarita", "indisponibile"]];
      for (const p of enrichedCatalog()) rows.push([p.id, p.name, p.team, p.role, p.age || "", p.appearances, p.goals, p.assists, p.yellowCards, p.redCards, p.fantamedia ?? "", p.value, p.starterProb, p.unavailable ? "si" : "no"]);
      const csv = rows.map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(";")).join("\n");
      download("fantacalcio-catalogo.csv", csv, "text/csv;charset=utf-8");
    }
    if (action === "enable-notifications") await enablePushNotifications();
    if (action === "disable-notifications") await disablePushNotifications();
    if (action === "check-events-now") {
      toast("Controllo eventi in corso…");
      await checkSquadEvents({ manual: true });
      render();
    }
    if (action === "install") {
      if (deferredInstallPrompt) {
        deferredInstallPrompt.prompt();
        await deferredInstallPrompt.userChoice;
        deferredInstallPrompt = null;
      } else {
        toast("Usa Condividi → Aggiungi a schermata Home su iPhone, o menu Chrome → Installa app su Android");
      }
    }
  }));
}
let waitingServiceWorker = null;
let reloadingForUpdate = false;
function showUpdateBanner(worker) {
  waitingServiceWorker = worker;
  const banner = document.getElementById("updateBanner");
  if (banner) banner.hidden = false;
}
async function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.register("sw.js");
    if (registration.waiting && navigator.serviceWorker.controller) showUpdateBanner(registration.waiting);
    registration.addEventListener("updatefound", () => {
      const installing = registration.installing;
      if (!installing) return;
      installing.addEventListener("statechange", () => {
        if (installing.state === "installed" && navigator.serviceWorker.controller) {
          showUpdateBanner(registration.waiting || installing);
        }
      });
    });
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (reloadingForUpdate) return;
      reloadingForUpdate = true;
      window.location.reload();
    });
    // Controlla una nuova versione dell'app a ogni apertura e ogni 6 ore.
    registration.update().catch(() => {});
    setInterval(() => registration.update().catch(() => {}), AUTO_REFRESH_MS);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") registration.update().catch(() => {});
    });
  } catch (error) {
    console.warn("Service worker non registrato", error);
  }
}
async function init() {
  loadState();
  renderNav();
  $("#menuBtn").addEventListener("click", () => openMenu(true));
  $("#closeMenuBtn").addEventListener("click", () => openMenu(false));
  $("#scrim").addEventListener("click", () => openMenu(false));
  document.addEventListener("keydown", (event) => { if (event.key === "Escape") openMenu(false); });
  $("#mainNav").addEventListener("click", (event) => {
    const button = event.target.closest("[data-section]");
    if (button) go(button.dataset.section);
  });
  $("#refreshBtn").addEventListener("click", async () => {
    toast("Aggiornamento dati in corso…");
    await refreshAllData({ manual: true });
  });
  const updateBtn = document.getElementById("updateBtn");
  if (updateBtn) updateBtn.addEventListener("click", () => {
    // I dati utente stanno in localStorage e non vengono toccati dall'aggiornamento.
    if (waitingServiceWorker) waitingServiceWorker.postMessage({ type: "SKIP_WAITING" });
    else window.location.reload();
  });
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredInstallPrompt = event;
    const button = $("#installBtn");
    if (button) button.hidden = false;
  });
  $("#installBtn").addEventListener("click", async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    $("#installBtn").hidden = true;
  });
  // Mostra subito cache/snapshot se disponibili, poi aggiorna da solo in background.
  await loadCatalog();
  await loadAvailability();
  render();
  scheduleAutoRefresh();
  await registerServiceWorker();
  scheduleEventPolling();
  // Se le push erano attive, re-invia iscrizione+rosa al server a ogni
  // apertura: copre iscrizioni scadute e rosa cambiata su un altro giro.
  if (state.notifications.pushEnabled && notificationPermission() === "granted") {
    syncPushSubscription({ createIfMissing: true });
  }
  refreshAllData().then(() => { checkSquadEvents(); schedulePushSync(); });
}
if (typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", init);
}
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    normalizeText, searchPlayers, computePlayer, enrichPlayers, bestLineup, normalizeRules, DEFAULT_RULES,
    analyzeTrade, auctionBudget, maxAuctionPrice, availabilityFor,
    parseEspnInjuries, espnInjuriesPayloadRecognized, espnInjuriesFromCatalog, mergeAvailability,
    isAvailabilityStale, AUTO_REFRESH_MS,
    EVENT_TYPES, EVENT_LABEL, EVENT_POLL_MS, normalizeNotificationPrefs,
    normalizeNotificationsState, parseEspnMatchEvents, matchSquadEvents,
    selectNewEvents, injuryBaselineDiff, squadEventTitle, squadEventBody,
    PUSH_SERVER_URL, VAPID_PUBLIC_KEY, urlBase64ToUint8Array, isValidPushUserId,
    ensurePushUserId, buildPushSubscribePayload, parsePushPayload,
  };
}
