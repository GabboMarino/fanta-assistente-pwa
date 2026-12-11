const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const app = require("../app.js");

const root = path.join(__dirname, "..");
const availability = JSON.parse(fs.readFileSync(path.join(root, "data/availability.json"), "utf8"));
const example = JSON.parse(fs.readFileSync(path.join(root, "data/example-squad.json"), "utf8"));
const snapshot = JSON.parse(fs.readFileSync(path.join(root, "data/catalog-snapshot.json"), "utf8"));
const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.webmanifest"), "utf8"));

assert.equal(manifest.display, "standalone");
assert.ok(manifest.icons.some((icon) => icon.sizes === "192x192"));
assert.ok(manifest.icons.some((icon) => icon.sizes === "512x512" && icon.purpose === "maskable"));
for (const icon of manifest.icons) assert.ok(fs.existsSync(path.join(root, icon.src)), icon.src);
assert.ok(snapshot.players.length >= 600, "catalogo snapshot");
assert.equal(example.players.length, 25);
assert.equal(example.players.reduce((sum, p) => sum + p.paid, 0), 999);

const enriched = app.enrichPlayers(snapshot.players, {
  availability,
  standings: snapshot.standings,
  fixtures: snapshot.fixtures,
  now: new Date("2026-12-11T12:00:00+01:00"),
});
assert.equal(app.searchPlayers(enriched, "Kone").some((p) => p.name === "Manu Koné"), true, "ricerca senza accenti");

const byNameTeam = (entry) => enriched.find((p) =>
  app.normalizeText(p.name) === app.normalizeText(entry.matchName) &&
  app.normalizeText(p.team) === app.normalizeText(entry.team));
const squad = example.players.map((entry) => {
  const player = byNameTeam(entry);
  assert.ok(player, `giocatore esempio non trovato: ${entry.matchName}`);
  return { ...player, paid: entry.paid, roleOverride: entry.roleOverride || "", effectiveRole: entry.roleOverride || player.role };
});
const chukwueze = squad.find((p) => p.name === "Samuel Chukwueze");
assert.equal(chukwueze.role, "A");
assert.equal(chukwueze.effectiveRole, "C", "ruolo efficace di lega");

const { best, alternatives } = app.bestLineup(squad);
assert.equal(best.starters.length, 11, "11 titolari");
assert.ok(alternatives.length >= 7, "moduli alternativi");
for (const unavailableName of ["Alessandro Bastoni", "Vasilije Adzic", "Samuel Chukwueze", "Alex Meret", "Moise Kean"]) {
  assert.equal(best.starters.some((p) => p.name === unavailableName), false, `${unavailableName} non deve essere titolare`);
  assert.equal(best.bench.some((p) => p.name === unavailableName), false, `${unavailableName} non deve essere in panchina`);
}
assert.ok(best.captain && !best.captain.unavailable, "capitano disponibile");
assert.ok(best.bench.length >= 1 && best.bench.length <= 7, "panchina");
const tiago = squad.find((p) => p.name === "Tiago Gabriel");
assert.equal(tiago.starterProb, 40, "Tiago Gabriel dubbio 40%");
assert.equal(squad.find((p) => p.name === "Antonio Raimondo").starterProb, 22, "Raimondo panchina 22%");

const beto = squad.find((p) => p.name === "Beto");
const lautaro = enriched.find((p) => p.name.includes("Lautaro"));
assert.ok(lautaro, "Lautaro nel catalogo");
const trade = app.analyzeTrade([beto], [lautaro]);
assert.ok(trade.score >= 1 && trade.score <= 10, "voto scambio 1-10");
assert.ok(["ACCETTA", "RILANCIA", "RIFIUTA"].includes(trade.verdict));

const budget = app.auctionBudget(500, squad);
assert.ok(Object.values(budget).every((row) => row.budget >= 0), "budget asta");
assert.ok(app.maxAuctionPrice(lautaro, 500, 1000) > 0, "prezzo massimo asta");

