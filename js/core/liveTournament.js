// Les proxys sont servis par la même origine que la page
const PROXY_BASE_T = '';

let tournamentData = null;
let activeRoundId = null;

const stateT = { 
    chess: null, board: null, polling: false, pollTimer: null, 
    currentGame: null, tournamentSlug: null, lastFEN: null,
    clockInterval: null, clockWhite: 0, clockBlack: 0  // ← nouveau
};

/** Badge de statut de la page Tournoi (idle, polling, live, ended) */
function setStatusT(type, text) {
    const badge = document.getElementById('statusBadgeT');
    const label = document.getElementById('statusTextT');
    if (badge) {
        badge.className = `live-badge ${type}`;
        // Partie terminée : pas d'encart, c'est la carte des pronostics qui le dit
        badge.hidden = type === 'ended';
    }
    if (label) label.textContent = text;
}

function logT(msg, type = 'info') {
    const el = document.getElementById('liveLogT');
    if (!el) return;
    const line = document.createElement('div');
    line.className = `log-line ${type}`;
    line.textContent = `[${new Date().toLocaleTimeString('fr-FR')}] ${msg}`;
    el.appendChild(line);
    el.scrollTop = el.scrollHeight;
}

function initTournamentBoard() {
    if (stateT.board) return; // déjà prêt (une partie du lien a pu l'ouvrir avant la page)
    stateT.chess = new Chess();
    stateT.board = Chessboard('liveBoardT', {
        position: 'start',
        pieceTheme: p => window.pieceUrl(p),
        // Prono du prochain coup (tournamentPredict.js) : on fait glisser la pièce, le coup part, la pièce revient
        draggable: true,
        // Mode simulé : les deux camps se jouent librement, sans pronostic
        onDragStart: (src, piece) => simT.active ? simCanDragT(piece) : !!window.tournamentPredict?.canDrag(piece),
        onDrop: (from, to) => {
            if (simT.active) return simMoveT(from, to);
            window.tournamentPredict?.dropMove(from, to);
            return 'snapback';
        },
        // Roque, prise en passant, promotion : on recale toute la position après le coup simulé
        onSnapEnd: () => { if (simT.active) stateT.board.position(simFenT(), false); },
    });
    stateT.annotations = window.BoardAnnotations?.attach('liveBoardT', { draggable: false }) || null;
    window.addEventListener('resize', () => stateT.board?.resize());
    // Les bandes autour de l'échiquier recopient la carte « Partie sélectionnée »
    const card = document.getElementById('playerWhiteT')?.closest('.live-card');
    if (card) new MutationObserver(renderBarsT).observe(card, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class'] });
    renderBarsT();
}

/** Bandes au-dessus et en dessous de l'échiquier : pendule, nom, Elo, score */
function renderBarsT() {
    const txt = id => document.getElementById(id)?.textContent.trim() || '';
    const turn = stateT.chess?.turn();
    for (const [C, side] of [['White', 'w'], ['Black', 'b']]) {
        const name = txt(`player${C}T`);
        const clock = txt(`clock${C}T`) || '—';
        const set = (id, v) => { const el = document.getElementById(id); if (el && el.textContent !== v) el.textContent = v; };
        set(`tBarName${C}`, name || '—');
        set(`tBarElo${C}`, txt(`rating${C}T`));
        set(`tBarScore${C}`, txt(`score${C}T`));
        set(`tBarClock${C}`, clock);
        const following = name && name !== '—';
        const active = following && turn === side && !!stateT.clockInterval;
        const pc = document.getElementById(`tBarClock${C}`);
        pc?.classList.toggle('is-active', active);
        const m = /^(\d+):(\d\d)$/.exec(clock);
        pc?.classList.toggle('is-critical', active && !!m && +m[1] * 60 + +m[2] < 20);
        document.getElementById(`tSide${C}`)?.classList.toggle('is-turn', following && turn === side);
    }
}

async function loadTournament(input) {
    let slug = input.trim();
    const match = slug.match(/chess\.com\/events\/([^\/]+)/);
    if (match) slug = match[1];
    // Lien de diffusion Lichess : lichess.org/broadcast/<nom>/<id du tournoi>
    const lb = slug.match(/lichess\.org\/broadcast\/[^\/]+\/([A-Za-z0-9]{8})(?:[\/?#]|$)/);
    if (lb) slug = 'lb-' + lb[1];
    stateT.tournamentSlug = slug; // ← ajout
    const r = await fetch(`${PROXY_BASE_T}/proxy/chess-event/${slug}`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
}

function formatElapsed(seconds) {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return m > 0 ? `${m}m${s.toString().padStart(2,'0')}` : `${s}s`;
}

// ── Horaires des rondes (chess.com donne le début ; la fin = dernière partie terminée) ──
const roundLocale = () => window.i18n?.locale?.() || 'fr-FR';

/** "15:00" aujourd'hui, sinon "mar. 17, 15:00" */
function formatRoundStart(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return '';
    const time = d.toLocaleTimeString(roundLocale(), { hour: '2-digit', minute: '2-digit' });
    if (d.toDateString() === new Date().toDateString()) return time;
    const day = d.toLocaleDateString(roundLocale(), { weekday: 'short', day: 'numeric' });
    return `${day}, ${time}`;
}

function formatTimeControl(tc) {
    const [base, inc] = String(tc || '').split('+').map(Number);
    if (!base) return '';
    const b = base >= 60 ? `${base / 60} min` : `${base} s`;
    return inc ? `${b} + ${inc} s` : b;
}

// chess.com programme un match en bloc (même heure pour toutes ses rondes) : l'heure réelle
// est celle de la première partie de la ronde
function roundStartedAt(r, games) {
    const starts = games.filter(g => g.roundId === r.id).map(g => Date.parse(g.startAt)).filter(Number.isFinite);
    return starts.length ? new Date(Math.min(...starts)).toISOString() : null;
}

// Pas commencée alors que l'horaire est passé : c'est l'heure du début du match, pas de la ronde
const roundIsOverdue = (r, games) => !roundStartedAt(r, games) && Date.parse(r.startAt) < Date.now();

/** Libellé court : heure réelle de début, sinon heure prévue, ou « à suivre » si elle n'a plus de sens */
const roundTimeLabel = (r, games) => {
    const started = roundStartedAt(r, games);
    if (started) return formatRoundStart(started);
    return roundIsOverdue(r, games) ? window.tt('ui.tour.tbd') : formatRoundStart(r.startAt);
};

function roundTooltip(r, games) {
    const full = { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' };
    const hm = { hour: '2-digit', minute: '2-digit' };
    const lines = [window.tt('ui.tour.round', { r: r.slug }), window.tt('ui.tour.planned', { date: new Date(r.startAt).toLocaleString(roundLocale(), full) })];
    const started = roundStartedAt(r, games);
    if (started) lines.push(window.tt('ui.tour.startedAt', { time: new Date(started).toLocaleTimeString(roundLocale(), hm) }));
    else if (roundIsOverdue(r, games)) lines.push(window.tt('ui.tour.afterPrev'));
    const tc = formatTimeControl(r.timeControl);
    if (tc) lines.push(tc);
    const roundGames = games.filter(g => g.roundId === r.id);
    const ends = roundGames.map(g => Date.parse(g.endAt)).filter(Number.isFinite);
    if (roundGames.length && ends.length === roundGames.length) {
        const end = new Date(Math.max(...ends)).toLocaleTimeString(roundLocale(), hm);
        lines.push(window.tt('ui.tour.endedAt', { time: end }));
    } else if (roundGames.some(isLiveGame)) {
        lines.push(window.tt('ui.tour.inProgress'));
    }
    return lines.join('\n');
}

// Une partie pas encore jouée a aussi le résultat '*', mais pas d'heure de début
const isLiveGame = g => g.result === '*' && !!(g.startAt || g.currentFEN);

let roundPinned = false;   // ronde choisie à la main : le rafraîchissement ne la change plus
let lastLiveKeys = null;   // parties en cours au rafraîchissement précédent

// Ronde d'une partie en cours, sinon la dernière ronde où l'on a joué (chess.com ne donne pas de fin de ronde)
function autoRoundId(rounds, games) {
    const liveRoundId = games.find(isLiveGame)?.roundId;
    const playedRoundIds = new Set(games.filter(g => g.result !== '*' || isLiveGame(g)).map(g => g.roundId));
    const r = rounds.find(r => r.id === liveRoundId)
           ?? rounds.filter(r => playedRoundIds.has(r.id)).at(-1)
           ?? rounds.find(r => r.startAt);
    return r?.id ?? null;
}

const gameNames = g => `${g.white?.preferredShortName?.trim() || g.slug.split('-')[0]} – ${g.black?.preferredShortName?.trim() || g.slug.split('-')[1]}`;

/** refresh = mise à jour périodique de la même salle (garde la ronde choisie, signale les nouvelles parties) */
// ── Score des joueurs de la partie affichée ──
// Barème propre à chaque ronde (round.scoring, sinon room.scoring) :
//   « 1-1/2 » = victoire-nulle, « 4-2 » (rapide), « 8-4 » (classique),
//   « w(1 0 0), b(1 1 0) » = Armageddon (victoire / nulle / défaite selon la couleur).
// Portée : knockout par sets → set en cours (ronde « 02-02-07 » → set « 02-02 ») ;
// les deux joueurs se rencontrent plusieurs fois → match ; sinon points dans le tournoi.
const RESULT_INDEX_T = { '1-0': [0, 2], '0-1': [2, 0], '1/2-1/2': [1, 1], '½-½': [1, 1] }; // 0 victoire, 1 nulle, 2 défaite
const playerKeyT = (g, side) => g[side + 'Id'] ?? g[side]?.id ?? g[side]?.preferredShortName ?? null;
const fmtPointsT = p => (Math.floor(p) || (p % 1 ? '' : '0')) + (p % 1 ? '½' : '');
const numT = t => { const [n, d] = String(t).split('/'); return d ? +n / +d : +n; };

function scoringTableT(str) {
    str = String(str || '1-1/2').trim();
    const arm = str.match(/w\(([^)]*)\).*b\(([^)]*)\)/i);
    if (arm) {
        const row = x => x.trim().split(/\s+/).map(numT);
        return { white: row(arm[1]), black: row(arm[2]) };
    }
    const [win, draw] = str.split('-').map(numT);
    const row = [isFinite(win) ? win : 1, isFinite(draw) ? draw : 0.5, 0];
    return { white: row, black: row };
}

function computeScoresT(g, games, rounds = [], room = {}) {
    const w = playerKeyT(g, 'white'), b = playerKeyT(g, 'black');
    if (w == null || b == null) return null;
    const roundOf = x => rounds.find(r => r.id === x.roundId);
    const has = (x, k) => playerKeyT(x, 'white') === k || playerKeyT(x, 'black') === k;
    const pair = games.filter(x => has(x, w) && has(x, b));
    const setOf = x => String(roundOf(x)?.slug ?? '').match(/^(.+)-\d+$/)?.[1] ?? null;
    let pool = games, scope = 'tournament', label = '';
    const set = /sets/i.test(room.eventType || '') ? setOf(g) : null;
    if (set) { pool = pair.filter(x => setOf(x) === set); scope = 'set'; label = set; }
    else if (pair.length > 1) { pool = pair; scope = 'match'; }
    const tally = k => {
        let pts = 0, n = 0;
        for (const x of pool) {
            const idx = RESULT_INDEX_T[x.result];
            if (!idx || !has(x, k)) continue;
            const side = playerKeyT(x, 'white') === k ? 'white' : 'black';
            const table = scoringTableT(roundOf(x)?.scoring ?? room.scoring);
            pts += table[side][idx[side === 'white' ? 0 : 1]] || 0;
            n++;
        }
        return { pts, n };
    };
    return { scope, label, white: tally(w), black: tally(b) };
}

function updateScoresT(g = reviewT.game || stateT.currentGame) {
    const els = [document.getElementById('scoreWhiteT'), document.getElementById('scoreBlackT')];
    const sc = g && tournamentData?.games
        ? computeScoresT(g, tournamentData.games, tournamentData.rounds || [], tournamentData.room || {}) : null;
    if (!sc) { els.forEach(el => { if (el) { el.textContent = ''; el.title = ''; } }); return; }
    const what = sc.scope === 'set' ? `Score du set ${sc.label}`
        : sc.scope === 'match' ? 'Score du match' : 'Points dans le tournoi';
    [['white', els[0]], ['black', els[1]]].forEach(([side, el]) => {
        if (!el) return;
        const { pts, n } = sc[side];
        el.textContent = fmtPointsT(pts);
        el.title = `${what} : ${fmtPointsT(pts)} point(s) sur ${n} partie(s) terminée(s)`;
    });
}

function renderTournament(data, { refresh = false } = {}) {
    const prevLiveRound = refresh ? tournamentData?.games?.find(isLiveGame)?.roundId : undefined;
    tournamentData = data;
    updateScoresT();
    const panel = document.getElementById('tournamentPanel');
    const header = document.getElementById('tournamentHeader');

    panel.style.display = 'block';

    const tc = parseInt(data.room.timeControl);
    const liveCount = data.games.filter(isLiveGame).length;
    header.textContent = `${data.room.name} · ${tc >= 60 ? tc/60+'min' : tc+'s'} · ${liveCount} en cours`;

    if (!refresh) { roundPinned = false; lastLiveKeys = null; }
    const autoId = autoRoundId(data.rounds, data.games);
    const known = data.rounds.some(r => r.id === activeRoundId);
    // On suit l'action : ronde automatique, sauf si l'utilisateur en a choisi une autre que celle qui se jouait
    if (!refresh || !known || !roundPinned || (activeRoundId === prevLiveRound && autoId !== prevLiveRound)) {
        if (refresh && known && autoId !== activeRoundId) {
            const r = data.rounds.find(r => r.id === autoId);
            if (r) logT(`Ronde ${r.slug} en cours`, 'ok');
        }
        activeRoundId = autoId;
        if (refresh && roundPinned) roundPinned = false;
    }

    const liveKeys = new Set(data.games.filter(isLiveGame).map(gameKey));
    if (lastLiveKeys) {
        data.games.filter(g => isLiveGame(g) && !lastLiveKeys.has(gameKey(g)))
            .forEach(g => logT(`▶ ${gameNames(g)} vient de commencer`, 'ok'));
    }
    lastLiveKeys = liveKeys;

    renderRounds(data);
    renderGames(data.games, activeRoundId);
}

// ── Rondes : statut et regroupement par match ("01-02-06" = match 01-02, partie 06) ──
const roundGroupKey = r => { const p = String(r.slug).split('-'); return p.length > 1 ? p.slice(0, -1).join('-') : ''; };
const roundShortName = r => String(r.slug).split('-').at(-1);

/** 'live' | 'done' | 'upcoming' */
function roundStatus(r, games) {
    const gs = games.filter(g => g.roundId === r.id);
    if (gs.some(isLiveGame)) return 'live';
    // Partie jamais jouée (départage inutile…) : la ronde compte comme terminée dès qu'une partie l'est
    return gs.some(g => g.result !== '*') ? 'done' : 'upcoming';
}

function groupStatus(statuses) {
    if (statuses.includes('live')) return 'live';
    if (statuses.every(s => s === 'upcoming')) return 'upcoming';
    if (statuses.every(s => s === 'done')) return 'done';
    return 'partial';
}

/** Dans un groupe : la ronde en cours, sinon la dernière jouée, sinon la première */
function pickRoundInGroup(rounds, status) {
    return (rounds.find(r => status.get(r.id) === 'live')
         ?? rounds.filter(r => status.get(r.id) === 'done').at(-1)
         ?? rounds[0])?.id ?? null;
}

const statusMarker = st => st === 'live' ? '<span class="round-btn__dot"></span>'
                         : st === 'done' ? '<i class="fas fa-check round-btn__check"></i>' : '';

function formatRoundDay(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return '';
    if (d.toDateString() === new Date().toDateString()) return d.toLocaleTimeString(roundLocale(), { hour: '2-digit', minute: '2-digit' });
    return d.toLocaleDateString(roundLocale(), { weekday: 'short', day: 'numeric' });
}

function renderRounds(data) {
    const roundsEl = document.getElementById('tournamentRounds');
    const rounds = data.rounds.filter(r => r.startAt);
    const status = new Map(rounds.map(r => [r.id, roundStatus(r, data.games)]));
    const groups = new Map();
    rounds.forEach(r => {
        const k = roundGroupKey(r);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(r);
    });
    const grouped = groups.size > 1;
    const active = rounds.find(r => r.id === activeRoundId);
    const activeKey = active ? roundGroupKey(active) : [...groups.keys()][0];
    const select = id => {
        activeRoundId = id;
        roundPinned = true;
        renderRounds(data);
        renderGames(data.games, id);
    };

    roundsEl.innerHTML = '';
    if (grouped) {
        const bar = document.createElement('div');
        bar.className = 'round-groups';
        groups.forEach((rs, key) => {
            const st = groupStatus(rs.map(r => status.get(r.id)));
            const first = roundStartedAt(rs[0], data.games) ?? rs[0].startAt;
            const btn = document.createElement('button');
            btn.className = `round-btn round-btn--group is-${st}` + (key === activeKey ? ' is-active' : '');
            btn.innerHTML = `${statusMarker(st)}<span class="round-btn__name">R${key}</span>`
                          + `<span class="round-btn__time">${formatRoundDay(first)}</span>`;
            const done = rs.filter(r => status.get(r.id) === 'done').length;
            btn.title = `Match ${key} · ${rs.length} rondes, ${done} jouée${done > 1 ? 's' : ''}`
                      + (st === 'live' ? ' · en cours' : '');
            btn.addEventListener('click', () => select(pickRoundInGroup(rs, status)));
            bar.appendChild(btn);
        });
        roundsEl.appendChild(bar);
    }

    const list = document.createElement('div');
    list.className = 'round-list';
    (groups.get(activeKey) || []).forEach(r => {
        const st = status.get(r.id);
        const btn = document.createElement('button');
        btn.className = `round-btn is-${st}` + (r.id === activeRoundId ? ' is-active' : '');
        btn.innerHTML = `${statusMarker(st)}<span class="round-btn__name">${grouped ? roundShortName(r) : 'R' + r.slug}</span>`
                      + `<span class="round-btn__time">${roundTimeLabel(r, data.games)}</span>`;
        btn.title = roundTooltip(r, data.games);
        btn.dataset.roundId = r.id;
        btn.addEventListener('click', () => select(r.id));
        list.appendChild(btn);
    });
    roundsEl.appendChild(list);
}

// ── Rafraîchissement automatique de la salle (quand on ne suit pas de partie, pollGame s'en charge sinon) ──
const tournamentPageVisible = () => document.visibilityState === 'visible'
    && (document.getElementById('page-tournament')?.getClientRects().length ?? 0) > 0;

let roomRefreshBusy = false;
async function refreshRoomT() {
    if (roomRefreshBusy || stateT.polling || !tournamentData || !stateT.tournamentSlug || !tournamentPageVisible()) return;
    roomRefreshBusy = true;
    const slug = stateT.tournamentSlug;
    try {
        const r = await fetch(`${PROXY_BASE_T}/proxy/chess-event/${slug}`);
        if (r.ok) {
            const data = await r.json();
            if (slug === stateT.tournamentSlug && !stateT.polling) renderTournament(data, { refresh: true });
        }
    } catch { /* nouvel essai au prochain tour */ }
    roomRefreshBusy = false;
}

// ── Étapes : liste des événements repliée une fois le choix fait, colonne masquée pendant le suivi ──
function setEventStepT(name) {
    const summary = document.getElementById('tEventSummary');
    if (!summary) return;
    document.getElementById('tEventName').textContent = name;
    document.getElementById('tEventName').title = name;
    summary.style.display = 'flex';
    toggleEventPickerT(false);
}

function toggleEventPickerT(open) {
    const picker = document.getElementById('tEventPicker');
    if (!picker) return;
    picker.style.display = open ? '' : 'none';
    const btn = document.getElementById('btnChangeEvent');
    if (btn) btn.textContent = open ? 'Fermer' : 'Changer';
}

function setFollowLayoutT(following) {
    const grid = document.querySelector('#page-tournament .live-content');
    if (!grid) return;
    grid.classList.toggle('t-following', following);
    grid.classList.remove('t-list-open');
    updateListToggleT();
    updateSimBtnT();
    stateT.board?.resize();
}

// ── Mode simulé (comme sur chess.com) : on fige la partie et on joue une suite de coups ──
// Rien ne part : ni Phantom (il continue de suivre le direct), ni pronostic. « Revenir au direct » en un clic.
const simT = { active: false, base: null, line: [], idx: 0, liveMoves: 0 };
window.simT = simT;
const trS = (k, p, f) => window.tt ? window.tt('ui.tour.' + k, p, f) : f;
const escS = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function simFenT() { return simT.idx ? simT.line[simT.idx - 1].fen : simT.base; }
function simCanDragT(piece) { return simT.active && piece?.[0] === (simFenT().split(' ')[1] === 'b' ? 'b' : 'w'); }
window.simCanDragT = simCanDragT;
function updateSimBtnT() {
    const b = document.getElementById('btnSimT');
    if (!b) return;
    b.hidden = !(stateT.currentGame || reviewT.game);
    b.setAttribute('aria-pressed', String(simT.active));
    b.classList.toggle('is-on', simT.active);
}
function startSimT() {
    if (simT.active || !stateT.board || !(stateT.currentGame || reviewT.game)) return;
    setReviewPlayingT(false);
    Object.assign(simT, { active: true, base: stateT.chess.fen(), line: [], idx: 0, liveMoves: 0 });
    document.getElementById('tReview')?.classList.add('is-sim-hidden');
    document.querySelector('#page-tournament .t-boardcol')?.classList.add('is-sim');
    stateT.annotations?.setHover?.(null);
    renderSimT();
    updateSimBtnT();
}
/** restore : remettre l'échiquier sur la partie (direct ou revue) */
function exitSimT(restore = true) {
    if (!simT.active) return;
    simT.active = false;
    document.getElementById('tReview')?.classList.remove('is-sim-hidden');
    document.querySelector('#page-tournament .t-boardcol')?.classList.remove('is-sim');
    const el = document.getElementById('tSim');
    if (el) el.hidden = true;
    updateSimBtnT();
    if (!restore) return;
    if (reviewT.game) { showReviewStepT(reviewT.idx); return; }
    setBoardPositionT(stateT.chess.fen());
    document.querySelectorAll('.highlight-last-move-live').forEach(e => e.classList.remove('highlight-last-move-live'));
    if (stateT.lastMove) paintLastMoveT(...stateT.lastMove);
}
// ========== SONS DE L'ÉCHIQUIER ==========
// Mêmes fichiers et même volume que la régie 24/24 (h24Volume / h24Muted)
const SOUNDS_T = { move: 'mp3/move.mp3', capture: 'mp3/take.mp3', check: 'mp3/check.mp3', end: 'mp3/end.wav' };
function getVolT() {
    let volume = 0.6, muted = false;
    try {
        muted = localStorage.getItem('h24Muted') === '1';
        const v = parseFloat(localStorage.getItem('h24Volume'));
        if (Number.isFinite(v)) volume = Math.max(0, Math.min(1, v));
    } catch {}
    return { volume, muted };
}
/** Règle le volume (partagé avec la régie 24/24, qui est prévenue par cgVolume) */
function setVolT(volume, muted) {
    try { localStorage.setItem('h24Volume', String(Math.max(0, Math.min(1, volume)))); localStorage.setItem('h24Muted', muted ? '1' : '0'); } catch {}
    window.dispatchEvent(new Event('cgVolume'));
}
function renderVolT() {
    const { volume, muted } = getVolT();
    const vol = muted ? 0 : volume;
    const range = document.getElementById('tVolRangeT');
    if (range) {
        range.value = String(Math.round(vol * 100));
        range.style.setProperty('--v', `${Math.round(vol * 100)}%`);
        range.title = `${window.tt?.('ui.volume') || 'Volume'} ${Math.round(vol * 100)} %`;
    }
    const btn = document.querySelector('[data-tvol-mute]');
    btn?.classList.toggle('is-muted', !vol);
    const icon = btn?.querySelector('i');
    if (icon) icon.className = `fas fa-volume-${!vol ? 'mute' : vol < 0.4 ? 'down' : 'up'}`;
}
document.addEventListener('click', e => {
    if (!e.target.closest?.('[data-tvol-mute]')) return;
    const { volume, muted } = getVolT();
    setVolT(muted && !volume ? 0.6 : volume, !muted);
});
document.addEventListener('input', e => {
    if (e.target?.id !== 'tVolRangeT') return;
    const v = Number(e.target.value);
    setVolT(v / 100, v === 0);
});
window.addEventListener('cgVolume', renderVolT);
window.addEventListener('languageChanged', renderVolT);
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', renderVolT); else renderVolT();

function playSoundT(kind) {
    const { volume, muted } = getVolT();
    const vol = muted ? 0 : volume;
    if (!vol || !SOUNDS_T[kind]) return;
    try {
        const a = new Audio(SOUNDS_T[kind]);
        a.volume = vol * (kind === 'end' ? 0.6 : 0.8);
        a.play().catch(() => {});   // pas encore de clic sur la page : le navigateur refuse
    } catch {}
}
/** Son du coup qui mène de prevFEN à fen (fin de partie, échec, prise ou coup simple) */
function moveSoundT(prevFEN, fen) {
    try {
        const ch = new Chess(fen);
        const count = f => String(f).split(' ')[0].replace(/[^a-zA-Z]/g, '').length;
        const kind = ch.in_check() ? 'check' : count(fen) < count(prevFEN) ? 'capture' : 'move';
        const { volume, muted } = getVolT();
        if (window.SoundKit?.play(kind, muted ? 0 : volume * 0.8, { mate: ch.in_checkmate() })) return;
        playSoundT(kind);
    } catch {}
}

function simMoveT(from, to) {
    if (from === to) return 'snapback';
    const ch = new Chess(simFenT());
    let m = null;
    try { m = ch.move({ from, to, promotion: 'q' }); } catch { m = null; }
    if (!m) return 'snapback';
    simT.line = simT.line.slice(0, simT.idx).concat({ fen: ch.fen(), san: m.san, from: m.from, to: m.to });
    simT.idx++;
    playSoundT(ch.in_check() ? 'check' : m.captured ? 'capture' : 'move');
    paintLastMoveT(m.from, m.to);
    renderSimT();
    return undefined;
}
function simGoT(i) {
    if (!simT.active) return;
    simT.idx = Math.max(0, Math.min(simT.line.length, i));
    setBoardPositionT(simFenT());
    document.querySelectorAll('.highlight-last-move-live').forEach(e => e.classList.remove('highlight-last-move-live'));
    const mv = simT.line[simT.idx - 1];
    if (mv) paintLastMoveT(mv.from, mv.to);
    renderSimT();
}
function renderSimT() {
    let el = document.getElementById('tSim');
    if (!simT.active) { if (el) el.hidden = true; return; }
    if (!el) {
        el = document.createElement('div');
        el.id = 'tSim';
        el.className = 't-sim';
        const after = document.querySelector('#page-tournament .t-boardcol');
        after?.insertAdjacentElement('afterend', el);
        el.addEventListener('click', e => {
            const b = e.target.closest('[data-sim]');
            if (!b || b.disabled) return;
            const a = b.dataset.sim;
            if (a === 'live') exitSimT();
            else if (a === 'first') simGoT(0);
            else if (a === 'prev') simGoT(simT.idx - 1);
            else if (a === 'next') simGoT(simT.idx + 1);
            else if (a === 'last') simGoT(simT.line.length);
            else if (a === 'reset') { simT.line = []; simGoT(0); }
            else if (a.startsWith('go')) simGoT(+a.slice(2));
        });
    }
    el.hidden = false;
    const local = san => (window.Notation?.local ? window.Notation.local(san) : san);
    const [, turn, , , , full] = String(simT.base).split(' ');
    let num = +full || 1, black = turn === 'b';
    const chips = simT.line.map((m, i) => {
        const pre = !black ? `<span class="t-sim__num">${num}.</span>` : i === 0 ? `<span class="t-sim__num">${num}…</span>` : '';
        const html = `${pre}<button type="button" data-sim="go${i + 1}" class="t-sim__mv${simT.idx === i + 1 ? ' is-on' : ''}">${escS(local(m.san))}</button>`;
        if (black) num++;
        black = !black;
        return html;
    }).join('');
    const n = simT.line.length;
    const back = reviewT.game ? trS('simBackReview', null, 'Revenir à la revue') : trS('simBackLive', null, 'Revenir au direct');
    el.innerHTML = `
        <div class="t-sim__head">
            <span class="t-sim__badge"><i class="fas fa-flask"></i> ${escS(trS('simBadge', null, 'Simulation'))}</span>
            <span class="t-sim__note">${escS(trS('simNote', null, 'Partie figée · le Phantom et les pronostics ne suivent pas'))}</span>
            <button type="button" class="t-sim__live" data-sim="live">${reviewT.game ? '<i class="fas fa-rotate-left"></i>' : '<span class="tg-live-dot"></span>'} ${escS(back)}${simT.liveMoves && !reviewT.game ? ` <b>${escS(trS('simNewMoves', { n: simT.liveMoves }, '+{n} coup(s)').replace('{n}', simT.liveMoves))}</b>` : ''}</button>
        </div>
        <div class="t-sim__nav">
            <button type="button" data-sim="first" ${simT.idx ? '' : 'disabled'} title="${escS(trS('simStart', null, 'Position de départ'))}"><i class="fas fa-fast-backward"></i></button>
            <button type="button" data-sim="prev" ${simT.idx ? '' : 'disabled'}><i class="fas fa-step-backward"></i></button>
            <div class="t-sim__line">${n ? chips : `<span class="t-sim__empty">${escS(trS('simEmpty', null, 'Fais glisser une pièce pour jouer un coup, pour les deux camps.'))}</span>`}</div>
            <button type="button" data-sim="next" ${simT.idx < n ? '' : 'disabled'}><i class="fas fa-step-forward"></i></button>
            <button type="button" data-sim="last" ${simT.idx < n ? '' : 'disabled'}><i class="fas fa-fast-forward"></i></button>
            <button type="button" data-sim="reset" ${n ? '' : 'disabled'} title="${escS(trS('simReset', null, 'Effacer la suite'))}"><i class="fas fa-eraser"></i></button>
        </div>`;
    el.querySelector('.t-sim__mv.is-on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
document.addEventListener('keydown', e => {
    if (!simT.active || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
    if (!document.getElementById('page-tournament')?.getClientRects().length) return;
    if (e.key === 'Escape') { e.preventDefault(); exitSimT(); return; }
    const d = { ArrowLeft: simT.idx - 1, ArrowRight: simT.idx + 1, Home: 0, End: simT.line.length }[e.key];
    if (d === undefined) return;
    e.preventDefault();
    simGoT(d);
});
document.addEventListener('click', e => {
    if (!e.target.closest?.('#btnSimT')) return;
    simT.active ? exitSimT() : startSimT();
});
window.addEventListener('languageChanged', () => renderSimT());

// ── Revue d'une partie terminée ──
const reviewT = { game: null, fens: [], moves: [], idx: 0 };

async function startReviewT(g, wName, bName) {
    const token = {};
    startReviewT.token = token;
    logT(`Revue de ${wName} – ${bName} : chargement des coups…`, 'info');
    let moves;
    try {
        moves = await fetchGameMovesT(g);
    } catch (err) {
        if (startReviewT.token === token) logT(`Revue impossible : ${err.message}`, 'error');
        return;
    }
    if (startReviewT.token !== token) return;

    exitSimT(false);
    stopGamePolling();
    const info = [];
    const fens = replayFensT(moves, g.currentFEN, info);
    Object.assign(reviewT, { game: g, fens, moves: info, idx: fens.length - 1 });
    updateUrlT();

    document.getElementById('playerWhiteT').textContent = wName;
    document.getElementById('ratingWhiteT').textContent = g.whiteElo || '';
    document.getElementById('playerBlackT').textContent = bName;
    document.getElementById('ratingBlackT').textContent = g.blackElo || '';
    updateScoresT(g);
    document.getElementById('clockWhiteT').textContent = '—';
    document.getElementById('clockBlackT').textContent = '—';
    const status = document.getElementById('statusTextT');
    if (status) status.textContent = `Revue · ${g.result}`;

    document.getElementById('tReview').style.display = '';
    const slider = document.getElementById('tRevSlider');
    slider.max = fens.length - 1;
    setFollowLayoutT(true);
    if (tournamentData) renderGames(tournamentData.games, activeRoundId); // ligne de la partie en évidence
    logT(`Revue : ${fens.length - 1} coups, résultat ${g.result}. Flèches ← → pour naviguer`, 'ok');
    showReviewStepT(reviewT.idx);
}

function reviewMoveLabelT(i) {
    const n = reviewT.fens.length - 1;
    if (i === 0) return window.tt('ui.tour.start', { n });
    const mv = reviewT.moves[i - 1];
    if (!mv) return window.tt('ui.tour.final', { i, n });
    return `${Math.ceil(i / 2)}${i % 2 ? '.' : '…'} ${mv.san} · ${i}/${n}`;
}

async function showReviewStepT(i, fromPlayer = false) {
    if (!reviewT.game) return;
    if (!fromPlayer) setReviewPlayingT(false); // une navigation manuelle met la lecture en pause
    i = Math.max(0, Math.min(reviewT.fens.length - 1, i));
    reviewT.idx = i;
    const fen = reviewT.fens[i];
    stateT.chess.load(fen);
    stateT.board.position(fen, false);
    document.querySelectorAll('.highlight-last-move-live')
        .forEach(el => el.classList.remove('highlight-last-move-live'));
    const mv = reviewT.moves[i - 1];
    if (mv) highlightLastMoveT(mv.from, mv.to);
    updateTurnIndicatorT();
    document.getElementById('fenDisplayT').textContent = `FEN : ${fen}`;
    document.getElementById('tRevMove').textContent = reviewMoveLabelT(i);
    document.getElementById('tRevSlider').value = i;
    const last = reviewT.fens.length - 1;
    document.getElementById('tRevFirst').disabled = document.getElementById('tRevPrev').disabled = i === 0;
    document.getElementById('tRevLast').disabled = document.getElementById('tRevNext').disabled = i === last;
    if (document.getElementById('tRevPhantom')?.checked && window.phantomChessboard?.isConnected) {
        await PhantomOwner.sync('tournament', fen);
    }
}

// Lecture automatique : un coup, puis (si le Phantom suit) attendre qu'il ait fini, puis la pause choisie
const REVIEW_MIN_STEP_MS = 500; // rythme minimal à l'écran avec une pause de 0 s
function setReviewPlayingT(on) {
    const play = document.getElementById('tRevPlay');
    if (!on) {
        reviewT.playToken = null;
        if (play) { play.innerHTML = '<i class="fas fa-play"></i>'; play.classList.remove('is-playing'); }
        return;
    }
    if (!reviewT.game) return;
    if (reviewT.idx >= reviewT.fens.length - 1) showReviewStepT(0); // en fin de partie : on repart du début
    const token = {};
    reviewT.playToken = token;
    if (play) { play.innerHTML = '<i class="fas fa-pause"></i>'; play.classList.add('is-playing'); }
    (async () => {
        const wait = ms => new Promise(r => setTimeout(r, ms));
        while (reviewT.playToken === token && reviewT.game && reviewT.idx < reviewT.fens.length - 1) {
            const started = Date.now();
            const delay = (+document.getElementById('tRevDelay')?.value || 0) * 1000;
            const phantom = window.phantomChessboard;
            if (document.getElementById('tRevPhantom')?.checked && phantom?.isConnected) {
                while (reviewT.playToken === token && phantom.isConnected && phantom.isBusy?.()) await wait(150);
            }
            await wait(Math.max(delay, REVIEW_MIN_STEP_MS - (Date.now() - started)));
            if (reviewT.playToken !== token || !reviewT.game) return;
            await showReviewStepT(reviewT.idx + 1, true);
        }
        if (reviewT.playToken === token) setReviewPlayingT(false);
    })();
}

function endReviewT(restoreLayout = true) {
    exitSimT(false);
    startReviewT.token = null;
    setReviewPlayingT(false);
    if (!reviewT.game) return;
    reviewT.game = null;
    updateUrlT();
    document.getElementById('tReview').style.display = 'none';
    if (!stateT.currentGame) setStatusT('idle', 'En attente');
    if (restoreLayout) setFollowLayoutT(false);
    if (tournamentData) renderGames(tournamentData.games, activeRoundId);
}


/**
 * Position sur l'échiquier : animée seulement pour un coup simple (4 cases au plus, roque compris).
 * Un saut de plusieurs coups (nouvelle partie, rattrapage) s'affiche d'un coup : chessboard.js
 * ferait glisser des pièces au hasard d'une case à l'autre.
 */
function setBoardPositionT(fen) {
    if (!stateT.board || !fen) return;
    const before = stateT.board.position();
    const after = Chessboard.fenToObj(String(fen).split(' ')[0]) || {};
    let changed = 0;
    for (const sq of new Set([...Object.keys(before), ...Object.keys(after)])) if (before[sq] !== after[sq]) changed++;
    stateT.board.position(fen, changed > 0 && changed <= 4);
}

function updateListToggleT() {
    const grid = document.querySelector('#page-tournament .live-content');
    const btn = document.getElementById('btnToggleListT');
    if (!grid || !btn) return;
    btn.style.display = grid.classList.contains('t-following') ? '' : 'none';
    btn.innerHTML = grid.classList.contains('t-list-open')
        ? '<i class="fas fa-chevron-left"></i> Masquer'
        : '<i class="fas fa-list"></i> Parties';
    btn.title = grid.classList.contains('t-list-open') ? 'Masquer la liste' : 'Parties du tournoi';
}

function renderGames(games, roundId) {
    const el = document.getElementById('tournamentGames');
    bindPreviewT();
    const filtered = games
        .filter(g => g.roundId === roundId)
        .sort((a, b) => (isLiveGame(a) ? 0 : 1) - (isLiveGame(b) ? 0 : 1) || a.board - b.board);

    if (filtered.length === 0) {
        el.innerHTML = '<div style="font-size:0.75rem;color:var(--text-muted,#55556a);">Aucune partie</div>';
        return;
    }

    el.innerHTML = '';
    const now = Date.now();

    filtered.forEach(g => {
        const isLive = isLiveGame(g);
        const elapsed = g.startAt ? Math.floor((now - new Date(g.startAt)) / 1000) : null;
        const wTitle = g.whiteTitle ? `<span class="player-title">${g.whiteTitle}</span> ` : '';
        const bTitle = g.blackTitle ? `<span class="player-title">${g.blackTitle}</span> ` : '';
        const wName = g.white?.preferredShortName?.trim() || g.slug.split('-')[0];
        const bName = g.black?.preferredShortName?.trim() || g.slug.split('-')[1];

        const row = document.createElement('div');
        const reviewable = !isLive && g.result !== '*';
        row.className = 'tournament-game-row' + (isLive ? ' is-live' : ' is-finished')
                      + (reviewable ? ' is-reviewable' : '')
                      + (reviewable && reviewT.game && gameKey(reviewT.game) === gameKey(g) ? ' is-reviewing' : '');
        row.dataset.gameKey = gameKey(g);
        previewGames.set(gameKey(g), { fen: g.currentFEN, title: `${wName} – ${bName}` });
        row.innerHTML = `
            <div class="tg-players">
                <span class="tg-white">${wTitle}${wName} <span class="tg-elo">${g.whiteElo ?? ''}</span></span>
                <span class="tg-sep">vs</span>
                <span class="tg-black">${bTitle}${bName} <span class="tg-elo">${g.blackElo ?? ''}</span></span>
            </div>
            <div class="tg-meta">
                ${isLive
                    ? `<span class="tg-live-dot"></span><span class="tg-elapsed">${elapsed !== null ? formatElapsed(elapsed) : '—'}</span>`
                    : `<span class="tg-result">${g.result === '*' ? window.tt('ui.tour.upcoming') : g.result}</span>`
                }
            </div>`;

        if (isLive && g.currentFEN) {
            row.style.cursor = 'pointer';
            row.addEventListener('click', async () => {
                hidePreviewT();
                const choice = await confirmFollowT(g, wName, bName);
                if (!choice) return;
                if (window.phantomChessboard?.isConnected) PhantomOwner.claim('tournament');
                // L'état interne doit suivre l'échiquier affiché : c'est lui que Synchroniser envoie au Phantom
                stateT.chess.load(g.currentFEN);
                setBoardPositionT(g.currentFEN);
                updateTurnIndicatorT();
                document.getElementById('fenDisplayT').textContent = `FEN : ${g.currentFEN ?? '—'}`;
                document.getElementById('playerWhiteT').textContent = wName;
                document.getElementById('ratingWhiteT').textContent = g.whiteElo || '';
                document.getElementById('playerBlackT').textContent = bName;
                document.getElementById('ratingBlackT').textContent = g.blackElo || '';
    updateScoresT(g);
                logT(`${wName} vs ${bName} — suivi démarré`, 'ok');
                startGamePolling(g);
                // Après le démarrage (qui annule un éventuel replay précédent), avant le premier poll
                if (choice.replay) runPhantomReplayT(g, choice.replay, choice.delay);
            });
        } else if (reviewable) {
            row.title = 'Revoir la partie coup par coup';
            row.addEventListener('click', () => {
                hidePreviewT();
                startReviewT(g, wName, bName);
            });
        }

        el.appendChild(row);
    });
}

// Traduction si le module i18n est chargé, sinon le texte français
const trT = (key, fallback) => {
    const v = window.i18n?.t?.(key);
    return v && v !== key ? v : fallback;
};

// ── Aperçu de la position au survol d'une partie ──
const previewGames = new Map(); // clé -> { fen, title }, remis à jour à chaque actualisation de la liste
const gameKey = g => String(g.id ?? g.slug);
const PIECE_IMG = p => window.pieceUrl(p);

/** Petit échiquier statique (blancs en bas) à partir d'un FEN */
function miniBoardHTML(fen) {
    const rows = String(fen || '').split(' ')[0].split('/');
    if (rows.length !== 8) return '';
    let html = '';
    rows.forEach((row, r) => {
        let c = 0;
        for (const ch of row) {
            if (/\d/.test(ch)) {
                for (let k = 0; k < +ch; k++, c++) html += `<div class="mini-board__sq ${(r + c) % 2 ? 'is-dark' : ''}"></div>`;
            } else {
                const piece = (ch === ch.toUpperCase() ? 'w' : 'b') + ch.toUpperCase();
                html += `<div class="mini-board__sq ${(r + c) % 2 ? 'is-dark' : ''}"><img src="${PIECE_IMG(piece)}" alt=""></div>`;
                c++;
            }
        }
    });
    return `<div class="mini-board">${html}</div>`;
}

function previewEl() {
    let el = document.getElementById('tgPreview');
    if (!el) {
        el = document.createElement('div');
        el.id = 'tgPreview';
        el.className = 'tg-preview';
        document.body.appendChild(el);
    }
    return el;
}

function hidePreviewT() {
    document.getElementById('tgPreview')?.classList.remove('is-visible');
}

function showPreviewT(row) {
    const info = previewGames.get(row.dataset.gameKey);
    if (!info?.fen) return hidePreviewT();
    const el = previewEl();
    if (el.dataset.fen !== info.fen) {
        el.innerHTML = `<div class="tg-preview__title">${info.title}</div>${miniBoardHTML(info.fen)}`;
        el.dataset.fen = info.fen;
    }
    // À gauche de la liste (colonne de droite), sinon en dessous de la ligne
    const r = row.getBoundingClientRect();
    const w = el.offsetWidth || 220, h = el.offsetHeight || 240;
    let left = r.left - w - 12, top = r.top + r.height / 2 - h / 2;
    if (left < 8) { left = Math.min(r.left, window.innerWidth - w - 8); top = r.bottom + 8; }
    el.style.left = `${Math.max(8, left)}px`;
    el.style.top  = `${Math.max(8, Math.min(top, window.innerHeight - h - 8))}px`;
    el.classList.add('is-visible');
}

// Délégation : la liste est reconstruite toutes les 5 s pendant le suivi
function bindPreviewT() {
    const list = document.getElementById('tournamentGames');
    if (!list || list.dataset.previewBound) return;
    list.dataset.previewBound = '1';
    if (window.matchMedia?.('(hover: none)').matches) return; // tactile : pas de survol
    list.addEventListener('mousemove', (e) => {
        const row = e.target.closest('.tournament-game-row');
        row ? showPreviewT(row) : hidePreviewT();
    });
    list.addEventListener('mouseleave', hidePreviewT);
}

// ── Rejouer le début : coups de la partie depuis chess.com ──
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

async function fetchGameMovesT(g) {
    const room = tournamentData?.room?.slug || stateT.tournamentSlug;
    const round = tournamentData?.rounds?.find(r => r.id === g.roundId)?.slug;
    if (!room || !round || !g.slug) throw new Error('ronde introuvable');
    const r = await fetch(`${PROXY_BASE_T}/proxy/chess-event-game/${[room, round, g.slug].map(encodeURIComponent).join('/')}`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    if (g.id != null && data.id != null && data.id !== g.id) throw new Error('autre partie');
    return data.moves || [];
}

/** Positions successives depuis le départ ; `cbn` = "e2e4_e4" (coordonnées_SAN) */
function replayFensT(moves, currentFEN, info = []) {
    const chess = new Chess();
    const fens = [START_FEN];
    for (const cbn of moves) {
        const [uci = '', san = ''] = String(cbn).split('_');
        let mv = null;
        try { mv = chess.move(san); } catch { mv = null; }
        if (!mv) {
            const promo = uci[4] || (san.match(/=([QRBN])/)?.[1] || '').toLowerCase() || undefined;
            try { mv = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: promo }); } catch { mv = null; }
        }
        if (!mv) break; // coup illisible : on termine par la position actuelle
        fens.push(chess.fen());
        info.push({ san: mv.san, from: mv.from, to: mv.to });
    }
    const board = f => String(f || '').split(' ')[0];
    if (currentFEN && board(fens.at(-1)) !== board(currentFEN)) { fens.push(currentFEN); info.push(null); }
    return fens;
}

// ── Confirmation avant d'envoyer une partie sur le Phantom ──
// Résout { replay: null } (position actuelle), { replay: [fen…] } (rejouer le début) ou false (annulé)
// force : poser le choix même si le Phantom ne bougerait pas encore ; fen : position actuelle connue
function confirmFollowT(g, wName, bName, { force = false, fen = g.currentFEN } = {}) {
    const modal = document.getElementById('modal-tournament-follow');
    const phantomWillMove = window.phantomChessboard?.isConnected;
    if (!modal || (!phantomWillMove && !force)) return Promise.resolve({ replay: null });

    document.getElementById('tfTitle').textContent = `${wName} – ${bName}`;
    // Le Phantom suit déjà autre chose (partie Nouveau, régie 24/24) : on prévient avant de tout remettre en place
    const conflict = document.getElementById('tfConflict');
    if (conflict) {
        const other = PhantomOwner.conflictWith('tournament');
        conflict.hidden = !other;
        conflict.textContent = other ? trT('phantomOwner.followWarn', 'Attention : le Phantom suit actuellement « {cur} ». En continuant, il sera entièrement remis à cette partie.').replace('{cur}', other) : '';
    }
    document.getElementById('tfBoard').innerHTML = miniBoardHTML(fen);
    modal.classList.add('is-active');

    // Coups chargés pendant que la fenêtre est ouverte
    const replayBtn = document.getElementById('tfReplay');
    const replayLabel = document.getElementById('tfReplayLabel');
    let replayFens = null;
    replayBtn.disabled = true;
    replayLabel.textContent = trT('tournamentFollow.loading', 'Chargement des coups…');
    const token = {};
    confirmFollowT.token = token;
    fetchGameMovesT(g).then(moves => {
        if (confirmFollowT.token !== token) return;
        replayFens = replayFensT(moves, fen);
        const n = replayFens.length - 1;
        replayLabel.textContent = trT('tournamentFollow.replay', 'Rejouer depuis le début') + ` (${n})`;
        replayBtn.disabled = n < 1;
    }).catch(err => {
        if (confirmFollowT.token !== token) return;
        replayLabel.textContent = trT('tournamentFollow.replayUnavailable', 'Coups indisponibles');
        logT(`Coups de la partie indisponibles : ${err.message}`, 'warn');
    });

    return new Promise(resolve => {
        const ok = document.getElementById('tfConfirm');
        const done = (value) => {
            confirmFollowT.token = null;
            modal.classList.remove('is-active');
            ok.removeEventListener('click', onOk);
            replayBtn.removeEventListener('click', onReplay);
            observer.disconnect();
            resolve(value);
        };
        const onOk = () => done({ replay: null });
        const onReplay = () => replayFens && done({ replay: replayFens, delay: +document.getElementById('tfDelay')?.value || 0 });
        ok.addEventListener('click', onOk);
        replayBtn.addEventListener('click', onReplay);
        // Fermée autrement (croix, Annuler, clic à côté) : on ne suit pas la partie
        const observer = new MutationObserver(() => {
            if (!modal.classList.contains('is-active')) done(false);
        });
        observer.observe(modal, { attributes: true, attributeFilter: ['class'] });
    });
}

// Partie déjà suivie quand le Phantom arrive (connexion, sync auto réactivée) :
// on propose le même choix qu'au clic — position actuelle ou rejouer le début
async function placePhantomOnFollowedT() {
    const g = stateT.currentGame;
    if (!g || stateT.choosingPhantom) return;
    stateT.choosingPhantom = true;
    let choice;
    try {
        choice = await confirmFollowT(g,
            document.getElementById('playerWhiteT').textContent,
            document.getElementById('playerBlackT').textContent,
            { force: true, fen: stateT.chess.fen() });
    } finally {
        stateT.choosingPhantom = false;
    }
    if (stateT.currentGame !== g || !window.phantomChessboard?.isConnected) return;
    if (!choice) { logT('Phantom : position non envoyée (bouton Synchroniser pour la poser)', 'warn'); return; }
    PhantomOwner.claim('tournament');
    if (choice.replay) { runPhantomReplayT(g, choice.replay, choice.delay); return; }
    // Position la plus récente (des coups ont pu être joués pendant le choix)
    const sent = await PhantomOwner.sync('tournament', stateT.chess.fen());
    logT(sent === false ? 'Phantom non actif : synchronisation ignorée' : 'Phantom synchronisé', sent === false ? 'warn' : 'ok');
}

// Rejouer la partie sur le Phantom : un coup à la fois, en attendant qu'il ait fini, puis la pause choisie.
// Une fois au bout, on rattrape les coups joués en direct entre-temps, puis le suivi normal reprend.
const sameBoardT = (a, b) => String(a || '').split(' ')[0] === String(b || '').split(' ')[0];
async function runPhantomReplayT(g, fens, delayS = 0) {
    const token = {};
    stateT.phantomReplay = token;
    const phantom = window.phantomChessboard;
    const alive = () => stateT.phantomReplay === token && stateT.currentGame?.id === g.id && phantom?.isConnected;
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const idle = async () => {
        await wait(200);
        while (alive() && phantom.isBusy?.()) await wait(150);
    };
    logT(`Phantom : remise à zéro puis ${fens.length - 1} coups rejoués un par un${delayS ? ` (pause ${delayS} s)` : ''}`, 'info');
    let i = 0;
    try {
        for (;;) {
            for (; i < fens.length; i++) {
                if (!alive()) return;
                if (i > 0 && delayS) await wait(delayS * 1000);
                if (!alive()) return;
                if (await PhantomOwner.sync('tournament', fens[i]) === false) return;
                await idle();
                const n = fens.length - 1;
                if (i > 0 && (i % 10 === 0 || i === n)) logT(`Phantom : coup ${i}/${n} rejoué`, 'info');
            }
            if (!alive()) return;
            // Coups joués en direct pendant le replay : on les rejoue aussi, un par un
            const live = stateT.chess.fen();
            if (sameBoardT(fens.at(-1), live)) break;
            let more = null;
            try {
                more = replayFensT(await fetchGameMovesT(g), live);
            } catch { /* coups indisponibles : on pose directement la position */ }
            if (!alive()) return;
            const prefixOk = more && more.length > fens.length && sameBoardT(more[fens.length - 1], fens.at(-1));
            if (!prefixOk) { await PhantomOwner.sync('tournament', live); await idle(); break; }
            logT(`Phantom : rattrapage de ${more.length - fens.length} coup(s) joué(s) entre-temps`, 'info');
            fens = more;
        }
        if (alive()) {
            // Dernière vérification : un coup a pu tomber pendant le dernier déplacement
            if (!sameBoardT(fens.at(-1), stateT.chess.fen())) await PhantomOwner.sync('tournament', stateT.chess.fen());
            logT('Phantom à jour : suivi en direct', 'ok');
        }
    } finally {
        if (stateT.phantomReplay === token) stateT.phantomReplay = null;
    }
}

// Mode « Tournoi » pour le Phantom et l'entrée « Partie en cours » du menu
PhantomOwner.register('tournament', {
    pages: ['tournament'],
    active: () => !!(stateT.polling && stateT.currentGame && !stateT.ended) || !!(reviewT.game && document.getElementById('tRevPhantom')?.checked),
    label: () => {
        const w = document.getElementById('playerWhiteT')?.textContent.trim(), b = document.getElementById('playerBlackT')?.textContent.trim();
        const name = trT('nav.tournament', 'Tournoi');
        return w && b && w !== '—' ? `${name} : ${w} – ${b}` : name;
    },
    url: () => document.querySelector('.nav__link:not(#nav-game)[data-navigate^="/tournament"]')?.dataset.navigate || '/tournament',
});

// À la connexion du Phantom, c'est la partie suivie ici qu'il faut poser sur l'échiquier
window.phantomPositionProviders = window.phantomPositionProviders || {};
window.phantomPositionProviders.tournament = () => {
    if (stateT.currentGame) return () => placePhantomOnFollowedT();
    return reviewT.game && document.getElementById('tRevPhantom')?.checked ? stateT.chess.fen() : null;
};

async function startGamePolling(game) {
    exitSimT(false);
    stopGamePolling();
    stopClockT();  // ← reset
    stateT.currentGame = game;
    stateT.lastFEN = null;
    stateT.polling = true;
    setEndedT(false);
    endReviewT(false);
    setFollowLayoutT(true);
    updateUrlT();
    logT(`Suivi de ${game.white?.preferredShortName} vs ${game.black?.preferredShortName}`, 'info');
    setStatusT('polling', 'Connexion…');
    await pollGame();
}

function stopGamePolling() {
    exitSimT(false);
    stateT.phantomReplay = null;
    stateT.polling = false;
    clearTimeout(stateT.pollTimer);
    stopClockT();  // ← reset
    stateT.currentGame = null;
    setEndedT(false);
    setStatusT('idle', 'En attente');
    updateUrlT();
}

/** Bouton « Quitter » du menu : on lâche la partie suivie (ou revue) et on revient à la liste des matchs */
window.quitTournamentT = function () {
    stopGamePolling();
    endReviewT(false);
    setFollowLayoutT(false);
};

/** Partie suivie terminée : « Partie en cours » quitte le menu, la suite est proposée sous les pronostics */
function setEndedT(on) {
    stateT.ended = !!on;
    const next = document.getElementById('tNext');
    if (next) next.hidden = !stateT.ended;
}

async function pollGame() {
    if (!stateT.polling || !stateT.currentGame) return;
    const g = stateT.currentGame;
    try {
        const r = await fetch(`${PROXY_BASE_T}/proxy/chess-event/${stateT.tournamentSlug}`);
        if (!r.ok) {
            logT(`Suivi : chess.com a répondu HTTP ${r.status}, nouvel essai dans 5 s`, 'warn');
        } else {
            const data = await r.json();


            
            // Par id : en match, les mêmes joueurs ont plusieurs parties avec le même slug
            const updatedGame = data.games.find(game => g.id != null ? game.id === g.id : game.slug === g.slug);
            // Partie terminée (nulle par accord, abandon, temps…) : les pendules s'arrêtent, même sans nouveau coup
            const ended = !!(updatedGame?.result && updatedGame.result !== '*');
            if (updatedGame && stateT.currentGame === g) {
                setEndedT(ended);
                if (ended) {
                    setStatusT('ended', window.tt('ui.tour.ended', { result: updatedGame.result }));
                    if (stateT.clockInterval) stopClockT();
                } else setStatusT('live', 'En direct');
            }





            if (updatedGame?.currentFEN && updatedGame.currentFEN !== stateT.lastFEN) {
                const prevFEN = stateT.lastFEN;
                stateT.lastFEN = updatedGame.currentFEN;

                // Highlight : trouver le coup joué entre prevFEN et le nouveau FEN
                if (prevFEN) {
                    const prevObj = Chessboard.fenToObj(prevFEN);
                    const newObj  = Chessboard.fenToObj(updatedGame.currentFEN);
                    
                    // Cases qui ont disparu = "from", cases qui sont apparues = "to"
                    const disappeared = Object.keys(prevObj).filter(sq => !newObj[sq] || newObj[sq] !== prevObj[sq]);
                    const appeared    = Object.keys(newObj).filter(sq => !prevObj[sq] || newObj[sq] !== prevObj[sq]);
                    
                    // Le "to" est la case qui a reçu une pièce (appeared), le "from" celle qui s'est vidée
                    const toSq   = appeared.find(sq => !prevObj[sq]);
                    const fromSq = disappeared.find(sq => !newObj[sq]);
                    
                    if (fromSq && toSq) highlightLastMoveT(fromSq, toSq);
                }

                stateT.chess.load(updatedGame.currentFEN);
                if (simT.active) { simT.liveMoves++; renderSimT(); } else {
                    setBoardPositionT(updatedGame.currentFEN);
                    // Son du coup (pas au chargement de la partie, ni pendant une simulation)
                    if (prevFEN && stateT.currentGame === g) moveSoundT(prevFEN, updatedGame.currentFEN);
                }
                updateTurnIndicatorT();

                // Chrono — resync depuis les données Chess.com si dispo, sinon simulation
                if (updatedGame.whiteClock != null) {
                    if (ended) {
                        // Temps finaux, figés
                        stateT.clockWhite = updatedGame.whiteClock;
                        stateT.clockBlack = updatedGame.blackClock;
                        renderClocksT();
                    } else startClockT(updatedGame.whiteClock, updatedGame.blackClock);
                }

                // Phantom
                if (window.phantomChessboard?.isConnected
                    && !stateT.choosingPhantom && !stateT.phantomReplay) {
                    const sent = await PhantomOwner.sync('tournament', updatedGame.currentFEN);
                    logT(sent === false ? 'Phantom non synchronisé (inactif ou utilisé ailleurs)' : 'Phantom synchronisé', sent === false ? 'warn' : 'ok');
                }
            }
            renderTournament(data, { refresh: true });
        }
    } catch (err) {
        logT(`Poll erreur : ${err.message}`, 'error');
    }
    stateT.pollTimer = setTimeout(pollGame, 5000);
}

function highlightLastMoveT(from, to) {
    stateT.lastMove = [from, to];
    if (!simT.active) paintLastMoveT(from, to);
}
function paintLastMoveT(from, to) {
    document.querySelectorAll('.highlight-last-move-live')
        .forEach(el => el.classList.remove('highlight-last-move-live'));
    const fromSq = document.querySelector(`#liveBoardT [data-square="${from}"]`);
    const toSq   = document.querySelector(`#liveBoardT [data-square="${to}"]`);
    if (fromSq) fromSq.classList.add('highlight-last-move-live');
    if (toSq)   toSq.classList.add('highlight-last-move-live');
}

function updateTurnIndicatorT() {
    const turn = stateT.chess?.turn();
    document.getElementById('playerWhiteT')?.closest('.player-row')
        ?.classList.toggle('is-turn', turn === 'w');
    document.getElementById('playerBlackT')?.closest('.player-row')
        ?.classList.toggle('is-turn', turn === 'b');
}

function startClockT(whiteMs, blackMs) {
    stopClockT();
    stateT.clockWhite = whiteMs;
    stateT.clockBlack = blackMs;
    stateT.clockInterval = setInterval(() => {
        const turn = stateT.chess?.turn();
        if (turn === 'w') stateT.clockWhite = Math.max(0, stateT.clockWhite - 1000);
        else              stateT.clockBlack = Math.max(0, stateT.clockBlack - 1000);
        renderClocksT();
    }, 1000);
    renderClocksT();
}

function stopClockT() {
    clearInterval(stateT.clockInterval);
    stateT.clockInterval = null;
    renderBarsT();
}

function renderClocksT() {
    const fmt = ms => {
        const total = Math.floor(ms / 1000);
        const h = Math.floor(total / 3600);
        const m = Math.floor(total % 3600 / 60);
        const pad = n => String(n).padStart(2, '0');
        // Au-delà d'une heure : h:mm:ss (sinon 75:00 au lieu de 1:15:00)
        return h ? `${h}:${pad(m)}:${pad(total % 60)}` : `${m}:${pad(total % 60)}`;
    };
    document.getElementById('clockWhiteT').textContent = fmt(stateT.clockWhite);
    document.getElementById('clockBlackT').textContent = fmt(stateT.clockBlack);
}


// ── Liste des tournois en cours ──
let allEvents = [];

let selectedEventSlug = null;

/** silent : rafraîchissement en arrière-plan, sans « Chargement… » ni effacer la liste en cas d'erreur */
async function fetchEventsList(silent = false) {
    const el = document.getElementById('eventsList');
    if (el && !silent) el.innerHTML = '<span style="color:var(--text-muted,#55556a); font-size:0.8rem;">Chargement…</span>';
    try {
        const r = await fetch(`${PROXY_BASE_T}/proxy/chess-events-list`);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return await r.json();
    } catch (err) {
        if (silent) return null;
        if (el) el.innerHTML = `<span style="color:#f87171; font-size:0.8rem;">Erreur : ${err.message}</span>`;
        return [];
    }
}

// Un événement chess.com (index) regroupe souvent plusieurs salles : groupes, brackets, départages…
// Seul le slug d'une salle donne accès aux parties, on le lit donc dans l'index de l'événement.
async function loadEventRooms(slug) {
    const r = await fetch(`${PROXY_BASE_T}/proxy/chess-event-index/${slug}`);
    if (r.status === 404) throw new Error(`événement "${slug}" introuvable sur chess.com`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return (await r.json()).rooms || [];
}

// D'abord les salles dont la ronde courante est la plus proche de maintenant
function sortRooms(rooms) {
    const now = Date.now();
    const gap = room => room.currentRound?.startAt ? Math.abs(new Date(room.currentRound.startAt) - now) : Infinity;
    return [...rooms].sort((a, b) => gap(a) - gap(b) || a.name.localeCompare(b.name, undefined, { numeric: true }));
}

function renderRoomPicker(rooms) {
    const picker = document.getElementById('tournamentRoomPicker');
    const select = document.getElementById('tournamentRoomSelect');
    const fmtDate = d => new Date(d).toLocaleString('fr-FR', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
    select.innerHTML = '';
    const now = Date.now();
    rooms.forEach(room => {
        const ended = room.endAt && Date.parse(room.endAt) < now;
        const started = room.currentRound?.startAt && Date.parse(room.currentRound.startAt) <= now;
        const round = ended ? ' · ' + window.tt('ui.tour.roomEnded')
            : room.currentRound?.startAt
                ? ' · ' + window.tt('ui.tour.roomRound', { r: room.currentRound.name || room.currentRound.slug, date: fmtDate(room.currentRound.startAt) })
                : '';
        const mark = ended ? '✓ ' : started ? '● ' : '';
        select.add(new Option(`${mark}${room.name}${round}`, room.slug));
    });
    picker.style.display = rooms.length > 1 ? 'block' : 'none';
}

async function loadRoom(slug) {
    const data = await loadTournament(slug);
    const input = document.getElementById('tournamentInput');
    if (input) input.value = slug;
    renderTournament(data);
    logT(`${data.games.length} parties chargées`, 'ok');
    openPendingGameT();
    updateUrlT();
}

// ── Adresse directe : /tournament?event=…&room=…&game=… (un rafraîchissement rouvre la même partie) ──
let eventSlugT = null;    // événement (ou salle) choisi
let pendingGameT = null;  // partie à rouvrir une fois la salle chargée

function updateUrlT() {
    const p = new URLSearchParams();
    if (eventSlugT) p.set('event', eventSlugT);
    const room = stateT.tournamentSlug;
    if (room && room !== eventSlugT) p.set('room', room);
    const g = stateT.currentGame || reviewT.game;
    if (g) p.set('game', gameKey(g));
    const url = '/tournament' + (p.toString() ? `?${p}` : '');
    setNavUrl('/tournament', url);
    if (!appPath().startsWith('/tournament')) return;
    if (appPath() + location.search !== url) history.replaceState(history.state, '', url);
}

/** Le lien du menu garde l'adresse de la partie : en revenant sur l'onglet (ou en le rouvrant), on la retrouve */
function setNavUrl(route, url) {
    const link = document.querySelector(`.nav__link:not(#nav-game)[data-navigate^="${route}"]`);
    if (!link || link.dataset.navigate === url) return;
    link.dataset.navigate = url;
    link.setAttribute('href', url);
}

/** Partie de l'adresse : on passe sur sa ronde puis on l'ouvre comme d'un clic (suivi en direct ou revue) */
function openPendingGameT() {
    const key = pendingGameT;
    pendingGameT = null;
    if (!key || !tournamentData) return;
    initTournamentBoard(); // au rechargement, la partie s'ouvre parfois avant la page
    const g = tournamentData.games.find(x => gameKey(x) === key);
    if (!g) { logT('Partie du lien introuvable dans cette salle', 'warn'); return; }
    if (g.roundId !== activeRoundId) {
        activeRoundId = g.roundId;
        roundPinned = true;
        renderRounds(tournamentData);
        renderGames(tournamentData.games, activeRoundId);
    }
    const row = document.querySelector(`#tournamentGames [data-game-key="${CSS.escape(key)}"]`);
    if (row && (row.classList.contains('is-live') || row.classList.contains('is-reviewable'))) row.click();
    else logT('Partie du lien pas encore commencée', 'info');
}

async function loadAndRenderTournament(slug, isIndex = false, wantRoom = null) {
    eventSlugT = slug;
    try {
        logT(`Chargement de "${slug}"…`, 'info');
        document.getElementById('tournamentRoomPicker').style.display = 'none';
        if (!isIndex) {
            try {
                await loadRoom(slug);
                return;
            } catch (err) {
                if (!err.message.includes('HTTP 404')) throw err;
                // Ce n'est pas une salle : sans doute un événement qui en regroupe plusieurs
            }
        }
        const rooms = sortRooms(await loadEventRooms(slug));
        if (rooms.length === 0) {
            logT(`Aucune salle publiée pour cet événement pour l'instant`, 'warn');
            return;
        }
        renderRoomPicker(rooms);
        const room = rooms.find(r => r.slug === wantRoom) || rooms[0];
        document.getElementById('tournamentRoomSelect').value = room.slug;
        if (rooms.length > 1 && !wantRoom) logT(`${rooms.length} salles dans cet événement, choisissez-en une`, 'info');
        await loadRoom(room.slug);
    } catch (err) {
        logT(`Erreur : ${err.message}`, 'error');
    }
}

function renderEventsList(events, filter = '') {
    const el = document.getElementById('eventsList');
    if (!el) return;

    const shown = filter
        ? events.filter(e => e.name.toLowerCase().includes(filter.toLowerCase()))
        : events;

    if (shown.length === 0) {
        el.innerHTML = `<span style="color:var(--text-muted,#55556a); font-size:0.8rem;">${window.tt('ui.tour.noEvents')}</span>`;
        return;
    }

    el.innerHTML = '';
    const fmtDate = d => new Date(d).toLocaleDateString(roundLocale(), { day: 'numeric', month: 'short' });
    const fmtFull = d => new Date(d).toLocaleDateString(roundLocale(), { day: '2-digit', month: 'short', year: 'numeric' });
    const typeLabel = { 'swiss': 'swiss', 'round-robin': 'roundRobin', 'team-round-robin': 'teamRoundRobin', 'event': 'event', 'knockout': 'knockout' };
    const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const now = Date.now();

    // En cours d'abord, puis à venir
    const upcoming = e => Date.parse(e.startAt) > now;
    [...shown].sort((a, b) => upcoming(a) - upcoming(b)).forEach(event => {
        const isUpcoming = upcoming(event);
        const row = document.createElement('div');
        row.className = 't-event' + (isUpcoming ? ' is-upcoming' : ' is-live')
                      + (event.slug === selectedEventSlug ? ' is-selected' : '');

        const label = typeLabel[event.eventType] ? window.tt('ui.tour.type.' + typeLabel[event.eventType]) : event.eventType ?? window.tt('ui.tour.tournament');
        const players = event.playerCount > 0 ? ' · ' + window.tt('ui.tour.players', { n: event.playerCount }) : '';
        row.title = `${event.name}\n${label} · ${fmtFull(event.startAt)} → ${fmtFull(event.endAt)}${players}`;
        row.innerHTML = `
            <span class="t-event__status"></span>
            <span class="t-event__name">${esc(event.name)}</span>
            <span class="t-event__dates">${esc(isUpcoming ? window.tt('ui.tour.from', { date: fmtDate(event.startAt) }) : window.tt('ui.tour.until', { date: fmtDate(event.endAt) }))}</span>`;

        row.addEventListener('click', () => {
            const input = document.getElementById('tournamentInput');
            if (input) input.value = event.slug;
            selectedEventSlug = event.slug;
            el.querySelectorAll('.t-event.is-selected').forEach(r => r.classList.remove('is-selected'));
            row.classList.add('is-selected');
            setEventStepT(event.name);
            loadAndRenderTournament(event.slug, event.type === 'index');
        });

        el.appendChild(row);
    });
}

document.addEventListener('DOMContentLoaded', () => {
    const btn = document.getElementById('btnLoadTournament');
    if (!btn) return;

    // Chargement initial de la liste
    fetchEventsList().then(events => {
        allEvents = events;
        renderEventsList(events);
        // Ouvert depuis un lien : le nom de l'événement plutôt que son slug
        const ev = selectedEventSlug && events.find(e => e.slug === selectedEventSlug);
        if (ev) setEventStepT(ev.name);
    });

    // La salle suivie se met à jour toute seule (nouvelles parties, rondes qui commencent)
    setInterval(refreshRoomT, 15000);
    // La liste des événements aussi, sans clignoter
    setInterval(async () => {
        if (!tournamentPageVisible()) return;
        const events = await fetchEventsList(true);
        if (!events) return;
        allEvents = events;
        renderEventsList(allEvents, document.getElementById('eventSearchInput')?.value || '');
    }, 120000);

    const step = d => showReviewStepT(d === 'first' ? 0 : d === 'last' ? reviewT.fens.length - 1 : reviewT.idx + d);
    document.getElementById('tRevFirst')?.addEventListener('click', () => step('first'));
    document.getElementById('tRevPrev')?.addEventListener('click', () => step(-1));
    document.getElementById('tRevNext')?.addEventListener('click', () => step(1));
    document.getElementById('tRevLast')?.addEventListener('click', () => step('last'));
    document.getElementById('tRevSlider')?.addEventListener('input', function () { showReviewStepT(+this.value); });
    document.getElementById('tRevClose')?.addEventListener('click', () => endReviewT());
    document.getElementById('tRevPlay')?.addEventListener('click', () => setReviewPlayingT(!reviewT.playToken));
    document.getElementById('tRevPhantom')?.addEventListener('change', async function () {
        if (!this.checked || !reviewT.game || !window.phantomChessboard?.isConnected) return;
        PhantomOwner.claim('tournament');
        const sent = await PhantomOwner.sync('tournament', stateT.chess.fen());
        logT(sent === false ? 'Phantom non actif : synchronisation ignorée' : 'Phantom : position de la revue', sent === false ? 'warn' : 'ok');
    });
    document.addEventListener('keydown', e => {
        if (!reviewT.game || simT.active || !tournamentPageVisible() || e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
        if (e.key === ' ' && !e.target.closest?.('button')) { e.preventDefault(); setReviewPlayingT(!reviewT.playToken); return; }
        const d = { ArrowLeft: -1, ArrowRight: 1, Home: 'first', End: 'last' }[e.key];
        if (d === undefined) return;
        e.preventDefault();
        step(d);
    });

    document.getElementById('btnChangeEvent')?.addEventListener('click', () => {
        toggleEventPickerT(document.getElementById('tEventPicker')?.style.display === 'none');
    });
    // Après la fin : rouvrir la liste des matchs en direct pour en pronostiquer un autre
    document.querySelector('[data-tnext="other"]')?.addEventListener('click', () => {
        document.querySelector('#page-tournament .live-content')?.classList.add('t-list-open');
        updateListToggleT();
        document.querySelector('#tSideCol [data-tside="live"]')?.click();
        requestAnimationFrame(() => stateT.board?.resize());
    });
    document.getElementById('btnToggleListT')?.addEventListener('click', () => {
        document.querySelector('#page-tournament .live-content')?.classList.toggle('t-list-open');
        updateListToggleT();
        requestAnimationFrame(() => stateT.board?.resize());
    });

    // Jauge d'évaluation à gauche de l'échiquier (choix mémorisé dans le navigateur)
    const evalCol = document.querySelector('#page-tournament .t-boardcol');
    if (window.EvalBar && evalCol) {
        let setEvalT = () => {};
        const evalT = EvalBar.attach({
            host: evalCol,
            boardEl: document.getElementById('liveBoardT'),
            getFen: () => simT.active ? simFenT() : stateT.chess?.fen(),
            onToggle: on => setEvalT(on),
            toggleTitle: window.tt?.('ui.tour.evalTitle', null, '') || "Afficher ou masquer la jauge d'évaluation (Stockfish)",
        });
        setEvalT = on => {
            evalCol.classList.toggle('has-eval', on);
            evalT.setEnabled(on);
            requestAnimationFrame(() => { stateT.board?.resize(); evalT.place(); });
            try { localStorage.setItem('tEval', on ? '1' : '0'); } catch { /* stockage indisponible */ }
        };
        let saved = false;
        try { saved = localStorage.getItem('tEval') === '1'; } catch { /* stockage indisponible */ }
        if (saved) setEvalT(true);
    }

    document.getElementById('tournamentRoomSelect')?.addEventListener('change', async function () {
        logT(`Chargement de "${this.value}"…`, 'info');
        try {
            await loadRoom(this.value);
        } catch (err) {
            logT(`Erreur : ${err.message}`, 'error');
        }
    });

    // Filtre texte en temps réel
    document.getElementById('eventSearchInput')?.addEventListener('input', function () {
        renderEventsList(allEvents, this.value);
    });

    // Bouton refresh
    document.getElementById('btnRefreshEvents')?.addEventListener('click', async () => {
        const icon = document.querySelector('#btnRefreshEvents i');
        if (icon) icon.style.animation = 'spin 0.6s linear infinite';
        allEvents = await fetchEventsList();
        renderEventsList(allEvents, document.getElementById('eventSearchInput')?.value || '');
        if (icon) icon.style.animation = '';
    });

    // Auto-load depuis /tournament?event=slug (ou l'ancien #/tournament?event=slug)
    const hash = (location.hash.startsWith('#/') ? location.hash : '#' + appPath() + location.search);
    const hashParams = new URLSearchParams(hash.includes('?') ? hash.split('?')[1] : '');
    const eventSlug = hashParams.get('event');
    if (eventSlug) {
        const input = document.getElementById('tournamentInput');
        if (input) input.value = eventSlug;
        selectedEventSlug = eventSlug;
        pendingGameT = hashParams.get('game');
        setEventStepT(eventSlug);
        loadAndRenderTournament(eventSlug, false, hashParams.get('room'));
    }

    btn.addEventListener('click', async () => {
        const slug = document.getElementById('tournamentInput')?.value.trim();
        if (!slug) return;
        setEventStepT(slug);
        loadAndRenderTournament(slug);
    });

    // Phantom
    document.getElementById('btnPhantomT')?.addEventListener('click', async () => {
        if (!window.phantomChessboard) { logT('Module Phantom non chargé', 'error'); return; }
        const connected = await window.phantomChessboard.connect();
        logT(connected ? 'Phantom connecté' : 'Connexion échouée', connected ? 'ok' : 'error');
    });

    

    document.getElementById('btnSyncT')?.addEventListener('click', async () => {
        if (!window.phantomChessboard?.isConnected) { logT('Phantom non connecté', 'warn'); return; }
        if (!stateT.chess) return;
        if (stateT.phantomReplay) { stateT.phantomReplay = null; logT('Replay du Phantom interrompu', 'warn'); }
        PhantomOwner.claim('tournament');
        const sent = await PhantomOwner.sync('tournament', stateT.chess.fen());
        logT(sent === false ? 'Phantom non actif : synchronisation ignorée' : 'Synchronisation envoyée', sent === false ? 'warn' : 'ok');
    });

    document.getElementById('btnResetT')?.addEventListener('click', async () => {
        stopGamePolling();
        endReviewT(false);
        setFollowLayoutT(false);
        stateT.chess.reset();
        stateT.board.position('start');
        stateT.lastFEN = null;
        document.querySelectorAll('.highlight-last-move-live')
            .forEach(el => el.classList.remove('highlight-last-move-live'));
        document.getElementById('fenDisplayT').textContent = 'FEN : —';
        document.getElementById('playerWhiteT').textContent = '—';
        document.getElementById('playerBlackT').textContent = '—';
        ['ratingWhiteT', 'ratingBlackT', 'scoreWhiteT', 'scoreBlackT'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.textContent = '';
        });
        document.getElementById('clockWhiteT').textContent = '—';
        document.getElementById('clockBlackT').textContent = '—';
        setStatusT('idle', 'En attente');
        if (window.phantomChessboard?.isConnected) {
            PhantomOwner.claim('tournament');
            window.phantomChessboard.sendGameStart();
            await PhantomOwner.sync('tournament', stateT.chess.fen());
            logT('Échiquier réinitialisé et synchronisé', 'ok');
        } else {
            logT('Échiquier réinitialisé', 'ok');
        }
    });

    document.getElementById('btnGameEndT')?.addEventListener('click', async () => {
        if (!window.phantomChessboard?.isConnected) { logT('Phantom non connecté', 'warn'); return; }
        await window.phantomChessboard.sendGameEnd();
        logT('Fin de partie envoyée', 'ok');
    });

    document.getElementById('btnSnapCenterT')?.addEventListener('click', async () => {
        if (!window.phantomChessboard?.isConnected) { logT('Phantom non connecté', 'warn'); return; }
        await window.phantomChessboard.snapToCenter();
        logT('Centrage des pièces demandé', 'ok');
    });

    document.getElementById('btnRepairT')?.addEventListener('click', () => {
        if (!window.phantomChessboard?.isConnected) { logT('Phantom non connecté', 'warn'); return; }
        window.repairPhantomCentering?.();
    });

    document.getElementById('btnCalibrateT')?.addEventListener('click', async () => {
        if (!window.phantomChessboard?.isConnected) { logT('Phantom non connecté', 'warn'); return; }
        logT('Recalibration : arrêt, calibration puis remise en place', 'info');
        await window.phantomChessboard.recalibrate(() => (stateT.currentGame || reviewT.game) ? stateT.chess.fen() : null);
        logT('Phantom recalibré', 'ok');
    });

    setInterval(() => {
        const el = document.getElementById('phantomStatusT');
        if (!el) return;
        if (window.phantomChessboard?.isConnected) {
            el.className = 'phantom-status connected';
            el.innerHTML = `<i class="fas fa-check-circle"></i> ${window.tt('ui.connected')}`;
        } else {
            el.className = 'phantom-status disconnected';
            el.innerHTML = `<i class="fas fa-times-circle"></i> ${window.tt('ui.disconnected')}`;
        }
    }, 2000);
});

// ── Menu Phantom des pages Live et Tournoi (comme celui de la page de jeu) ──
document.addEventListener('DOMContentLoaded', () => {
    const menus = [...document.querySelectorAll('.live-phantom-menu')];
    const setMenu = (menu, open) => {
        menu.classList.toggle('is-open', open);
        menu.querySelector('.live-phantom-menu__btn')?.setAttribute('aria-expanded', String(open));
    };
    menus.forEach(menu => {
        menu.querySelector('.live-phantom-menu__btn')?.addEventListener('click', e => {
            e.stopPropagation();
            setMenu(menu, !menu.classList.contains('is-open'));
        });
        // Une action lancée referme le menu (pas la connexion : on veut voir le résultat)
        menu.querySelectorAll('.phantom-action').forEach(b => b.addEventListener('click', () => setMenu(menu, false)));
    });
    document.addEventListener('click', e => menus.forEach(m => { if (!m.contains(e.target)) setMenu(m, false); }));
    document.addEventListener('keydown', e => { if (e.key === 'Escape') menus.forEach(m => setMenu(m, false)); });
    // Pastille quand le Phantom est connecté (la partie suivie, elle, apparaît dans « Partie en cours » du menu)
    setInterval(() => {
        const on = !!window.phantomChessboard?.isConnected;
        menus.forEach(m => m.classList.toggle('is-connected', on));
        document.querySelectorAll('.status-dot--phantom').forEach(d => d.classList.toggle('is-connected', on));
    }, 1000);
});
