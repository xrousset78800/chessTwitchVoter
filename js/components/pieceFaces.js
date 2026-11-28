/**
 * Visages sur les pièces (Boutique, rayon Stream) :
 *   face-king  → la photo Twitch du streamer / joueur connecté sur son roi (celui du bas de l'échiquier)
 *   face-crew  → la photo (sinon les initiales et le pseudo) des joueurs de la chaîne sur toutes les autres pièces
 * Échiquiers concernés : la partie (#myBoard) et la partie 24/24 (#h24-board).
 * Les joueurs viennent du chat Twitch (événement « cg:chatter » de js/managers/twitch.js) et des votants
 * de la 24/24 (PieceFaces.add) ; chaque joueur garde sa pièce quand elle bouge, il sort quand elle est prise.
 *
 *   PieceFaces.add([{ login, name?, pic? }])   → joueurs de la chaîne vus récemment
 *   PieceFaces.sample(n)                        → quelques joueurs connus (aperçu du magasin)
 */
const BOARDS = ['myBoard', 'h24-board'];
const MAX = 40;
const SKIP = /^(nightbot|streamelements|streamlabs|moobot|fossabot|wizebot|soundalerts|sery_bot|kofistreambot)$/;
const SAVE = 'pieceFaces.crew';

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const okPic = (u) => typeof u === 'string' && /^https:\/\//.test(u);
const hue = (s) => [...String(s)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
const me = () => window.twitchAuth?.user || null;

// ---------- Joueurs de la chaîne (les plus récents d'abord) ----------
let crew = [];
try { crew = (JSON.parse(localStorage.getItem(SAVE)) || []).filter(x => x?.login).slice(0, MAX); } catch { /* rien en mémoire */ }
const pics = new Map(crew.filter(x => okPic(x.pic)).map(x => [x.login, x.pic]));
const tries = new Map();
const queue = new Set();
let picTimer = null;
let saveTimer = null;

function add(list) {
    let changed = false;
    const self = (me()?.login || '').toLowerCase();
    for (const p of list || []) {
        const login = String(p?.login || '').toLowerCase().replace(/[^a-z0-9_]/g, '');
        if (!login || login === self || SKIP.test(login)) continue;
        const i = crew.findIndex(x => x.login === login);
        const prev = i >= 0 ? crew.splice(i, 1)[0] : null;
        const pic = okPic(p.pic) ? p.pic : prev?.pic || null;
        if (pic) pics.set(login, pic);
        crew.unshift({ login, name: p.name || prev?.name || login, pic });
        if (i !== 0) changed = true;
        if (!pics.has(login) && (tries.get(login) || 0) < 2) queue.add(login);
    }
    crew.length = Math.min(crew.length, MAX);
    if (queue.size) picTimer ||= setTimeout(fetchPics, 900);
    if (changed) {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => { try { localStorage.setItem(SAVE, JSON.stringify(crew)); } catch { /* plein */ } }, 2000);
        schedule();
    }
}

async function fetchPics() {
    picTimer = null;
    const list = [...queue].slice(0, 50);
    list.forEach(l => { queue.delete(l); tries.set(l, (tries.get(l) || 0) + 1); });
    if (!list.length) return;
    try {
        const r = await fetch('/api/twitch/avatars?l=' + encodeURIComponent(list.join(',')));
        if (!r.ok) return;
        let any = false;
        for (const [l, u] of Object.entries((await r.json()).pics || {})) {
            if (!okPic(u)) continue;
            pics.set(l, u);
            const c = crew.find(x => x.login === l);
            if (c) c.pic = u;
            any = true;
        }
        if (any) { refreshAll(); try { localStorage.setItem(SAVE, JSON.stringify(crew)); } catch { /* plein */ } }
    } catch { /* initiales à la place */ }
    if (queue.size) picTimer ||= setTimeout(fetchPics, 900);
}

window.addEventListener('cg:chatter', (e) => add([e.detail]));

// ---------- Suivi des pièces : chaque joueur reste sur sa pièce ----------
const FILES = 'abcdefgh';
const dist = (a, b) => Math.abs(FILES.indexOf(a[0]) - FILES.indexOf(b[0])) + Math.abs(a[1] - b[1]);
const state = new WeakMap();   // échiquier → { pos: {sq: code}, who: {sq: login}, out: Set }

function readPos(board) {
    const pos = {};
    board.querySelectorAll('.square-55d63 > img.piece-417db[data-piece]').forEach(img => { pos[img.parentElement.dataset.square] = img.dataset.piece; });
    return pos;
}
// Pièce en vol (animation du coup) ou tenue à la souris : chessboard.js la pose dans <body>
// (une pièce cachée y reste en permanence pour le glisser-déposer : on ne compte que les pièces visibles)
const moving = () => [...document.querySelectorAll('body > img.piece-417db')].some(i => i.style.display !== 'none');

