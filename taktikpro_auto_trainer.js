#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;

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
  const engineScript = scripts.find((s) => s.includes('_runHeadless11v11Match') && s.includes('class MatchEngine'));
  const brainScript = scripts.find((s) => s.includes('exportBrainJSON') && !s.includes('class MatchEngine'));
  if (!engineScript || !brainScript) {
    throw new Error('HTML icinde MatchEngine veya TaktikBeyinAI script bloklari bulunamadi.');
  }
  return { engineScript, brainScript };
}

function createHeadlessEnv(engineScript, brainScript) {
  function makeEl() {
    return {
      style: {},
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      addEventListener() {}, removeEventListener() {}, appendChild() {}, removeChild() {},
      querySelector() { return makeEl(); }, querySelectorAll() { return []; },
      getBoundingClientRect() { return { width: 800, height: 500, left: 0, top: 0 }; },
      getContext() { return new Proxy({}, { get: () => () => {} }); },
      setAttribute() {}, getAttribute() { return null; },
      innerHTML: '', textContent: '', value: '', checked: false, dataset: {}, children: [],
    };
  }
  const storage = new Map();
  const sandbox = {
    console: { log() {}, warn() {}, error: console.error.bind(console), info() {}, debug() {} },
    Math, Date, JSON, Array, Object, Number, String, Boolean, RegExp, Error, Map, Set,
    Float32Array, Int32Array, Uint8Array, Uint32Array, ArrayBuffer, DataView,
    Promise, Symbol, Proxy, Reflect, isNaN, isFinite, parseInt, parseFloat,
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    performance: { now: () => Number(process.hrtime.bigint()) / 1e6 },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
      clear: () => storage.clear(),
    },
    navigator: { userAgent: 'node-taktikpro-trainer' },
    location: { href: 'http://localhost/', search: '', hash: '' },
    document: {
      getElementById: () => makeEl(), querySelector: () => makeEl(), querySelectorAll: () => [],
      createElement: () => makeEl(), addEventListener: () => {}, body: makeEl(), documentElement: makeEl(),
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
    version: 'evo-v1',
    createdAt: new Date().toISOString(),
    coachNotes: 'Otomatik headless evrim dongusu ile uretildi.',
    macroBias: [-0.55, 0.45, 0.20, -0.15, 0.85, 0.05, 0.35, 0.10],
    microBias: [0.35, 0.10, -0.25, 0.75, 0.65, 0.05],
    situationalRules: [
      { ifMode: '11v11', ifUserPressGte: 3, ifUserDefLineGte: 2, boostMacro: 4, boostMicro: 3, bonus: 1.15, reason: 'Yuksek pres/hatta karsi merkezden del + kosu oku' },
      { ifMode: '11v11', ifUserPressGte: 3, boostMacro: 2, boostMicro: 4, bonus: 0.90, reason: 'Presi Sahte 9 ucgenleriyle kir' },
      { ifMode: '11v11', ifUserMentalityGte: 2, ifUserDefLineGte: 2, boostMacro: 0, bonus: -0.85, reason: 'Hucumcu rakibe karsi Plan 0 kilidini kir' },
      { ifMode: '11v11', ifScoreDiffLte: -1, ifMinuteGte: 45, boostMacro: 6, boostMicro: 3, bonus: 1.30, reason: '2. yarida gerideyken Tam Saha Baski' },
      { ifMode: '11v11', ifScoreDiffLte: -2, ifMinuteGte: 25, boostMacro: 1, boostMicro: 0, bonus: 1.10, reason: 'Erken 2 farkta Gegenpress + yildiz markaji' },
      { ifMode: '11v11', ifScoreDiffGte: 1, ifMinuteGte: 70, boostMacro: 5, boostMicro: 1, bonus: 0.95, reason: '70+ ondeyken skoru kilitle' },
    ],
    engineTuning: { pressIntensity: 1.12, passRisk: 0.90, shotRange: 1.10, defCompactness: 1.18 },
  };
}

