#!/usr/bin/env node
/**
 * Pilote la simulation du serveur qui tourne sur cette machine (voir sim.js).
 *
 *   node sim-cli.js status
 *   node sim-cli.js seed        [channels=28] [battles=160]
 *   node sim-cli.js live-start  [games=8] [moveMs=8000]
 *   node sim-cli.js live-stop
 *   node sim-cli.js purge
 *   node sim-cli.js snapshot
 *   node sim-cli.js restore     [name]
 *
 * En production : docker exec chesstwitchvoter node sim-cli.js status
 * (ou le workflow GitHub « Simulation »).
 */
const fs = require('fs');
const { KEY_FILE } = require('./sim');

const [action = 'status', ...args] = process.argv.slice(2);
const body = {};
for (const a of args) {
    const [k, v] = a.includes('=') ? a.split('=') : ['name', a];
    body[k] = /^\d+$/.test(v) ? Number(v) : v;
}

// Diagnostic : une requête vers chaque type d'adresse chess.com, depuis cette machine
async function chessCheck() {
    const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
    const tests = [
        ['API officielle (pub)', 'https://api.chess.com/pub/player/hikaru', { headers: { 'User-Agent': 'chessTwitchVoter-diagnostic' } }],
        ['Page d\'accueil', 'https://www.chess.com/', { headers: { 'User-Agent': UA, 'Accept': 'text/html' } }],
        ['API interne events', 'https://www.chess.com/events/v1/api/search', { method: 'POST', headers: { 'User-Agent': UA, 'Content-Type': 'application/json', 'Origin': 'https://www.chess.com', 'Referer': 'https://www.chess.com/events', 'Accept': 'application/json' }, body: JSON.stringify({ size: 5 }) }],
        ['Lichess diffusions', 'https://lichess.org/api/broadcast/top', { headers: { 'User-Agent': 'CrowdGambit/1.0 (tournois en direct)', Accept: 'application/json' } }]
    ];
    for (const [label, url, opts] of tests) {
        try {
            const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(15000) });
            const body = await r.text();
            const cf = /challenges\.cloudflare\.com|cf-chl|Just a moment/i.test(body);
            console.log(`${label} : HTTP ${r.status}${cf ? ' (défi Cloudflare)' : ''}, server=${r.headers.get('server')}, cf-ray=${r.headers.get('cf-ray')}, ${body.length} octets`);
        } catch (e) { console.log(`${label} : erreur ${e.message}`); }
        await new Promise(r => setTimeout(r, 1500));
    }
    try { const ip = await (await fetch('https://api.ipify.org')).text(); console.log(`IP sortante : ${ip}`); } catch {}
}

(async () => {
    if (action === 'chess-check') return chessCheck();
    let key;
    try { key = fs.readFileSync(KEY_FILE, 'utf8').trim(); }
    catch { console.error(`Clé introuvable (${KEY_FILE}) : le serveur tourne-t-il sur cette machine ?`); process.exit(1); }
    const port = process.env.PORT || 3000;
    const res = await fetch(`http://127.0.0.1:${port}/api/sim/${encodeURIComponent(action)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sim-Key': key },
        body: JSON.stringify(body)
    });
    const text = await res.text();
    try { console.log(JSON.stringify(JSON.parse(text), null, 2)); } catch { console.log(res.status, text); }
    process.exit(res.ok ? 0 : 1);
})().catch(e => { console.error(e.message); process.exit(1); });
