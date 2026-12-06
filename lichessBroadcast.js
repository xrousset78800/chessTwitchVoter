/**
 * Diffusions Lichess (tournois OTB retransmis) : API publique et documentée, sans compte.
 * Source des tournois en direct depuis que chess.com refuse son API interne aux serveurs hébergés.
 *
 * Sobriété d'abord (règles de Lichess : une requête à la fois, flux plutôt que relecture, une minute d'attente après un 429) :
 *  - /api/stream/broadcast/round/{id}.pgn : UNE connexion par ronde en cours suivie ; Lichess envoie chaque partie,
 *    puis la partie modifiée à chaque coup. Fermée après 10 min sans lecteur ; 2 au plus en même temps
 *    (un tournoi regardé passe avant la liste des matchs en direct) ;
 *  - /api/broadcast/top            : tournois en cours, relu toutes les 5 min au plus ;
 *  - /api/broadcast/{tourId}       : un tournoi et ses rondes, relu toutes les 3 min au plus ;
 *  - /api/broadcast/-/-/{roundId}  : résultats d'une ronde terminée, lus une fois (gardés 6 h) ;
 *  - /api/study/{roundId}/{id}.pgn : coups d'une partie d'une ronde terminée, à la demande.
 * Toutes les requêtes passent par une file unique : une à la fois, au plus une par seconde.
 *
 * Présente la même forme que les salles chess.com (liste d'événements, salle, coups d'une partie),
 * pour que les pages Tournois / Pronos et la 24/24 s'en servent sans changement.
 * Salle « lb-<tourId> », ronde = slug Lichess (« round-3 »), partie = id Lichess.
 */
const { Chess } = require('chess.js');

const BASE = 'https://lichess.org';
const UA = 'CrowdGambit/1.0 (tournois en direct)';
const PREFIX = 'lb-';
const GAP = 1000, TIMEOUT = 15000, MAX_PENDING = 30;
const TOP_TTL = 5 * 60e3, TOUR_TTL = 3 * 60e3, DONE_TTL = 6 * 3600e3, PGN_TTL = 5 * 60e3;
// Lichess refuse au-delà de quelques flux simultanés par IP : 2 au plus
const STREAM_IDLE = 10 * 60e3, MAX_STREAMS = 2, LIVE_TOURS = 2;
const START_BOARD = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';