/* ---- Auto-aggiornamento: infortuni ESPN, merge, workflow, service worker ---- */
assert.equal(app.AUTO_REFRESH_MS, 6 * 60 * 60 * 1000, "refresh automatico ogni 6 ore");

// Parser ESPN: forma piatta, per squadra, per atleta
const espnFlat = app.parseEspnInjuries({ injuries: [{
  team: { id: 114, displayName: "Napoli" },
  athlete: { id: 999001, displayName: "Alex Meret" },
  status: "Out", injury: { type: "Shoulder" }, returnDate: "2027-01-15T00:00Z",
}]});
assert.equal(espnFlat.length, 1);
assert.equal(espnFlat[0].status, "out");
assert.equal(espnFlat[0].starterProb, 0);

const espnByTeam = app.parseEspnInjuries({ injuries: [{
  team: { id: 239, displayName: "Torino" },
  injuries: [{ athlete: { id: 999002, displayName: "Ché Adams" }, status: "Out",
    details: { type: "Muscle", detail: "Thigh" } }],
}]});
assert.equal(espnByTeam.length, 1);
assert.equal(espnByTeam[0].matchName, "Ché Adams");


// Forma REALE endpoint ESPN: {injuries:[{id:teamId, displayName:teamName,
//   injuries:[{id, athlete:{id,displayName}, status, type:{name,abbreviation},
//   details:{side,fantasyStatus,returnDate}, shortComment}]}]}
const espnReal = app.parseEspnInjuries({ injuries: [{
  id: "114", displayName: "Napoli",
  injuries: [{
    id: "555", athlete: { id: "999003", displayName: "Alex Meret", shortName: "A. Meret" },
    status: "Out", date: "2026-12-01T00:00Z",
    type: { name: "Shoulder", abbreviation: "SHO" },
    details: { side: "Left", fantasyStatus: "Out", returnDate: "2027-01-15T00:00Z" },
    shortComment: "Meret out",
  }],
}, {
  id: "239", displayName: "Torino", injuries: [],
}]});
assert.equal(espnReal.length, 1, "forma reale ESPN: 1 giocatore, non la squadra");
assert.equal(espnReal[0].matchName, "Alex Meret");
assert.equal(espnReal[0].team, "Napoli");
assert.equal(espnReal[0].teamId, "114");
assert.equal(espnReal[0].status, "out");
assert.match(espnReal[0].reason, /Shoulder/);
assert.doesNotMatch(espnReal[0].reason, /object Object/);
// Vuoto valido vs formato sconosciuto
assert.equal(app.espnInjuriesPayloadRecognized({ injuries: [] }), true, "vuoto ESPN riconosciuto");
assert.equal(app.espnInjuriesPayloadRecognized({ injuries: [{ id: "1", displayName: "X", injuries: [] }] }), true);
assert.equal(app.espnInjuriesPayloadRecognized({ foo: 1 }), false, "formato sconosciuto non riconosciuto");
assert.deepEqual(app.parseEspnInjuries({ injuries: [] }), []);
// Contrasto scheda informativa (dark mode): testo esplicito su sfondo chiaro + override dark
const stylesCss = fs.readFileSync(path.join(root, "styles.css"), "utf8");
assert.match(stylesCss, /\.notice\{[^}]*color:#14231b/, "notice: colore testo esplicito");
assert.match(stylesCss, /prefers-color-scheme:dark[\s\S]*\.notice\{background:#2a2113;color:#f5e9d0\}/, "notice dark mode leggibile");
assert.match(stylesCss, /prefers-color-scheme:dark[\s\S]*\.success\{background:#123324;color:#d9f2e2\}/, "success dark mode leggibile");

// Merge: lo snapshot curato ha precedenza (Meret resta con rientro 22ª curato),
// ESPN aggiunge Adams che non era nello snapshot.
const merged = app.mergeAvailability(availability, [...espnFlat, ...espnByTeam],
  { fetchedAt: "2026-12-11T16:00:00Z", origin: "test" });
const mergedMeret = merged.players.filter((p) => p.matchName === "Alex Meret");
assert.equal(mergedMeret.length, 1, "Meret non duplicato dal merge");
assert.match(mergedMeret[0].reason, /22ª/, "precedenza allo snapshot curato per Meret");
assert.equal(merged.espnInjuriesAdded, 1, "solo Adams aggiunto da ESPN");
assert.ok(merged.sources.some((s) => s.id === "espn-injuries"), "fonte ESPN dichiarata");

// Formazione con merge: Adams (indisponibile ESPN) escluso da titolari e panchina
const enrichedMerged = app.enrichPlayers(snapshot.players, {
  availability: merged, standings: snapshot.standings, fixtures: snapshot.fixtures,
  now: new Date("2026-12-11T12:00:00+01:00"),
});
const squadMerged = example.players.map((entry) => {
  const player = enrichedMerged.find((p) =>
    app.normalizeText(p.name) === app.normalizeText(entry.matchName) &&
    app.normalizeText(p.team) === app.normalizeText(entry.team));
  return { ...player, paid: entry.paid, roleOverride: entry.roleOverride || "",
    effectiveRole: entry.roleOverride || player.role };
});
const lineupMerged = app.bestLineup(squadMerged).best;
assert.equal(lineupMerged.starters.length, 11, "11 titolari anche col merge ESPN");
assert.equal(lineupMerged.starters.some((p) => p.name === "Ché Adams"), false, "Adams out ESPN non titolare");
assert.equal(lineupMerged.bench.some((p) => p.name === "Ché Adams"), false, "Adams out ESPN non in panchina");
for (const name of ["Alessandro Bastoni", "Vasilije Adzic", "Samuel Chukwueze", "Alex Meret", "Moise Kean"]) {
  assert.equal(lineupMerged.starters.some((p) => p.name === name), false, `${name} escluso col merge`);
}

// Snapshot vecchio segnalato
assert.equal(app.isAvailabilityStale(availability, new Date("2026-12-11T14:00:00+01:00")), false, "snapshot fresco");
assert.equal(app.isAvailabilityStale(availability, new Date("2026-12-25T14:00:00+01:00")), true, "snapshot vecchio");

// File e configurazioni auto-aggiornamento
const espnFile = JSON.parse(fs.readFileSync(path.join(root, "data/espn-injuries.json"), "utf8"));
assert.ok(Array.isArray(espnFile.players), "data/espn-injuries.json valido");
const workflow = fs.readFileSync(path.join(root, ".github/workflows/update-data.yml"), "utf8");
assert.match(workflow, /schedule:/, "workflow con schedule");
assert.match(workflow, /cron:/, "workflow con cron");
assert.match(workflow, /workflow_dispatch/, "workflow avviabile a mano");
assert.match(workflow, /contents: write/, "workflow con permesso di commit");
assert.match(workflow, /update-snapshot\.py/, "workflow esegue lo script dati");
const sw = fs.readFileSync(path.join(root, "sw.js"), "utf8");
assert.match(sw, /networkFirst/, "service worker network-first");
assert.match(sw, /SKIP_WAITING/, "service worker aggiorna su conferma utente");
const appJs = fs.readFileSync(path.join(root, "app.js"), "utf8");
assert.match(appJs, /refreshAllData/, "refresh automatico in app");
assert.match(appJs, /Nuova versione|updateBanner/, "banner nuova versione in app");
const indexHtml = fs.readFileSync(path.join(root, "index.html"), "utf8");
assert.match(indexHtml, /Aggiorna ora/, "pulsante Aggiorna ora");
assert.match(indexHtml, /updateBanner/, "banner aggiornamento in pagina");

console.log(JSON.stringify({
  ok: true,
  players: snapshot.players.length,
  module: best.module,
  captain: best.captain.name,
  starters: best.starters.map((p) => p.name),
  bench: best.bench.map((p) => p.name),
  trade: { score: trade.score, verdict: trade.verdict, giveValue: trade.giveValue, getValue: trade.getValue },
}, null, 2));
