#!/usr/bin/env node
/**
 * TaktikPro 2D — Otomatik Çok Çekirdekli Eğitim & Koç Yaması Evrim Scripti (v2.0)
 * Sıfır dış bağımlılık (sadece Node.js 18+ standart modülleri).
 * Termux, PC ve GitHub Actions üzerinde doğrudan çalışır.
 *
 * v2.0 İyileştirmeleri:
 *   - Eşit OVR Ayna Kulüp Modu (unique ID'li): Kadro gücü gürültüsünü %0'a indirir, saf taktik öğretir.
 *   - Sıfır Kayıplı Eğitim: Her maç sonrası _flushDeferredTrain(true) + 4x PER mini-batch güncellemesi.
 *   - Önceki Beyin & Yama Devam Ettirme: ai_outputs/ içindeki kayıtlı beyin/yamadan kaldığı yerden devam eder.
 *   - Son 50 Maç Kayan Pencere (Rolling Win Rate) + En İyi Beyin Checkpoint koruması.
 *   - Çaprazlama (Crossover) + 12 Eşit Maçlı Çok Çekirdekli Evrim.
 *
 * Kullanım:
 *   node taktikpro_auto_trainer.js index.html --mode=hybrid --minutes=15 --out-dir=ai_outputs
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;

// Çeşitli rakip taktik havuzu (overfit'i önler, yüksek pres 4-2-3-1 2x ağırlıklı)
const OPPONENT_PROFILES = [
  { name: 'Kullanici_4231_YuksekPres', mentality: 2,  pressing: 3, defLine: 2, passing: 1, tempo: 2, width: 2 },
  { name: 'Kullanici_4231_Varyant',    mentality: 1,  pressing: 3, defLine: 2, passing: 1, tempo: 2, width: 2 },
  { name: 'TikiTaka_KisaPas',          mentality: 1,  pressing: 2, defLine: 2, passing: 0, tempo: 1, width: 1 },
  { name: 'Derin_Kontra_Otobus',       mentality: -2, pressing: 0, defLine: 0, passing: 2, tempo: 2, width: 1 },
  { name: 'Kanat_Yukleme_Orta',        mentality: 1,  pressing: 1, defLine: 1, passing: 2, tempo: 1, width: 2 },
  { name: 'Dengeli_Standart',          mentality: 0,  pressing: 1, defLine: 1, passing: 1, tempo: 1, width: 1 },
];

function extractScripts(htmlPath) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1])
    .filter((s) => s.trim().length > 0);
  let engineScript = scripts.find((s) => s.includes('_runHeadless11v11Match') && s.includes('class MatchEngine'));
  let brainScript = scripts.find((s) => s.includes('exportBrainJSON') && !s.includes('class MatchEngine'));
  if (!engineScript || !brainScript) {
    throw new Error('HTML içinde MatchEngine veya TaktikBeyinAI script blokları bulunamadı.');
  }

  // v2.0 Bellek İçi Eğitim İyileştirmesi 1: Eşit OVR Ayna Kulüp (çakışmasız unique player ID ile!)
  const oldClubBlock = `const homeClub = cloneClub(CLUBS[idxHome]);
      const awayClub = cloneClub(CLUBS[idxAway]);`;
  const newClubBlock = `const homeClub = cloneClub(CLUBS[idxHome]);
      const awayClub = (opts && opts.mirrorClubs)
        ? {
            ...CLUBS[idxHome],
            id: (CLUBS[idxHome].id || 'c') + '_ai',
            name: CLUBS[idxHome].name + ' (AI)',
            players: CLUBS[idxHome].players.map((p, pi) => ({
              ...p,
              id: (p.id || ('p' + pi)) + '_ai',
              stats: { ...p.stats }
            }))
          }
        : cloneClub(CLUBS[idxAway]);`;
  if (engineScript.includes(oldClubBlock)) {
    engineScript = engineScript.replace(oldClubBlock, newClubBlock);
  }

  // v2.0 Bellek İçi Eğitim İyileştirmesi 2: Sinir ağı otorite tavanını 0.45 -> 0.80'e yükselt (öğrendiğini uygulasın)
  const oldAlpha = `let alpha = 0.15 + 0.30 * (1 - Math.exp(-(this.state.trainSteps || 0) / 220));`;
  const newAlpha = `let alpha = 0.20 + 0.60 * (1 - Math.exp(-(this.state.trainSteps || 0) / 300));`;
  if (brainScript.includes(oldAlpha)) {
    brainScript = brainScript.replace(oldAlpha, newAlpha);
  }

  return { engineScript, brainScript };
}

function createHeadlessEnv(engineScript, brainScript) {
  function makeEl() {
    return {
      style: {},
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      addEventListener() {},
      removeEventListener() {},
      appendChild() {},
      removeChild() {},
      querySelector() { return makeEl(); },
      querySelectorAll() { return []; },
      getBoundingClientRect() { return { width: 800, height: 500, left: 0, top: 0 }; },
      getContext() { return new Proxy({}, { get: () => () => {} }); },
      setAttribute() {},
      getAttribute() { return null; },
      innerHTML: '',
      textContent: '',
      value: '',
      checked: false,
      dataset: {},
      children: [],
    };
  }
  const storage = new Map();
  const sandbox = {
    console: { log() {}, warn() {}, error: console.error.bind(console), info() {}, debug() {} },
    Math, Date, JSON, Array, Object, Number, String, Boolean, RegExp, Error, Map, Set,
    Float32Array, Int32Array, Uint8Array, Uint32Array, ArrayBuffer, DataView,
    Promise, Symbol, Proxy, Reflect, isNaN, isFinite, parseInt, parseFloat, btoa, atob,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    performance: { now: () => Number(process.hrtime.bigint()) / 1e6 },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
      clear: () => storage.clear(),
    },
    navigator: { userAgent: 'node-taktikpro-trainer-v2' },
    location: { href: 'http://localhost/', search: '', hash: '' },
    document: {
      getElementById: () => makeEl(),
      querySelector: () => makeEl(),
      querySelectorAll: () => [],
      createElement: () => makeEl(),
      addEventListener: () => {},
      body: makeEl(),
      documentElement: makeEl(),
    },
    Blob: class {},
    URL: { createObjectURL: () => '', revokeObjectURL: () => {} },
    AudioContext: class { createGain() { return { connect() {}, gain: { value: 0 } }; } },
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o && o.detail; } },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.addEventListener = () => {};
  sandbox.removeEventListener = () => {};
  sandbox.dispatchEvent = () => {};

  const ctx = vm.createContext(sandbox);
  vm.runInContext(engineScript, ctx);
  vm.runInContext(brainScript, ctx);
  if (sandbox.TaktikBeyinAI) sandbox.TaktikBeyinAI.enabled = true;
  return sandbox;
}

function createSeedPatch() {
  return {
    schema: 'taktikpro_coach_patch_v1',
    version: 'evo-v2-seed',
    createdAt: new Date().toISOString(),
    coachNotes: 'v2.0 Eşit OVR dengeli savunma + geçiş başlangıç yaması.',
    macroBias: [0.30, -0.15, 0.25, 0.10, 0.35, 0.45, -0.10, 0.40],
    microBias: [0.25, 0.35, -0.10, 0.45, 0.40, 0.15],
    situationalRules: [
      { ifMode: '11v11', ifUserPressGte: 3, ifUserDefLineGte: 2, boostMacro: 0, boostMicro: 3, bonus: 1.05, reason: 'Önde basan rakibe karşı kompakt kontra + arkaya koşu' },
      { ifMode: '11v11', ifUserPressGte: 2, boostMacro: 2, boostMicro: 4, bonus: 0.75, reason: 'Presi Sahte 9 üçgenleriyle kır' },
      { ifMode: '11v11', ifUserMentalityGte: 2, ifUserDefLineGte: 2, boostMacro: 4, bonus: 0.80, reason: 'Hücumcu rakibin boş bıraktığı merkezden del' },
      { ifMode: '11v11', ifScoreDiffLte: -1, ifMinuteGte: 55, boostMacro: 6, boostMicro: 3, bonus: 1.15, reason: 'Son bölümde gerideyken baskıyı artır' },
      { ifMode: '11v11', ifScoreDiffGte: 1, ifMinuteGte: 65, boostMacro: 5, boostMicro: 1, bonus: 1.25, reason: 'Öndeyken kompakt savunma kilidi' },
    ],
    engineTuning: {
      pressIntensity: 1.06,
      passRisk: 0.86,
      shotRange: 1.08,
      defCompactness: 1.20,
    },
  };
}

function randNorm() {
  let u = 0, v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

function crossoverPatch(p1, p2) {
  const child = JSON.parse(JSON.stringify(p1));
  child.macroBias = child.macroBias.map((v, i) => (Math.random() < 0.5 ? v : (p2.macroBias[i] ?? v)));
  child.microBias = child.microBias.map((v, i) => (Math.random() < 0.5 ? v : (p2.microBias[i] ?? v)));
  for (const key of ['pressIntensity', 'passRisk', 'shotRange', 'defCompactness']) {
    if (Math.random() < 0.5 && p2.engineTuning && p2.engineTuning[key] !== undefined) {
      child.engineTuning[key] = p2.engineTuning[key];
    }
  }
  return child;
}

function mutatePatch(parent, sigma = 0.22) {
  const child = JSON.parse(JSON.stringify(parent));
  child.macroBias = child.macroBias.map((x) =>
    Math.random() < 0.55 ? r2(clamp(x + randNorm() * sigma, -1.5, 1.5)) : x
  );
  child.microBias = child.microBias.map((x) =>
    Math.random() < 0.55 ? r2(clamp(x + randNorm() * sigma, -1.5, 1.5)) : x
  );
  child.situationalRules = (child.situationalRules || []).map((rule) => {
    const next = { ...rule };
    if (Math.random() < 0.5) {
      next.bonus = r2(clamp((next.bonus || 0) + randNorm() * sigma, -1.5, 1.5));
    }
    return next;
  });
  for (const key of ['pressIntensity', 'passRisk', 'shotRange', 'defCompactness']) {
    if (Math.random() < 0.55) {
      child.engineTuning[key] = r2(clamp(child.engineTuning[key] + randNorm() * (sigma * 0.28), 0.72, 1.32));
    }
  }
  return child;
}

function evaluateCandidateInSandbox(sandbox, patch, seeds, brainJson, mirrorClubs) {
  const ai = sandbox.TaktikBeyinAI;
  if (brainJson && ai && typeof ai.importBrainJSON === 'function') {
    ai.importBrainJSON(brainJson);
  }
  ai._selfPlayMode = false;
  sandbox.CoachPatch.importPatch(patch);

  let wins = 0, draws = 0, losses = 0;
  let aiGoals = 0, userGoals = 0, aiXg = 0, userXg = 0, aiXt = 0, userXt = 0;

  for (let i = 0; i < seeds.length; i++) {
    const prof = OPPONENT_PROFILES[i % OPPONENT_PROFILES.length];
    const res = sandbox._runHeadless11v11Match(prof, seeds[i], { mirrorClubs });
    if (res.aiScore > res.userScore) wins++;
    else if (res.aiScore === res.userScore) draws++;
    else losses++;
    aiGoals += res.aiScore;
    userGoals += res.userScore;
    aiXg += res.aiXg;
    userXg += res.userXg;
    aiXt += res.aiXt;
    userXt += res.userXt;
  }

  const n = seeds.length || 1;
  const winRate = (wins + draws * 0.5) / n;
  const gdAvg = (aiGoals - userGoals) / n;
  const xgdAvg = (aiXg - userXg) / n;
  const xtdAvg = (aiXt - userXt) / n;
  // Savunma disiplinini ve xG üstünlüğünü ödüllendiren dengeli fitness
  const fitness = r3(winRate * 3.5 + gdAvg * 1.4 + xgdAvg * 2.0 + xtdAvg * 3.5);

  return {
    fitness,
    wins,
    draws,
    losses,
    gdAvg: r2(gdAvg),
    xgdAvg: r2(xgdAvg),
    matches: n,
  };
}

// --- WORKER THREAD ---
if (!isMainThread) {
  const { engineScript, brainScript } = workerData;
  const sandbox = createHeadlessEnv(engineScript, brainScript);

  parentPort.on('message', (msg) => {
    if (msg.type === 'eval') {
      const stats = evaluateCandidateInSandbox(sandbox, msg.patch, msg.seeds, msg.brainJson || null, msg.mirrorClubs !== false);
      parentPort.postMessage({ type: 'result', id: msg.id, stats });
    }
  });
  return;
}

// --- MAIN THREAD ---
function parseArgs(argv) {
  const args = {
    htmlPath: null,
    mode: 'hybrid',
    minutes: 10,
    workers: Math.max(1, Math.min(os.cpus().length, 8)),
    pop: 8,
    matches: 12,
    generations: Infinity,
    outDir: process.cwd(),
    mirrorClubs: true,
  };
  for (const a of argv) {
    if (!a.startsWith('--') && !args.htmlPath) {
      args.htmlPath = a;
    } else if (a.startsWith('--mode=')) {
      args.mode = a.split('=')[1];
    } else if (a.startsWith('--minutes=')) {
      args.minutes = Math.max(0.15, Number(a.split('=')[1]) || 10);
    } else if (a.startsWith('--workers=')) {
      args.workers = Math.max(1, Number(a.split('=')[1]) || 1);
    } else if (a.startsWith('--pop=')) {
      args.pop = Math.max(2, Number(a.split('=')[1]) || 8);
    } else if (a.startsWith('--matches=')) {
      args.matches = Math.max(2, Number(a.split('=')[1]) || 12);
    } else if (a.startsWith('--generations=')) {
      args.generations = Math.max(1, Number(a.split('=')[1]) || 1);
    } else if (a.startsWith('--out-dir=')) {
      args.outDir = a.slice('--out-dir='.length);
    } else if (a === '--no-mirror') {
      args.mirrorClubs = false;
    }
  }
  return args;
}

function runWorkerPool(workers, tasks) {
  return new Promise((resolve, reject) => {
    const results = new Array(tasks.length);
    let nextIdx = 0;
    let doneCount = 0;

    function assign(w) {
      if (nextIdx >= tasks.length) return;
      const idx = nextIdx++;
      const t = tasks[idx];
      w.postMessage({ type: 'eval', id: idx, patch: t.patch, seeds: t.seeds, brainJson: t.brainJson, mirrorClubs: t.mirrorClubs });
    }

    const onMsgHandlers = new Map();
    for (const w of workers) {
      const handler = (msg) => {
        if (msg.type === 'result') {
          results[msg.id] = msg.stats;
          doneCount++;
          if (doneCount === tasks.length) {
            for (const [wk, fn] of onMsgHandlers) wk.off('message', fn);
            resolve(results);
          } else {
            assign(w);
          }
        }
      };
      onMsgHandlers.set(w, handler);
      w.on('message', handler);
      w.once('error', reject);
      assign(w);
    }
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.htmlPath || !fs.existsSync(args.htmlPath)) {
    console.error('Kullanım: node taktikpro_auto_trainer.js <index.html> [--mode=hybrid|evolve|brain] [--minutes=10]');
    process.exit(1);
  }

  fs.mkdirSync(args.outDir, { recursive: true });
  const brainOut = path.join(args.outDir, 'taktikpro-trained-brain.json');
  const patchOut = path.join(args.outDir, 'taktikpro-evolved-patch.json');

  const { engineScript, brainScript } = extractScripts(args.htmlPath);

  const startMs = Date.now();
  const totalBudgetMs = args.minutes * 60 * 1000;

  // Önceki eğitimden devam et (varsa)
  let trainedBrainJson = null;
  if (fs.existsSync(brainOut)) {
    try {
      trainedBrainJson = fs.readFileSync(brainOut, 'utf8');
      console.log(`♻️ Mevcut beyin yüklendi (kaldığı yerden devam): ${brainOut}`);
    } catch (_) { trainedBrainJson = null; }
  }
  let initialPatch = createSeedPatch();
  if (fs.existsSync(patchOut)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(patchOut, 'utf8'));
      if (parsed && Array.isArray(parsed.macroBias) && parsed.engineTuning) {
        initialPatch = parsed;
        console.log(`♻️ Mevcut Koç Yaması yüklendi (kaldığı yerden devam): ${patchOut}`);
      }
    } catch (_) {}
  }

  console.log(`\n=== TaktikPro 2D Oto-Eğitim v2.0 Başladı ===`);
  console.log(`Mod: ${args.mode} | Süre: ${args.minutes} dk | Çekirdek: ${args.workers} | Eşit OVR Ayna: ${args.mirrorClubs ? 'AÇIK' : 'KAPALI'} | Aday Başı Maç: ${args.matches}`);

  // 1) BRAIN SELF-PLAY AŞAMASI (Sıfır Kayıplı 4x PER + Rolling Pencere + En İyi Checkpoint)
  if (args.mode === 'brain' || args.mode === 'hybrid') {
    const brainBudgetMs = args.mode === 'hybrid' ? totalBudgetMs * 0.40 : totalBudgetMs;
    const brainEndMs = Date.now() + brainBudgetMs;
    const sandbox = createHeadlessEnv(engineScript, brainScript);
    const ai = sandbox.TaktikBeyinAI;
    if (trainedBrainJson && typeof ai.importBrainJSON === 'function') {
      try { ai.importBrainJSON(trainedBrainJson); } catch (_) {}
    }
    ai._selfPlayMode = true;
    sandbox.CoachPatch.importPatch(initialPatch);

    let played = 0, wCount = 0, dCount = 0, lCount = 0;
    const rolling = []; // Son 50 maç penceresi: { pts, gd, xgd }
    let bestRollingScore = -Infinity;
    let bestBrainJson = null;

    console.log(`\n[Faz 1] Sinir Ağı Self-Play başlıyor (${r2(brainBudgetMs / 60000)} dk)...`);
    while (Date.now() < brainEndMs) {
      const prof = OPPONENT_PROFILES[played % OPPONENT_PROFILES.length];
      const seed = (Date.now() ^ (played * 2654435761)) >>> 0;
      const res = sandbox._runHeadless11v11Match(prof, seed, { mirrorClubs: args.mirrorClubs });
      played++;
      const pts = res.aiScore > res.userScore ? 1 : (res.aiScore === res.userScore ? 0.5 : 0);
      if (pts === 1) wCount++;
      else if (pts === 0.5) dCount++;
      else lCount++;

      rolling.push({ pts, gd: res.aiScore - res.userScore, xgd: res.aiXg - res.userXg });
      if (rolling.length > 50) rolling.shift();

      // Her maç sonunda TÜM bekleyen slotları boşalt + 4 ek PER mini-batch eğit (sıfır kayıp!)
      if (typeof ai._flushDeferredTrain === 'function') ai._flushDeferredTrain(true);
      if (typeof ai.trainMiniBatch === 'function') {
        for (let k = 0; k < 4; k++) ai.trainMiniBatch(-1);
      }

      if (played % 10 === 0) {
        const rollWr = r2((rolling.reduce((s, x) => s + x.pts, 0) / rolling.length) * 100);
        const rollGd = r2(rolling.reduce((s, x) => s + x.gd, 0) / rolling.length);
        const rollXgd = r2(rolling.reduce((s, x) => s + x.xgd, 0) / rolling.length);
        const rollScore = rollWr * 0.05 + rollGd * 1.2 + rollXgd * 1.5;
        let mark = '';
        if (rolling.length >= 20 && rollScore > bestRollingScore) {
          bestRollingScore = rollScore;
          bestBrainJson = ai.exportBrainJSON();
          fs.writeFileSync(brainOut, bestBrainJson, 'utf8');
          mark = ' ★ EN İYİ CHECKPOINT';
        }
        const elapsedSec = r2((Date.now() - startMs) / 1000);
        console.log(
          `  [Self-Play] ${played} maç (${elapsedSec}s) | Toplam: ${wCount}G-${dCount}B-${lCount}M | ` +
          `Son ${rolling.length}: %${rollWr} (GD:${rollGd}, xGD:${rollXgd}) | steps=${ai.state?.trainSteps || 0} | alpha=${ai.getHybridAlpha()}${mark}`
        );
      }
    }
    if (typeof ai._flushDeferredTrain === 'function') ai._flushDeferredTrain(true);
    ai._selfPlayMode = false;
    trainedBrainJson = bestBrainJson || ai.exportBrainJSON();
    fs.writeFileSync(brainOut, trainedBrainJson, 'utf8');
    console.log(`[Faz 1 Bitti] ${played} maç oynandı -> En iyi beyin kaydedildi: ${brainOut}`);
  }

  // 2) KOÇ YAMASI EVRİM AŞAMASI (ÇOK ÇEKİRDEKLİ + EŞİT OVR + ÇAPRAZLAMA)
  if (args.mode === 'evolve' || args.mode === 'hybrid') {
    const evoEndMs = startMs + totalBudgetMs;
    const workers = [];
    for (let i = 0; i < args.workers; i++) {
      workers.push(new Worker(__filename, { workerData: { engineScript, brainScript } }));
    }

    let champion = initialPatch;
    let runnerUp = initialPatch;
    let bestOverallFitness = -Infinity;
    let totalMatches = 0;
    let gen = 0;

    console.log(`\n[Faz 2] Çok Çekirdekli Koç Yaması Evrimi başlıyor (Eşit OVR, ${args.matches} maç/aday)...`);
    try {
      while (Date.now() < evoEndMs && gen < args.generations) {
        gen++;
        const sigma = Math.max(0.08, 0.28 * Math.pow(0.92, gen - 1));
        const genSeeds = Array.from({ length: args.matches }, (_, k) => ((gen * 10007 + k * 7919 + 424242) >>> 0));

        const candidates = [champion];
        if (args.pop >= 3) {
          candidates.push(mutatePatch(crossoverPatch(champion, runnerUp), sigma * 0.75));
        }
        while (candidates.length < args.pop) {
          candidates.push(mutatePatch(champion, sigma));
        }

        const tasks = candidates.map((patch) => ({
          patch,
          seeds: genSeeds,
          brainJson: trainedBrainJson,
          mirrorClubs: args.mirrorClubs,
        }));
        const results = await runWorkerPool(workers, tasks);
        totalMatches += candidates.length * args.matches;

        const ranked = results.map((r, i) => ({ i, r })).sort((a, b) => b.r.fitness - a.r.fitness);
        const bestIdx = ranked[0].i;
        const secondIdx = ranked[1] ? ranked[1].i : bestIdx;
        const bestRes = results[bestIdx];
        const champRes = results[0];

        const improved = bestIdx !== 0 && bestRes.fitness > champRes.fitness + 0.08;
        if (improved) {
          runnerUp = champion;
          champion = candidates[bestIdx];
          bestOverallFitness = bestRes.fitness;
        } else {
          if (secondIdx !== 0) runnerUp = candidates[secondIdx];
          if (bestOverallFitness === -Infinity) bestOverallFitness = champRes.fitness;
        }

        const elapsedSec = r2((Date.now() - startMs) / 1000);
        const wrPct = r2(((bestRes.wins + bestRes.draws * 0.5) / bestRes.matches) * 100);
        console.log(
          `  [Nesil ${gen}] (${elapsedSec}s | ${totalMatches} maç) | En İyi: %${wrPct} ` +
          `(${bestRes.wins}G-${bestRes.draws}B-${bestRes.losses}M, GD:${bestRes.gdAvg}, xGD:${bestRes.xgdAvg}, Fit:${bestRes.fitness}) ` +
          `${improved ? '★ YENİ ŞAMPİYON' : '(şampiyon korundu)'}`
        );

        champion.version = `evo-v2-g${gen}`;
        champion.createdAt = new Date().toISOString();
        champion.coachNotes = `v2.0 Eşit OVR Evrim (${gen} nesil, ${totalMatches} maç). Son nesil: ${bestRes.wins}G-${bestRes.draws}B-${bestRes.losses}M (%${wrPct}), GD:${bestRes.gdAvg}, xGD:${bestRes.xgdAvg}.`;
        fs.writeFileSync(patchOut, JSON.stringify(champion, null, 2), 'utf8');
      }
    } finally {
      await Promise.all(workers.map((w) => w.terminate()));
    }
    console.log(`\n[Tamamlandı] Toplam ${gen} nesil, ${totalMatches} maç -> taktikpro-evolved-patch.json hazır!`);
  }
}

main().catch((err) => {
  console.error('Hata:', err);
  process.exit(1);
});