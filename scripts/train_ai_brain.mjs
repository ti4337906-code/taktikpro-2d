// scripts/train_ai_brain.mjs
import fs from 'node:fs';
import path from 'node:path';

const matchesDir = path.join('data', 'matches');
const outFile = path.join('data', 'ai_weights.json');

fs.mkdirSync(matchesDir, { recursive: true });
const files = fs.readdirSync(matchesDir).filter(f => f.endsWith('.json'));

let totalMatches = 0;
let sumXgDiff = 0;
const formations = {};

for (const file of files) {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(matchesDir, file), 'utf8'));
    if (!p || !p.home || !p.away) continue;
    const hs = Number(p.home.score);
    const as = Number(p.away.score);
    const hx = Number(p.home.xg);
    const ax = Number(p.away.xg);
    if (![hs, as, hx, ax].every(Number.isFinite)) continue;
    totalMatches++;
    sumXgDiff += ((hs + as) - (hx + ax));
    const hForm = String(p.home.formation || '4-2-3-1').slice(0, 12);
    const aForm = String(p.away.formation || '4-3-3').slice(0, 12);
    formations[hForm] = formations[hForm] || { matches: 0, wins: 0, draws: 0, losses: 0, gf: 0, ga: 0 };
    formations[aForm] = formations[aForm] || { matches: 0, wins: 0, draws: 0, losses: 0, gf: 0, ga: 0 };
    formations[hForm].matches++; formations[hForm].gf += hs; formations[hForm].ga += as;
    formations[aForm].matches++; formations[aForm].gf += as; formations[aForm].ga += hs;
    if (hs > as) { formations[hForm].wins++; formations[aForm].losses++; }
    else if (hs < as) { formations[aForm].wins++; formations[hForm].losses++; }
    else { formations[hForm].draws++; formations[aForm].draws++; }
  } catch (err) {
    console.warn('Skipping invalid packet:', file, err.message);
  }
}

const rawBias = totalMatches > 0 ? (sumXgDiff / totalMatches) * 0.08 : 0;
const xgBias = Math.round(Math.max(-0.25, Math.min(0.25, rawBias)) * 1000) / 1000;

const weights = {
  schema: 'taktikpro-ai-weights-v1',
  updatedAt: new Date().toISOString(),
  totalMatches,
  xgBias,
  formations
};

fs.writeFileSync(outFile, JSON.stringify(weights, null, 2));
console.log(`Trained on ${totalMatches} anonymous matches | xgBias=${xgBias}`);