function track(board, pos) {
    let st = state.get(board);
    const n = Object.keys(pos).length;
    if (!st || (n === 32 && Object.keys(st.pos).length !== 32)) st = { pos: {}, who: {}, out: new Set() };   // nouvelle partie
    const who = {};
    const gone = [];
    for (const [sq, c] of Object.entries(st.pos)) {
        if (pos[sq] === c) { if (st.who[sq]) who[sq] = st.who[sq]; }
        else if (st.who[sq]) gone.push({ sq, c, login: st.who[sq] });
    }
    // Pièces arrivées : on reprend le joueur de la pièce partie la plus proche (même pièce, sinon promotion)
    for (const [sq, c] of Object.entries(pos)) {
        if (st.pos[sq] === c) continue;
        const cand = gone.filter(g => g.c === c || (g.c[0] === c[0] && g.c[1] === 'P'))
            .sort((a, b) => (a.c !== c) - (b.c !== c) || dist(a.sq, sq) - dist(b.sq, sq))[0];
        if (cand) { who[sq] = cand.login; gone.splice(gone.indexOf(cand), 1); }
    }
    gone.forEach(g => st.out.add(g.login));   // pièce prise : le joueur sort jusqu'à la prochaine partie
    st.pos = pos;
    st.who = who;
    state.set(board, st);
    return st;
}

// ---------- Dessin ----------
const equipped = (slot) => !!window.Cosmetics?.get(slot);

function bottomColor(board) {
    const first = board.querySelector('.square-55d63[data-square]');
    return first?.dataset.square?.endsWith('8') ? 'w' : 'b';
}

function faceHtml(p, king) {
    const name = p.name || p.login || '';
    const pic = p.pic || pics.get(p.login);
    const inner = okPic(pic)
        ? `<img src="${esc(pic)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
        : `<b style="background:hsl(${hue(p.login || name)} 45% 38%)">${esc((name || '?').slice(0, 2).toUpperCase())}</b>`;
    return `<span class="piece-face${king ? ' piece-face--king' : ''}" title="${esc(name)}" aria-hidden="true"><span class="piece-face__pic">${inner}</span>${king ? '' : `<span class="piece-face__name">${esc(name)}</span>`}</span>`;
}

function paint(board) {
    const kingOn = equipped('faceKing'), crewOn = equipped('faceCrew');
    board.querySelectorAll('.piece-face').forEach(f => f.remove());
    board.classList.toggle('has-piece-faces', kingOn || crewOn);
    if (!kingOn && !crewOn) return;
    // Pendant un coup, on attend que la pièce soit posée (sinon le joueur perdrait sa pièce)
    if (moving()) { setTimeout(schedule, 120); return; }
    const pos = readPos(board);
    const st = track(board, pos);
    const mine = bottomColor(board);
    const user = me();
    // Joueurs encore libres pour les pièces sans visage (nouveaux venus du chat)
    if (crewOn) {
        const taken = new Set(Object.values(st.who));
        const free = crew.filter(c => !taken.has(c.login) && !st.out.has(c.login));
        Object.keys(pos).sort().forEach(sq => {
            if (pos[sq][1] === 'K' || st.who[sq] || !free.length) return;
            st.who[sq] = free.shift().login;
        });
    }
    for (const [sq, code] of Object.entries(pos)) {
        let html = '';
        if (code[1] === 'K') {
            if (kingOn && code[0] === mine && user) html = faceHtml(PieceFaces.me(), true);
        } else if (crewOn && st.who[sq]) {
            const c = crew.find(x => x.login === st.who[sq]) || { login: st.who[sq] };
            html = faceHtml(c, false);
        }
        const el = board.querySelector(`.square-55d63[data-square="${sq}"]`);
        if (html && el && el.querySelector('img.piece-417db')?.style.display !== 'none') el.insertAdjacentHTML('beforeend', html);
    }
}

const boards = () => BOARDS.map(id => document.getElementById(id)).filter(Boolean);
function refreshAll() { boards().forEach(b => { if (b.offsetParent !== null || state.has(b)) paint(b); }); }

let raf = 0;
function schedule() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; refreshAll(); }); }

// Chaque nouveau dessin des pièces par chessboard.js (coup, nouvelle position, retournement)
const observed = new WeakSet();
const mo = new MutationObserver((recs) => {
    if (recs.some(r => r.type === 'attributes' ? r.target.classList?.contains('piece-417db')
        : [...r.addedNodes, ...r.removedNodes].some(n => n.nodeType === 1 && !n.classList?.contains('piece-face')))) schedule();
});
function watch() {
    boards().forEach(b => { if (!observed.has(b)) { observed.add(b); mo.observe(b, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] }); } });
}
// Les échiquiers sont créés au fil des pages : on vérifie à chaque changement de page
new MutationObserver(() => watch()).observe(document.body, { childList: true });
window.addEventListener('cg:page', () => { watch(); schedule(); });
window.addEventListener('cosmeticsChanged', (e) => { if (['faceKing', 'faceCrew'].includes(e.detail?.slot)) schedule(); });
window.addEventListener('economyChanged', schedule);
window.addEventListener('cg:gameStart', () => { boards().forEach(b => state.delete(b)); schedule(); });
watch();

const PieceFaces = {
    add,
    html: faceHtml,
    /** Le joueur connecté, pour son roi : { login, name, pic } (sinon null) */
    me: () => { const u = me(); return u ? { login: u.login, name: u.displayName || u.login, pic: u.avatar } : null; },
    sample: (n = 3) => crew.slice(0, n).map(c => ({ ...c, pic: c.pic || pics.get(c.login) || null })),
    refresh: schedule,
};
window.PieceFaces = PieceFaces;
export default PieceFaces;
