/**
 * Diffusions Lichess (tournois OTB retransmis) : API publique et documentée, sans compte.
 * Source des tournois en direct depuis que chess.com refuse son API interne aux serveurs hébergés.
 *
 *  - /api/broadcast/top           : tournois en cours (avec leur ronde en cours) ;
 *  - /api/broadcast/{tourId}      : un tournoi et ses rondes ;
 *  - /api/broadcast/-/-/{roundId} : les parties d'une ronde (position, joueurs, pendules en 1/100 s, résultat) ;
 *  - /api/study/{roundId}/{gameId}.pgn : les coups d'une partie.
 *
 * Présente la même forme que les salles chess.com (liste d'événements, salle, coups d'une partie),
 * pour que les pages Tournois / Pronos et la 24/24 s'en servent sans changement.
 * Salle « lb-<tourId> », ronde = slug Lichess (« round-3 »), partie = id Lichess.
 */
const { Chess } = require('chess.js');

const BASE = 'https://lichess.org';
const HEADERS = { 'User-Agent': 'CrowdGambit/1.0 (tournois en direct)', Accept: 'application/json' };
const PREFIX = 'lb-';
// Lichess limite par IP : une requête à la fois, au plus une par seconde, pour tout le serveur (photos FIDE comprises)
const GAP = 1000, TIMEOUT = 15000, MAX_PENDING = 40;
const LIST_TTL = 120e3, TOUR_TTL = 60e3, LIVE_TTL = 8000, LIST_ROUND_TTL = 90e3, DONE_TTL = 6 * 3600e3, PGN_TTL = 8000;
const START_BOARD = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';

