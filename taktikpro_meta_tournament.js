#!/usr/bin/env node
/**
 * TaktikPro 2D — Gece Otomatik Taktik Meta Turnuvası (Çok Çekirdekli)
 * 6 ana taktik arketipini Eşit OVR Ayna Kulüp maçlarında lig usulü karşılaştırır.
 * Çıktılar:
 *   - <outDir>/meta-report.json  (puan tablosu + karşı-taktik matrisi)
 *   - <outDir>/meta-report.md    (GitHub'da okunabilir Türkçe Meta Raporu)
 *
 * Kullanım:
 *   node taktikpro_meta_tournament.js index.html --matches=6 --workers=4 --out-dir=ai_outputs
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const r2 = (v) => Math.round(v * 100) / 100;

const ARCHETYPES = [
  { id: 'gegenpress',  name: 'Gegenpress (Yüksek Pres)',   tactics: { mentality: 2,  pressing: 3, defLine: 2, passing: 1, tempo: 2, width: 2 } },
  { id: 'tikitaka',    name: 'Tiki-Taka (Kısa Pas)',       tactics: { mentality: 1,  pressing: 2, defLine: 2, passing: 0, tempo: 1, width: 1 } },
  { id: 'counter_bus', name: 'Derin Kontra (Otobüs)',      tactics: { mentality: -2, pressing: 0, defLine: 0, passing: 2, tempo: 2, width: 1 } },
  { id: 'wing_play',   name: 'Kanat Yükleme (Geniş)',      tactics: { mentality: 1,  pressing: 1, defLine: 1, passing: 2, tempo: 1, width: 2 } },
  { id: 'balanced',    name: 'Dengeli Orta Blok',          tactics: { mentality: 0,  pressing: 1, defLine: 1, passing: 1, tempo: 1, width: 1 } },
  { id: 'all_out',     name: 'Tam Saha Hücum (Ultra)',     tactics: { mentality: 2,  pressing: 2, defLine: 2, passing: 2, tempo: 2, width: 2 } },
];

function extractEngine(htmlPath) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1])
    .filter((s) => s.trim().length > 0);
  let engineScript = scripts.find((s) => s.includes('_runHeadless11v11Match') && s.includes('class MatchEngine'));
  if (!engineScript) throw new Error('HTML içinde MatchEngine script bloğu bulunamadı.');

  // İki takımın da taktiğini dışarıdan belirleyebilmek ve eşit OVR ayna kulüp kullanmak için bellek içi yama
  const oldClubBlock = `const homeClub = cloneClub(CLUBS[idxHome]);
      const awayClub = cloneClub(CLUBS[idxAway]);`;
  const newClubBlock = `const homeClub = cloneClub(CLUBS[idxHome]);
      const awayClub = {
        ...CLUBS[idxHome],
        id: (CLUBS[idxHome].id || 'c') + '_away',
        name: CLUBS[idxHome].name + ' B',
        players: CLUBS[idxHome].players.map((p, pi) => ({
          ...p,
          id: (p.id || ('p' + pi)) + '_away',
          stats: { ...p.stats }
        }))
      };`;
  if (engineScript.includes(oldClubBlock)) {
    engineScript = engineScript.replace(oldClubBlock, newClubBlock);
  }

  const oldTacticBlock = `if (userTactics.width !== undefined)     dst.width     = clamp(Math.round(Number(userTactics.width)), 0, 2);
      }`;
  const newTacticBlock = `if (userTactics.width !== undefined)     dst.width     = clamp(Math.round(Number(userTactics.width)), 0, 2);
      }
      if (opts && opts.awayTactics && typeof opts.awayTactics === 'object') {
        const at = opts.awayTactics;
        const dstA = eng.teams[1].tactics;
        if (at.mentality !== undefined) dstA.mentality = clamp(Math.round(Number(at.mentality)), -2, 2);
        if (at.pressing !== undefined)  dstA.pressing  = clamp(Math.round(Number(at.pressing)), 0, 3);
        if (at.defLine !== undefined)   dstA.defLine   = clamp(Math.round(Number(at.defLine)), 0, 2);
        if (at.passing !== undefined)   dstA.passing   = clamp(Math.round(Number(at.passing)), 0, 2);
        if (at.tempo !== undefined)     dstA.tempo     = clamp(Math.round(Number(at.tempo)), 0, 2);
        if (at.width !== undefined)     dstA.width     = clamp(Math.round(Number(at.width)), 0, 2);
      }`;
  if (engineScript.includes(oldTacticBlock)) {
    engineScript = engineScript.replace(oldTacticBlock, newTacticBlock);
  }
  return engineScript;
}

function createSandbox(engineScript) {
  function makeEl() {
    return {
      style: {}, classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      addEventListener() {}, removeEventListener() {}, appendChild() {}, removeChild() {},
      querySelector() { return makeEl(); }, querySelectorAll() { return []; },
      getBoundingClientRect() { return { width: 800, height: 500, left: 0, top: 0 }; },
      getContext() { return new Proxy({}, { get: () => () => {} }); },
      setAttribute() {}, getAttribute() { return null; }, innerHTML: '', textContent: '', value: '', checked: false, dataset: {}, children: [],
    };
  }
  const sandbox = {
    console: { log() {}, warn() {}, error: console.error.bind(console), info() {}, debug() {} },
    Math, Date, JSON, Array, Object, Number, String, Boolean, RegExp, Error, Map, Set,
    Float32Array, Int32Array, Uint8Array, Uint32Array, ArrayBuffer, DataView,
    Promise, Symbol, Proxy, Reflect, isNaN, isFinite, parseInt, parseFloat, btoa, atob,
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    performance: { now: () => Number(process.hrtime.bigint()) / 1e6 },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {}, clear() {} },
    navigator: { userAgent: 'node-meta-tournament' },
    location: { href: 'http://localhost/', search: '', hash: '' },
    document: {
      getElementById: () => makeEl(), querySelector: () => makeEl(), querySelectorAll: () => [],
      createElement: () => makeEl(), addEventListener: () => {}, body: makeEl(), documentElement: makeEl(),
    },
    Blob: class {}, URL: { createObjectURL: () => '', revokeObjectURL: () => {} },
    AudioContext: class { createGain() { return { connect() {}, gain: { value: 0 } }; } },
    CustomEvent: class {},
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  sandbox.addEventListener = () => {}; sandbox.removeEventListener = () => {}; sandbox.dispatchEvent = () => {};
  const ctx = vm.createContext(sandbox);
  vm.runInContext(engineScript, ctx);
  // Saf taktik testi: AI otomatik müdahalesi kapalı
  if (sandbox.TaktikBeyinAI) sandbox.TaktikBeyinAI.enabled = false;
  return sandbox;
}

if (!isMainThread) {
  const sandbox = createSandbox(workerData.engineScript);
  parentPort.on('message', (msg) => {
    const { id, aIdx, bIdx, matchesPerPair, baseSeed } = msg;
    const archA = ARCHETYPES[aIdx];
    const archB = ARCHETYPES[bIdx];
    let aW = 0, dr = 0, bW = 0, aG = 0, bG = 0, aXg = 0, bXg = 0;

    // Adil çift yönlü (ev + deplasman değiştirerek) maçlar
    for (let k = 0; k < matchesPerPair; k++) {
      const seed = ((baseSeed + k * 7919) >>> 0);
      const swap = k % 2 === 1;
      const homeT = swap ? archB.tactics : archA.tactics;
      const awayT = swap ? archA.tactics : archB.tactics;
      const res = sandbox._runHeadless11v11Match(homeT, seed, { awayTactics: awayT });
      const gA = swap ? res.aiScore : res.userScore;
      const gB = swap ? res.userScore : res.aiScore;
      const xgA = swap ? res.aiXg : res.userXg;
      const xgB = swap ? res.userXg : res.aiXg;
      if (gA > gB) aW++;
      else if (gA === gB) dr++;
      else bW++;
      aG += gA; bG += gB; aXg += xgA; bXg += xgB;
    }
    parentPort.postMessage({ id, aIdx, bIdx, aW, dr, bW, aG, bG, aXg: r2(aXg), bXg: r2(bXg), matches: matchesPerPair });
  });
  return;
}

function parseArgs(argv) {
  const args = { htmlPath: null, matches: 6, workers: Math.max(1, Math.min(os.cpus().length, 8)), outDir: 'ai_outputs' };
  for (const a of argv) {
    if (!a.startsWith('--') && !args.htmlPath) args.htmlPath = a;
    else if (a.startsWith('--matches=')) args.matches = Math.max(2, Number(a.slice('--matches='.length)) || 6);
    else if (a.startsWith('--workers=')) args.workers = Math.max(1, Number(a.slice('--workers='.length)) || 4);
    else if (a.startsWith('--out-dir=')) args.outDir = a.slice('--out-dir='.length);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.htmlPath || !fs.existsSync(args.htmlPath)) {
    console.error('Kullanım: node taktikpro_meta_tournament.js <index.html> [--matches=6] [--workers=4] [--out-dir=ai_outputs]');
    process.exit(1);
  }

  fs.mkdirSync(args.outDir, { recursive: true });
  const engineScript = extractEngine(args.htmlPath);
  const startMs = Date.now();

  const pairs = [];
  for (let i = 0; i < ARCHETYPES.length; i++) {
    for (let j = i + 1; j < ARCHETYPES.length; j++) {
      pairs.push({ id: pairs.length, aIdx: i, bIdx: j, matchesPerPair: args.matches, baseSeed: (Date.now() ^ (i * 10007 + j * 3571)) >>> 0 });
    }
  }

  console.log(`\n=== TaktikPro 2D Otomatik Meta Turnuvası ===`);
  console.log(`Arketip: ${ARCHETYPES.length} | Eşleşme: ${pairs.length} | Eşleşme Başı Maç: ${args.matches} (Toplam ${pairs.length * args.matches} eşit OVR maç) | Çekirdek: ${args.workers}`);

  const workers = Array.from({ length: Math.min(args.workers, pairs.length) }, () => new Worker(__filename, { workerData: { engineScript } }));
  const results = new Array(pairs.length);
  let nextIdx = 0, done = 0;

  await new Promise((resolve, reject) => {
    const assign = (w) => {
      if (nextIdx >= pairs.length) return;
      w.postMessage(pairs[nextIdx++]);
    };
    for (const w of workers) {
      w.on('message', (res) => {
        results[res.id] = res;
        done++;
        console.log(`  [${done}/${pairs.length}] ${ARCHETYPES[res.aIdx].id} vs ${ARCHETYPES[res.bIdx].id}: ${res.aW}G-${res.dr}B-${res.bW}M (Gol ${res.aG}-${res.bG})`);
        if (done === pairs.length) resolve();
        else assign(w);
      });
      w.once('error', reject);
      assign(w);
    }
  });
  await Promise.all(workers.map((w) => w.terminate()));

  // Puan tablosu & karşı-taktik matrisi hesapla
  const table = ARCHETYPES.map((a) => ({
    id: a.id, name: a.name, played: 0, wins: 0, draws: 0, losses: 0,
    gf: 0, ga: 0, gd: 0, xgFor: 0, xgAgainst: 0, points: 0, winRatePct: 0,
    bestCounterTo: [], beatenBy: []
  }));
  const h2h = {};

  for (const r of results) {
    const A = table[r.aIdx], B = table[r.bIdx];
    A.played += r.matches; B.played += r.matches;
    A.wins += r.aW; A.draws += r.dr; A.losses += r.bW;
    B.wins += r.bW; B.draws += r.dr; B.losses += r.aW;
    A.gf += r.aG; A.ga += r.bG; B.gf += r.bG; B.ga += r.aG;
    A.xgFor = r2(A.xgFor + r.aXg); A.xgAgainst = r2(A.xgAgainst + r.bXg);
    B.xgFor = r2(B.xgFor + r.bXg); B.xgAgainst = r2(B.xgAgainst + r.aXg);
    A.points += r.aW * 3 + r.dr;
    B.points += r.bW * 3 + r.dr;
    h2h[`${A.id}_vs_${B.id}`] = { a: A.id, b: B.id, aWins: r.aW, draws: r.dr, bWins: r.bW, aGoals: r.aG, bGoals: r.bG };
    if (r.aW > r.bW) { A.bestCounterTo.push(B.name); B.beatenBy.push(A.name); }
    else if (r.bW > r.aW) { B.bestCounterTo.push(A.name); A.beatenBy.push(B.name); }
  }

  table.forEach((t) => {
    t.gd = t.gf - t.ga;
    t.winRatePct = r2(((t.wins + t.draws * 0.5) / Math.max(1, t.played)) * 100);
  });
  table.sort((a, b) => (b.points - a.points) || (b.gd - a.gd) || (b.xgFor - b.xgAgainst) - (a.xgFor - a.xgAgainst));

  const report = {
    schema: 'taktikpro_meta_report_v1',
    generatedAt: new Date().toISOString(),
    totalMatches: pairs.length * args.matches,
    elapsedSec: r2((Date.now() - startMs) / 1000),
    standings: table,
    headToHead: h2h,
  };

  const jsonPath = path.join(args.outDir, 'meta-report.json');
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');

  const mdLines = [
    `# TaktikPro 2D — Otomatik Meta Turnuva Raporu`,
    `Güncelleme: ${report.generatedAt} | Toplam Maç: **${report.totalMatches}** (Eşit OVR Ayna Kulüp) | Süre: ${report.elapsedSec}s`,
    ``,
    `| # | Taktik Arketipi | O | G | B | M | Gol | Av | xG Farkı | Puan | Skor % |`,
    `|---|---|---:|---:|---:|---:|---|---:|---:|---:|---:|`,
    ...table.map((t, idx) =>
      `| ${idx + 1} | **${t.name}** | ${t.played} | ${t.wins} | ${t.draws} | ${t.losses} | ${t.gf}-${t.ga} | ${t.gd >= 0 ? '+' + t.gd : t.gd} | ${r2(t.xgFor - t.xgAgainst)} | **${t.points}** | %${t.winRatePct} |`
    ),
    ``,
    `## Karşı-Taktik Özeti`,
    ...table.map((t) => `- **${t.name}**: Üstünlük kurdukları -> ${t.bestCounterTo.length ? t.bestCounterTo.join(', ') : 'Yok'} | Zorlandıkları -> ${t.beatenBy.length ? t.beatenBy.join(', ') : 'Yok'}`)
  ];
  const mdPath = path.join(args.outDir, 'meta-report.md');
  fs.writeFileSync(mdPath, mdLines.join('\n') + '\n', 'utf8');

  console.log(`\n[Tamamlandı] ${report.totalMatches} maç (${report.elapsedSec}s) -> ${jsonPath} ve ${mdPath} oluşturuldu.`);
  console.log(`Şampiyon Taktik: #1 ${table[0].name} (${table[0].points} puan, %${table[0].winRatePct})`);
}

main().catch((err) => { console.error(err); process.exit(1); });