function randNorm() {
  let u = 0, v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

function mutatePatch(parent, sigma = 0.22) {
  const child = JSON.parse(JSON.stringify(parent));
  child.macroBias = child.macroBias.map((x) => Math.random() < 0.55 ? r2(clamp(x + randNorm() * sigma, -1.5, 1.5)) : x);
  child.microBias = child.microBias.map((x) => Math.random() < 0.55 ? r2(clamp(x + randNorm() * sigma, -1.5, 1.5)) : x);
  child.situationalRules = child.situationalRules.map((rule) => {
    const next = { ...rule };
    if (Math.random() < 0.5) next.bonus = r2(clamp((next.bonus || 0) + randNorm() * sigma, -1.5, 1.5));
    return next;
  });
  for (const key of ['pressIntensity', 'passRisk', 'shotRange', 'defCompactness']) {
    if (Math.random() < 0.5) child.engineTuning[key] = r2(clamp(child.engineTuning[key] + randNorm() * (sigma * 0.25), 0.75, 1.25));
  }
  return child;
}

function evaluateCandidateInSandbox(sandbox, patch, seeds, brainJson) {
  const ai = sandbox.TaktikBeyinAI;
  if (brainJson && ai && typeof ai.importBrainJSON === 'function') ai.importBrainJSON(brainJson);
  ai._selfPlayMode = false;
  sandbox.CoachPatch.importPatch(patch);

  let wins = 0, draws = 0, losses = 0, aiGoals = 0, userGoals = 0, aiXg = 0, userXg = 0, aiXt = 0, userXt = 0;
  for (let i = 0; i < seeds.length; i++) {
    const prof = OPPONENT_PROFILES[i % OPPONENT_PROFILES.length];
    const res = sandbox._runHeadless11v11Match(prof, seeds[i]);
    if (res.aiScore > res.userScore) wins++;
    else if (res.aiScore === res.userScore) draws++;
    else losses++;
    aiGoals += res.aiScore; userGoals += res.userScore;
    aiXg += res.aiXg; userXg += res.userXg;
    aiXt += res.aiXt; userXt += res.userXt;
  }
  const n = seeds.length || 1;
  const winRate = (wins + draws * 0.5) / n;
  const gdAvg = (aiGoals - userGoals) / n;
  const xgdAvg = (aiXg - userXg) / n;
  const xtdAvg = (aiXt - userXt) / n;
  return { fitness: r3(winRate * 3.0 + gdAvg * 1.2 + xgdAvg * 1.8 + xtdAvg * 4.0), wins, draws, losses, gdAvg: r2(gdAvg), xgdAvg: r2(xgdAvg), matches: n };
}

if (!isMainThread) {
  const { engineScript, brainScript } = workerData;
  const sandbox = createHeadlessEnv(engineScript, brainScript);
  parentPort.on('message', (msg) => {
    if (msg.type === 'eval') {
      const stats = evaluateCandidateInSandbox(sandbox, msg.patch, msg.seeds, msg.brainJson || null);
      parentPort.postMessage({ type: 'result', id: msg.id, stats });
    }
  });
  return;
}

function parseArgs(argv) {
  const args = { htmlPath: null, mode: 'hybrid', minutes: 10, workers: Math.max(1, Math.min(os.cpus().length, 8)), pop: 8, matches: 6, generations: Infinity, outDir: process.cwd() };
  for (const a of argv) {
    if (!a.startsWith('--') && !args.htmlPath) args.htmlPath = a;
    else if (a.startsWith('--mode=')) args.mode = a.split('=')[1];
    else if (a.startsWith('--minutes=')) args.minutes = Math.max(0.2, Number(a.split('=')[1]) || 10);
    else if (a.startsWith('--workers=')) args.workers = Math.max(1, Number(a.split('=')[1]) || 1);
    else if (a.startsWith('--pop=')) args.pop = Math.max(2, Number(a.split('=')[1]) || 8);
    else if (a.startsWith('--matches=')) args.matches = Math.max(2, Number(a.split('=')[1]) || 6);
    else if (a.startsWith('--generations=')) args.generations = Math.max(1, Number(a.split('=')[1]) || 1);
    else if (a.startsWith('--out-dir=')) args.outDir = a.split('=')[1];
  }
  return args;
}

function runWorkerPool(workers, tasks) {
  return new Promise((resolve, reject) => {
    const results = new Array(tasks.length);
    let nextIdx = 0, doneCount = 0;
    function assign(w) {
      if (nextIdx >= tasks.length) return;
      const idx = nextIdx++;
      const t = tasks[idx];
      w.postMessage({ type: 'eval', id: idx, patch: t.patch, seeds: t.seeds, brainJson: t.brainJson });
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
          } else assign(w);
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
    console.error('Kullanim: node taktikpro_auto_trainer.js <index.html> [--mode=hybrid|evolve|brain] [--minutes=10]');
    process.exit(1);
  }
  fs.mkdirSync(args.outDir, { recursive: true });
  const { engineScript, brainScript } = extractScripts(args.htmlPath);
  const startMs = Date.now();
  const totalBudgetMs = args.minutes * 60 * 1000;
  let trainedBrainJson = null;

  console.log(`\n=== TaktikPro 2D Oto-Egitim Basladi ===`);
  console.log(`Mod: ${args.mode} | Sure: ${args.minutes} dk | Cekirdek: ${args.workers} | Pop: ${args.pop} | Mac/Aday: ${args.matches}`);

  if (args.mode === 'brain' || args.mode === 'hybrid') {
    const brainBudgetMs = args.mode === 'hybrid' ? totalBudgetMs * 0.40 : totalBudgetMs;
    const brainEndMs = Date.now() + brainBudgetMs;
    const sandbox = createHeadlessEnv(engineScript, brainScript);
    const ai = sandbox.TaktikBeyinAI;
    ai._selfPlayMode = true;
    sandbox.CoachPatch.importPatch(createSeedPatch());

    let played = 0, wCount = 0, dCount = 0, lCount = 0;
    while (Date.now() < brainEndMs) {
      const prof = OPPONENT_PROFILES[played % OPPONENT_PROFILES.length];
      const seed = (Date.now() ^ (played * 2654435761)) >>> 0;
      const res = sandbox._runHeadless11v11Match(prof, seed);
      played++;
      if (res.aiScore > res.userScore) wCount++;
      else if (res.aiScore === res.userScore) dCount++;
      else lCount++;
      if (played % 5 === 0 && typeof ai._flushDeferredTrain === 'function') ai._flushDeferredTrain();
      if (played % 10 === 0) console.log(`  [Self-Play] ${played} mac | ${wCount}G-${dCount}B-${lCount}M | trainSteps=${ai.state?.trainSteps || 0}`);
    }
    if (typeof ai._flushDeferredTrain === 'function') ai._flushDeferredTrain();
    ai._selfPlayMode = false;
    trainedBrainJson = ai.exportBrainJSON();
    fs.writeFileSync(path.join(args.outDir, 'taktikpro-trained-brain.json'), trainedBrainJson, 'utf8');
    console.log(`[Faz 1 Bitti] ${played} mac -> taktikpro-trained-brain.json`);
  }

  if (args.mode === 'evolve' || args.mode === 'hybrid') {
    const evoEndMs = startMs + totalBudgetMs;
    const workers = Array.from({ length: args.workers }, () => new Worker(__filename, { workerData: { engineScript, brainScript } }));
    let champion = createSeedPatch();
    let totalMatches = 0, gen = 0;

    try {
      while (Date.now() < evoEndMs && gen < args.generations) {
        gen++;
        const sigma = Math.max(0.08, 0.28 * Math.pow(0.92, gen - 1));
        const genSeeds = Array.from({ length: args.matches }, (_, k) => ((gen * 10007 + k * 7919 + 424242) >>> 0));
        const candidates = [champion];
        while (candidates.length < args.pop) candidates.push(mutatePatch(champion, sigma));

        const results = await runWorkerPool(workers, candidates.map((patch) => ({ patch, seeds: genSeeds, brainJson: trainedBrainJson })));
        totalMatches += candidates.length * args.matches;

        let bestIdx = 0;
        for (let i = 1; i < results.length; i++) if (results[i].fitness > results[bestIdx].fitness) bestIdx = i;
        const bestRes = results[bestIdx];
        const improved = bestIdx !== 0 && bestRes.fitness > results[0].fitness + 0.05;
        if (improved) champion = candidates[bestIdx];

        console.log(`  [Nesil ${gen}] (${r2((Date.now() - startMs) / 1000)}s | ${totalMatches} mac) | Fitness: ${bestRes.fitness} (${bestRes.wins}G-${bestRes.draws}B-${bestRes.losses}M, xGD:${bestRes.xgdAvg}) ${improved ? '★ YENI SAMPIYON' : ''}`);
        champion.version = `evo-g${gen}`;
        champion.createdAt = new Date().toISOString();
        champion.coachNotes = `Otomatik evrim (${gen} nesil, ${totalMatches} mac). Son nesil: ${bestRes.wins}G-${bestRes.draws}B-${bestRes.losses}M, ort. GD ${bestRes.gdAvg}, xGD ${bestRes.xgdAvg}.`;
        fs.writeFileSync(path.join(args.outDir, 'taktikpro-evolved-patch.json'), JSON.stringify(champion, null, 2), 'utf8');
      }
    } finally {
      await Promise.all(workers.map((w) => w.terminate()));
    }
    console.log(`[Tamamlandi] ${gen} nesil, ${totalMatches} mac -> taktikpro-evolved-patch.json hazir!`);
  }
}

main().catch((err) => { console.error('Hata:', err); process.exit(1); });