module.exports = function lichessBroadcast({ log = console.log } = {}) {
    // Une requête à la fois, espacées (Lichess demande de ne pas paralléliser), pause après un 429
    let queue = Promise.resolve(), last = 0, pending = 0, pauseUntil = 0, pauseMs = 0;
    async function get(path, { text = false, accept, optional = false } = {}) {
        // Requêtes accessoires (photos) : seulement si la file est presque vide
        if (optional && pending >= 2) throw Object.assign(new Error('Lichess occupé'), { status: 503 });
        if (Date.now() < pauseUntil) throw Object.assign(new Error('Lichess en pause après un 429'), { status: 503 });
        if (pending >= MAX_PENDING) throw Object.assign(new Error('Lichess : trop de requêtes en attente'), { status: 503 });
        pending++;
        try {
            const slot = queue.then(async () => { const w = last + GAP - Date.now(); if (w > 0) await new Promise(r => setTimeout(r, w)); last = Date.now(); });
            queue = slot; await slot;
            const r = await fetch(BASE + path, { headers: { ...HEADERS, Accept: accept || (text ? 'application/x-chess-pgn' : 'application/json') }, signal: AbortSignal.timeout(TIMEOUT) });
            if (r.status === 429) {
                pauseMs = Math.min(15 * 60e3, Math.max(60e3, pauseMs * 2)); pauseUntil = Date.now() + pauseMs;
                log(`⛔ Lichess HTTP 429 : pause de ${Math.round(pauseMs / 1000)} s`);
            } else if (r.ok) pauseMs = 0;
            if (!r.ok) throw Object.assign(new Error(`Lichess HTTP ${r.status}`), { status: r.status });
            return text ? r.text() : r.json();
        } finally { pending--; }
    }

    // Cache par clé : une seule requête en vol, durée de vie choisie à la lecture.
    // En cas d'échec (pause après un 429…), la dernière réponse connue reste servie : une partie suivie ne disparaît pas
    const cache = new Map(); // key -> { at, promise, value }
    function cached(key, ttl, load) {
        const c = cache.get(key);
        if (c && Date.now() - c.at < ttl) return c.promise;
        const prev = c?.value;
        const promise = load().then(v => { const e = cache.get(key); if (e?.promise === promise) e.value = v; return v; },
            err => { if (prev !== undefined) return prev; throw err; });
        cache.set(key, { at: Date.now(), promise, value: prev });
        if (prev === undefined) promise.catch(() => { if (cache.get(key)?.promise === promise) cache.delete(key); });
        if (cache.size > 800) cache.delete(cache.keys().next().value);
        return promise;
    }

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
    const result = s => s === '½-½' ? '1/2-1/2' : (s === '1-0' || s === '0-1') ? s : '*';
    // « Carlsen, Magnus » → « Magnus Carlsen »
    const displayName = n => { const m = /^([^,]+),\s*(.+)$/.exec(String(n || '').trim()); return m ? `${m[2]} ${m[1]}` : String(n || '').trim(); };

    function toEvent(tour) {
        return {
            slug: PREFIX + tour.id, name: tour.name, type: 'event', eventType: eventType(tour.info),
            startAt: iso(tour.dates?.[0]), endAt: iso(tour.dates?.[1] ?? tour.dates?.[0]),
            playerCount: 0, imageUrl: tour.image || null, source: 'lichess', tier: tour.tier || 0,
            url: tour.url,
        };
    }

    const top = () => cached('top', LIST_TTL, () => get('/api/broadcast/top'));

    /** Tournois en cours (format liste d'événements chess.com), les plus suivis d'abord */
    async function events() {
        const t = await top();
        return (t.active || []).concat(t.upcoming || [])
            .filter(x => x?.tour?.id && playable(x.tour))
            .sort((a, b) => (b.tour.tier || 0) - (a.tour.tier || 0) || (b.round?.ongoing ? 1 : 0) - (a.round?.ongoing ? 1 : 0))
            .map(x => toEvent(x.tour));
    }

    const tour = id => cached('tour:' + id, TOUR_TTL, () => get(`/api/broadcast/${encodeURIComponent(id)}`));
    const roundData = (round, ttl) => cached('round:' + round.id, round.finished ? DONE_TTL : (ttl || LIVE_TTL),
        () => get(`/api/broadcast/-/-/${encodeURIComponent(round.id)}`));

    // Heure du dernier changement de position, quand Lichess ne donne pas le temps de réflexion
    const seen = new Map(); // gameId -> { fen, at }
    function lastMoveAt(g) {
        if (Number.isFinite(g.thinkTime)) return iso(Date.now() - g.thinkTime * 1000);
        const s = seen.get(g.id);
        if (!s || s.fen !== g.fen) { seen.set(g.id, { fen: g.fen, at: Date.now() }); if (seen.size > 3000) seen.delete(seen.keys().next().value); }
        return iso(seen.get(g.id).at);
    }

    function toGame(g, round) {
        const [w = {}, b = {}] = g.players || [];
        const res = result(g.status);
        const started = round.ongoing || round.finished || (round.startsAt && round.startsAt <= Date.now());
        const moved = !!g.lastMove || (g.fen && g.fen.split(' ')[0] !== START_BOARD);
        const live = res === '*' && started && (round.ongoing || moved);
        // Ronde terminée mais résultat jamais saisi par la diffusion : ni en direct, ni jouable
        if (res === '*' && round.finished) return { ...toGame({ ...g, status: '*', fen: null, lastMove: null }, { ...round, finished: false, ongoing: false, startsAt: null }), result: '*' };
        const player = p => ({ id: p.fideId ? String(p.fideId) : p.name, preferredShortName: displayName(p.name), fideId: p.fideId || null, federation: p.fed || null });
        const clock = c => Number.isFinite(c) ? c * 10 : null;
        return {
            id: g.id, slug: g.id, roundId: round.id, result: res,
            currentFEN: (live || res !== '*' || moved) ? g.fen : null,
            startAt: started && (live || res !== '*' || moved) ? iso(round.startsAt || Date.now()) : null,
            endAt: res !== '*' && round.finishedAt ? iso(round.finishedAt) : null,
            white: player(w), black: player(b),
            whiteElo: w.rating ?? null, blackElo: b.rating ?? null, whiteTitle: w.title || null, blackTitle: b.title || null,
            whiteClock: clock(w.clock), blackClock: clock(b.clock),
            lastMove: g.lastMove || null, lastMoveAt: live ? lastMoveAt(g) : null,
        };
    }

    /** Salle au format chess.com : { status, ok, body: { room, rounds, games } } */
    async function room(slug) {
        const id = tourIdOf(slug);
        if (!id) return { status: 404, ok: false, body: 'salle inconnue' };
        try {
            const t = await tour(id);
            const now = Date.now();
            const rounds = t.rounds || [];
            const started = rounds.filter(r => r.ongoing || r.finished || (r.startsAt && r.startsAt <= now));
            const games = [];
            for (const r of started) {
                try { for (const g of (await roundData(r)).games || []) games.push(toGame(g, r)); }
                catch (e) { if (r.ongoing) throw e; /* ronde passée illisible : ignorée */ }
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

    /** Coups d'une partie (« e2e4_e4 », comme chess.com) */
    function game(slug, roundSlug, gameId) {
        return cached(`pgn:${slug}:${roundSlug}:${gameId}`, PGN_TTL, async () => {
            const id = tourIdOf(slug);
            if (!id || !/^[A-Za-z0-9]{8}$/.test(String(gameId))) throw Object.assign(new Error('partie inconnue'), { status: 404 });
            const t = await tour(id);
            const r = (t.rounds || []).find(x => x.slug === roundSlug || x.id === roundSlug);
            if (!r) throw Object.assign(new Error('ronde introuvable'), { status: 404 });
            const pgn = await get(`/api/study/${r.id}/${gameId}.pgn?clocks=false&comments=false&variations=false`, { text: true });
            const c = new Chess();
            c.loadPgn(pgn);
            return {
                id: gameId, currentFEN: c.fen(),
                moves: c.history({ verbose: true }).map(m => `${m.from}${m.to}${m.promotion || ''}_${m.san}`),
            };
        });
    }

    /** Parties en direct de tous les tournois (format de /api/tournament/live) : une requête par tournoi en cours */
    async function liveGames(max = 12) {
        const t = await top();
        const live = (t.active || []).filter(x => x?.tour?.id && x.round?.ongoing && playable(x.tour))
            .sort((a, b) => (b.tour.tier || 0) - (a.tour.tier || 0)).slice(0, max);
        const out = [];
        for (const x of live) {
            try {
                const d = await roundData({ id: x.round.id, finished: false }, LIST_ROUND_TTL);
                const tc = timeControl(x.tour.info);
                for (const g of d.games || []) {
                    const m = toGame(g, { ...x.round, ongoing: true });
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
            } catch { /* tournoi illisible : ignoré */ }
        }
        return out;
    }

    return { isRoom, events, room, game, liveGames, get, PREFIX };
};