module.exports = function lichessBroadcast({ log = console.log } = {}) {
    // ------------------------------------------------------------------ file unique, pause après un 429
    let queue = Promise.resolve(), last = 0, pending = 0, pauseUntil = 0, pauseMs = 0;
    const stats = { requests: 0, streams: 0, refused: 0 };
    const busy = msg => Object.assign(new Error(msg), { status: 503 });
    async function slot(optional) {
        // Requêtes accessoires (photos) : seulement si la file est vide
        if (optional && pending >= 1) throw busy('Lichess occupé');
        if (Date.now() < pauseUntil) throw busy('Lichess en pause après un 429');
        if (pending >= MAX_PENDING) throw busy('Lichess : trop de requêtes en attente');
        pending++;
        try {
            const s = queue.then(async () => { const w = last + GAP - Date.now(); if (w > 0) await new Promise(r => setTimeout(r, w)); last = Date.now(); });
            queue = s; await s;
        } finally { pending--; }
        if (Date.now() < pauseUntil) throw busy('Lichess en pause après un 429');
    }
    function checkStatus(r) {
        if (r.status === 429) {
            stats.refused++;
            pauseMs = Math.min(15 * 60e3, Math.max(60e3, pauseMs * 2)); pauseUntil = Date.now() + pauseMs;
            log(`⛔ Lichess HTTP 429 : plus aucune requête pendant ${Math.round(pauseMs / 1000)} s`);
        } else if (r.ok) pauseMs = 0;
        if (!r.ok) throw Object.assign(new Error(`Lichess HTTP ${r.status}`), { status: r.status });
    }
    async function get(path, { text = false, optional = false } = {}) {
        await slot(optional);
        stats.requests++;
        const r = await fetch(BASE + path, { headers: { 'User-Agent': UA, Accept: text ? 'application/x-chess-pgn' : 'application/json' }, signal: AbortSignal.timeout(TIMEOUT) });
        checkStatus(r);
        return text ? r.text() : r.json();
    }
    setInterval(() => {
        if (stats.requests || stats.refused) log(`📊 Lichess, 10 dernières min : ${stats.requests} requêtes, ${stats.streams} flux ouverts, ${stats.refused} refus, ${streams.size} flux actifs`);
        stats.requests = stats.streams = stats.refused = 0;
    }, 10 * 60e3).unref();

    // Cache par clé : une seule requête en vol ; en cas d'échec, la dernière réponse connue reste servie
    const cache = new Map(); // key -> { at, promise, value }
    function cached(key, ttl, load) {
        const c = cache.get(key);
        if (c && Date.now() - c.at < ttl) return c.promise;
        const prev = c?.value;
        const promise = load().then(v => { const e = cache.get(key); if (e) e.value = v; return v; },
            err => { if (prev !== undefined) return prev; throw err; });
        cache.set(key, { at: Date.now(), promise, value: prev });
        if (prev === undefined) promise.catch(() => { if (cache.get(key)?.promise === promise) cache.delete(key); });
        if (cache.size > 600) cache.delete(cache.keys().next().value);
        return promise;
    }

    // ------------------------------------------------------------------ outils
    const iso = ms => Number.isFinite(ms) ? new Date(ms).toISOString() : null;
    const isRoom = slug => typeof slug === 'string' && slug.startsWith(PREFIX);
    const tourIdOf = slug => /^lb-([A-Za-z0-9]{8})$/.exec(slug)?.[1] || null;
    // Fischer Random : positions de départ que la page ne sait pas rejouer
    const playable = tour => !/960|fischer\s*random|freestyle/i.test(tour?.name || '');

    /** « 15 min + 10 sec / move » → « 900+10 » (cadence au format chess.com), sinon d'après la catégorie FIDE */
    function timeControl(info = {}) {
        const tc = String(info.tc || '');
        const min = /(\d+)\s*(?:min|')/i.exec(tc)?.[1] ?? /G\/(\d+)/i.exec(tc)?.[1];
        const inc = [...tc.matchAll(/\+\s*(\d+)\s*(?:s\b|sec|seg|")/gi)].at(-1)?.[1] ?? /;\s*d(\d+)/i.exec(tc)?.[1];
        if (min) return `${Number(min) * 60}${inc ? '+' + inc : ''}`;
        return { standard: '5400+30', rapid: '900+10', blitz: '180+2' }[info.fideTC] || null;
    }
    const eventType = (info = {}) => {
        const f = String(info.format || '');
        return /swiss|suisse/i.test(f) ? 'swiss' : /round[\s-]*robin|toutes rondes/i.test(f) ? 'round-robin'
             : /knock[\s-]*out|k\.o\./i.test(f) ? 'knockout' : /match/i.test(f) ? 'event' : undefined;
    };
    const normResult = s => (s === '½-½' || s === '1/2-1/2') ? '1/2-1/2' : (s === '1-0' || s === '0-1') ? s : '*';
    // « Carlsen, Magnus » → « Magnus Carlsen »
    const displayName = n => { const m = /^([^,]+),\s*(.+)$/.exec(String(n || '').trim()); return m ? `${m[2]} ${m[1]}` : String(n || '').trim(); };

    // ------------------------------------------------------------------ flux d'une ronde en cours
    const streams = new Map(); // roundId -> { games: Map, ready, touched, ctrl, open, retryAt }

    /** Une partie du flux (PGN complet) → forme commune */
    function parsePgnGame(pgn) {
        const h = {};
        for (const m of pgn.matchAll(/^\[(\w+) "(.*)"\]\s*$/gm)) h[m[1]] = m[2];
        const id = /\/([A-Za-z0-9]{8})\s*$/.exec(h.GameURL || '')?.[1];
        if (!id) return null;
        const c = new Chess();
        try { c.loadPgn(pgn); } catch { return null; }
        const hist = c.history({ verbose: true });
        const clk = [...pgn.matchAll(/\[%clk (\d+):(\d+):(\d+(?:\.\d+)?)\]/g)].map(m => ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000);
        const lastOf = parity => { for (let i = clk.length - 1; i >= 0; i--) if (i % 2 === parity) return Math.round(clk[i]); return null; };
        const player = side => ({ name: h[side], title: h[side + 'Title'] || null, rating: Number(h[side + 'Elo']) || null,
            fideId: Number(h[side + 'FideId']) || null, fed: null });
        return {
            id, fen: c.fen(), status: normResult(h.Result),
            players: [{ ...player('White'), clockMs: lastOf(0) }, { ...player('Black'), clockMs: lastOf(1) }],
            lastMove: hist.length ? hist.at(-1).from + hist.at(-1).to : null,
            moves: hist.map(m => `${m.from}${m.to}${m.promotion || ''}_${m.san}`),
        };
    }

    function closeStream(id) {
        const s = streams.get(id);
        if (!s) return;
        streams.delete(id);
        try { s.ctrl?.abort(); } catch { /* déjà fermé */ }
    }

    /** Ouvre (ou réutilise) le flux d'une ronde ; reconnexion espacée tant que quelqu'un la regarde.
     *  optional (liste des matchs en direct) : seulement s'il reste une place */
    function stream(roundId, optional = false) {
        let s = streams.get(roundId);
        if (s) { s.touched = Date.now(); if (!optional) s.watched = true; return s; }
        if (streams.size >= MAX_STREAMS) {
            if (optional) return null;
            // Plus de place : on ferme un flux de la liste d'abord, sinon le moins regardé
            const order = [...streams].sort((a, b) => (a[1].watched - b[1].watched) || (a[1].touched - b[1].touched));
            closeStream(order[0][0]);
        }
        let done;
        s = { games: new Map(), touched: Date.now(), watched: !optional, ctrl: null, open: false, ready: new Promise(r => { done = r; }), retryMs: 30e3 };
        s.markReady = () => done();
        streams.set(roundId, s);
        connect(roundId, s);
        return s;
    }

    async function connect(roundId, s) {
        if (streams.get(roundId) !== s) return;
        if (Date.now() - s.touched > STREAM_IDLE) return closeStream(roundId);
        try {
            await slot(false);
            if (streams.get(roundId) !== s) return;
            s.ctrl = new AbortController();
            stats.streams++;
            const r = await fetch(`${BASE}/api/stream/broadcast/round/${encodeURIComponent(roundId)}.pgn`,
                { headers: { 'User-Agent': UA, Accept: 'application/x-chess-pgn' }, signal: s.ctrl.signal });
            checkStatus(r);
            s.open = true;
            s.retryMs = 30e3;
            // La salve initiale (toutes les parties) arrive d'un bloc : prêt peu après
            const readyTimer = setTimeout(s.markReady, 2500);
            const dec = new TextDecoder();
            let buf = '';
            const complete = /\n\s*\n[^\[][\s\S]*?(?:\*|1-0|0-1|1\/2-1\/2)\s*$/;
            for await (const chunk of r.body) {
                if (streams.get(roundId) !== s) break;
                // Plus personne ne regarde : on ferme
                if (Date.now() - s.touched > STREAM_IDLE) { closeStream(roundId); break; }
                buf += dec.decode(chunk, { stream: true }).replace(/\r/g, '');
                const parts = buf.split(/\n\s*\n(?=\[Event )/);
                buf = parts.pop();
                if (complete.test(buf)) { parts.push(buf); buf = ''; }
                for (const p of parts) {
                    const g = parsePgnGame(p);
                    if (!g) continue;
                    const prev = s.games.get(g.id);
                    g.lastMoveAt = prev && prev.moves.length === g.moves.length ? prev.lastMoveAt : Date.now();
                    s.games.set(g.id, g);
                }
            }
            clearTimeout(readyTimer);
        } catch (e) {
            if (e.name === 'AbortError') return;
        }
        s.open = false;
        s.markReady();
        // Flux terminé (ronde finie, coupure) : nouvel essai espacé si on le regarde encore
        if (streams.get(roundId) !== s) return;
        // Toutes les parties ont un résultat : la ronde est finie, pas de reconnexion (les données restent servies)
        if (s.games.size && [...s.games.values()].every(g => g.status !== '*')) return;
        const wait = Math.max(s.retryMs, pauseUntil - Date.now());
        s.retryMs = Math.min(10 * 60e3, s.retryMs * 2);
        setTimeout(() => connect(roundId, s), wait).unref?.();
    }
    // Ménage : flux sans lecteur depuis 10 min
    setInterval(() => { for (const [id, s] of streams) if (Date.now() - s.touched > STREAM_IDLE) closeStream(id); }, 60e3).unref();

    /** Parties d'une ronde en cours depuis son flux (attend la première salve 3 s au plus) */
    async function liveRoundGames(roundId, optional = false) {
        const s = stream(roundId, optional);
        if (!s) return [];
        await Promise.race([s.ready, new Promise(r => setTimeout(r, 3000))]);
        return [...s.games.values()];
    }

    // ------------------------------------------------------------------ forme chess.com
    function toEvent(tour) {
        return {
            slug: PREFIX + tour.id, name: tour.name, type: 'event', eventType: eventType(tour.info),
            startAt: iso(tour.dates?.[0]), endAt: iso(tour.dates?.[1] ?? tour.dates?.[0]),
            playerCount: 0, imageUrl: tour.image || null, source: 'lichess', tier: tour.tier || 0, url: tour.url,
        };
    }

    /** Partie (forme commune : flux ou JSON d'une ronde terminée) → forme chess.com */
    function toGame(g, round) {
        const [w = {}, b = {}] = g.players || [];
        const res = normResult(g.status);
        // Ronde terminée mais résultat jamais saisi par la diffusion : ni en direct, ni jouable
        const orphan = res === '*' && round.finished;
        const moved = !orphan && (!!g.lastMove || (!!g.fen && g.fen.split(' ')[0] !== START_BOARD));
        const live = !orphan && res === '*' && !!round.ongoing;
        const shown = live || moved || res !== '*';
        const player = p => ({ id: p.fideId ? String(p.fideId) : p.name, preferredShortName: displayName(p.name), fideId: p.fideId || null, federation: p.fed || null });
        return {
            id: g.id, slug: g.id, roundId: round.id, result: res,
            currentFEN: shown ? g.fen : null,
            startAt: shown ? iso(round.startsAt || Date.now()) : null,
            endAt: res !== '*' && round.finishedAt ? iso(round.finishedAt) : null,
            white: player(w), black: player(b),
            whiteElo: w.rating ?? null, blackElo: b.rating ?? null, whiteTitle: w.title || null, blackTitle: b.title || null,
            whiteClock: w.clockMs ?? null, blackClock: b.clockMs ?? null,
            lastMove: g.lastMove || null, lastMoveAt: live && g.lastMoveAt ? iso(g.lastMoveAt) : null,
        };
    }
    // JSON d'une ronde terminée : pendules en 1/100 s
    const fromJson = g => ({ ...g, players: (g.players || []).map(p => ({ ...p, clockMs: Number.isFinite(p.clock) ? p.clock * 10 : null })) });

    const top = () => cached('top', TOP_TTL, () => get('/api/broadcast/top'));
    const tour = id => cached('tour:' + id, TOUR_TTL, () => get(`/api/broadcast/${encodeURIComponent(id)}`));
    const doneRound = id => cached('round:' + id, DONE_TTL, () => get(`/api/broadcast/-/-/${encodeURIComponent(id)}`));

    /** Tournois en cours (format liste d'événements chess.com), les plus suivis d'abord */
    async function events() {
        const t = await top();
        return (t.active || []).concat(t.upcoming || [])
            .filter(x => x?.tour?.id && playable(x.tour))
            .sort((a, b) => (b.tour.tier || 0) - (a.tour.tier || 0) || (b.round?.ongoing ? 1 : 0) - (a.round?.ongoing ? 1 : 0))
            .map(x => toEvent(x.tour));
    }

    /** Salle au format chess.com : { status, ok, body: { room, rounds, games } } */
    async function room(slug) {
        const id = tourIdOf(slug);
        if (!id) return { status: 404, ok: false, body: 'salle inconnue' };
        try {
            const t = await tour(id);
            const rounds = t.rounds || [];
            const games = [];
            for (const r of rounds) {
                if (r.ongoing) {
                    for (const g of await liveRoundGames(r.id)) games.push(toGame(g, r));
                } else if (r.finished) {
                    // Résultats des rondes passées (pour les scores) : lus une fois, une erreur n'empêche pas l'affichage
                    try { for (const g of (await doneRound(r.id)).games || []) games.push(toGame(fromJson(g), r)); } catch { /* ignorée */ }
                }
            }
            const tc = timeControl(t.tour?.info);
            return {
                status: 200, ok: true, body: {
                    source: 'lichess', url: t.tour?.url,
                    room: { slug, name: t.tour?.name, timeControl: tc, eventType: eventType(t.tour?.info), scoring: null },
                    rounds: rounds.map(r => ({ id: r.id, slug: r.slug, name: r.name, startAt: iso(r.startsAt), timeControl: tc })),
                    games,
                },
            };
        } catch (e) {
            return { status: e.status || 502, ok: false, body: e.message };
        }
    }

    /** Coups d'une partie (« e2e4_e4 », comme chess.com) : depuis le flux si la ronde est suivie, sinon une lecture */
    async function game(slug, roundSlug, gameId) {
        const id = tourIdOf(slug);
        if (!id || !/^[A-Za-z0-9]{8}$/.test(String(gameId))) throw Object.assign(new Error('partie inconnue'), { status: 404 });
        const t = await tour(id);
        const r = (t.rounds || []).find(x => x.slug === roundSlug || x.id === roundSlug);
        if (!r) throw Object.assign(new Error('ronde introuvable'), { status: 404 });
        if (r.ongoing) {
            const g = (await liveRoundGames(r.id)).find(x => x.id === gameId);
            if (g) return { id: gameId, currentFEN: g.fen, moves: g.moves };
        }
        return cached(`pgn:${r.id}:${gameId}`, PGN_TTL, async () => {
            const g = parsePgnGame(await get(`/api/study/${r.id}/${gameId}.pgn?comments=false&variations=false&clocks=false`, { text: true }));
            if (!g) throw Object.assign(new Error('partie illisible'), { status: 502 });
            return { id: gameId, currentFEN: g.fen, moves: g.moves };
        });
    }

    /** Parties en direct des principaux tournois (format de /api/tournament/live) : rien que des flux */
    async function liveGames() {
        const t = await top();
        const live = (t.active || []).filter(x => x?.tour?.id && x.round?.ongoing && playable(x.tour))
            .sort((a, b) => (b.tour.tier || 0) - (a.tour.tier || 0)).slice(0, LIVE_TOURS);
        const out = [];
        for (const x of live) {
            const tc = timeControl(x.tour.info);
            for (const raw of await liveRoundGames(x.round.id, true)) {
                const m = toGame(raw, { ...x.round, ongoing: true });
                if (m.result !== '*' || !m.currentFEN) continue;
                const side = (p, elo, title) => ({ name: p.preferredShortName, elo, title, fide: p.fideId ? String(p.fideId) : null });
                out.push({
                    event: { slug: PREFIX + x.tour.id, name: x.tour.name, index: false },
                    room: { slug: PREFIX + x.tour.id, name: x.tour.name },
                    id: m.id, slug: m.slug, round: x.round.slug,
                    white: side(m.white, m.whiteElo, m.whiteTitle), black: side(m.black, m.blackElo, m.blackTitle),
                    fen: m.currentFEN, startAt: m.startAt, tc, source: 'lichess',
                });
            }
        }
        return out;
    }

    return { isRoom, events, room, game, liveGames, get, PREFIX };
};
