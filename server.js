// Word Quackle game server. No dependencies: run `node server.js` (Node 18+).
// Serves the game page, runs online rooms (Server-Sent Events + JSON POSTs),
// and checks words against a bundled word list, falling back to the Free Dictionary API.
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT) || 3000;
const ROOT = __dirname;
const COLORS = ["#ffd23f", "#ff6f61", "#3ddc97", "#7cc6ff", "#c792ea", "#ff9f43", "#f78fb3", "#a3e635"];
const ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const OUT_MS = 5000;     // how long the "X is out" screen shows
const INTRO_MS = 3000;   // countdown before each letter
const MAX_PLAYERS = 8;
const DUCK_COLORS = ["#ffd23f", "#f5f1e8", "#ff9f43", "#f78fb3", "#7cc6ff", "#3ddc97", "#c792ea", "#a1887f"];
const HATS = ["none", "crown", "cap", "bow", "party", "tophat", "flower", "beanie"];
const LIVES = [1, 2, 3, 5];
/* ---------------- owner avatar ----------------
   Only the person who knows OWNER_KEY (a Codespaces secret / environment variable,
   never stored in the repo) can use the special sparkle duck. The key is compared
   as a SHA-256 hash with a timing-safe check, wrong guesses are rate-limited, and
   the key itself is never sent to other players. */
const OWNER_KEY = process.env.OWNER_KEY || "";
const sha256 = s => crypto.createHash("sha256").update(String(s)).digest();
const OWNER_HASH = OWNER_KEY.length >= 16 ? sha256(OWNER_KEY) : null;
if (OWNER_KEY && !OWNER_HASH) console.warn("OWNER_KEY is too short (16+ characters needed), so the owner avatar is off.");
const failedOwner = new Map(); // ip -> { n, until }
let failedGlobal = { n: 0, until: 0 };
function clientIp(req) {
  // The last X-Forwarded-For hop is added by the proxy in front of us (Codespaces), so it can't be faked.
  const xff = String(req.headers["x-forwarded-for"] || "").split(",").map(s => s.trim()).filter(Boolean);
  return xff[xff.length - 1] || req.socket.remoteAddress || "?";
}
function checkOwner(req, key) {
  if (!OWNER_HASH || !key) return false;
  const now = Date.now(), ip = clientIp(req);
  const f = failedOwner.get(ip);
  if ((f && f.n >= 5 && now < f.until) || (failedGlobal.n >= 30 && now < failedGlobal.until)) return false;
  const ok = crypto.timingSafeEqual(sha256(key), OWNER_HASH);
  if (ok) { failedOwner.delete(ip); return true; }
  const rec = f && now < f.until ? f : { n: 0, until: now + 10 * 60e3 };
  rec.n++; failedOwner.set(ip, rec);
  if (now >= failedGlobal.until) failedGlobal = { n: 0, until: now + 10 * 60e3 };
  failedGlobal.n++;
  return false;
}
const SPECIAL_DUCK = { color: "#d97757", hat: "sparkle", special: true };

function cleanDuck(d, isOwner = false) {
  d = d || {};
  if (d.special && isOwner) return Object.assign({}, SPECIAL_DUCK);
  return {
    color: DUCK_COLORS.includes(d.color) ? d.color : DUCK_COLORS[crypto.randomInt(DUCK_COLORS.length)],
    hat: HATS.includes(d.hat) ? d.hat : "none"
  };
}

/* ---------------- dictionary ---------------- */
const WORDS = new Set(fs.readFileSync(path.join(ROOT, "words.txt"), "utf8").split("\n").filter(Boolean));
const apiCache = new Map(); // word -> boolean
const DICT_API = process.env.DICT_API || "https://api.dictionaryapi.dev/api/v2/entries/en/";
console.log(`Loaded ${WORDS.size.toLocaleString()} words.`);

async function isRealWord(w) {
  if (WORDS.has(w)) return { ok: true, source: "list" };
  if (apiCache.has(w)) return { ok: apiCache.get(w), source: "api" };
  if (DICT_API === "off") return { ok: false, source: "list" };
  try {
    const r = await fetch(DICT_API + encodeURIComponent(w), { signal: AbortSignal.timeout(2500) });
    if (r.status === 200 || r.status === 404) {
      const ok = r.status === 200;
      if (apiCache.size > 20000) apiCache.clear();
      apiCache.set(w, ok);
      return { ok, source: "api" };
    }
  } catch {}
  return { ok: false, source: "unavailable" }; // API down: trust the list only
}

/* ---------------- autocorrect ----------------
   Deliberately small: only fixes two classic slips, and only when exactly one
   real word fits.
     - two neighbouring letters swapped      "becuase" -> "because"
     - a double letter typed once or twice   "aple" -> "apple", "bananna" -> "banana"
   The first letter never changes, and words shorter than 4 letters are left alone. */
function autocorrectCandidates(w) {
  if (w.length < 4 || WORDS.has(w)) return [];
  const out = [];
  const add = c => { if (c !== w && c[0] === w[0] && WORDS.has(c) && !out.includes(c)) out.push(c); };
  for (let i = 1; i < w.length - 1; i++) if (w[i] !== w[i + 1]) add(w.slice(0, i) + w[i + 1] + w[i] + w.slice(i + 2)); // swapped
  for (let i = 1; i < w.length; i++) if (w[i] === w[i - 1]) add(w.slice(0, i) + w.slice(i + 1));                        // doubled by mistake
  for (let i = 1; i < w.length; i++) add(w.slice(0, i + 1) + w[i] + w.slice(i + 1));                                  // double typed once
  return out;
}
// The one fix to apply, or null when nothing (or more than one word) fits.
function pickFix(candidates, isTaken) {
  const free = candidates.filter(c => !isTaken(c));
  return free.length === 1 ? free[0] : null;
}

function wordError(w, letter, used, said = []) {
  if (!w) return "Type a word first.";
  if (!/^[a-z]+$/.test(w)) return "Letters only, one word.";
  if (w[0] !== letter.toLowerCase()) return `It has to start with ${letter}.`;
  if (w.length < 2) return "Needs at least 2 letters.";
  return repeatError(w, used, said);
}
function repeatError(w, used, said) {
  if (used.some(u => u.word === w)) return `"${w}" was already said!`;
  if (said.includes(w)) return `"${w}" was said in an earlier round!`;
  return null;
}

/* ---------------- rooms ---------------- */
const rooms = new Map();
const letterList = skip => ALPHA.split("").filter(l => !(skip && "QXZ".includes(l)));
const nextAlive = (players, from) => {
  for (let k = 1; k <= players.length; k++) { const i = (from + k) % players.length; if (players[i].alive) return i; }
  return from;
};
const cleanName = n => String(n || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 16) || "Player";

function newCode() {
  const A = "BCDFGHJKLMNPQRSTVWXZ";
  for (;;) {
    const c = Array.from({ length: 4 }, () => A[crypto.randomInt(A.length)]).join("");
    if (!rooms.has(c)) return c;
  }
}

function createRoom(hostName, duck, isOwner) {
  const code = newCode();
  const room = {
    code, hostId: null, phase: "lobby", createdAt: Date.now(), touched: Date.now(),
    settings: { time: 8, lives: 3, speedUp: true, skipHard: false, startLetter: "random", inOrder: false, everyWord: false, autocorrect: true },
    players: [], letterIdx: 0, round: 1, turn: 0, turnLen: 8, turnSeq: 0, deadline: 0,
    used: [], said: [], lastWord: null, out: null, winner: null, totalWords: 0,
    tokens: new Map(), streams: new Map(), timer: null, checking: false
  };
  rooms.set(code, room);
  const p = addPlayer(room, hostName, duck, isOwner);
  room.hostId = p.id;
  return { room, player: p };
}

function addPlayer(room, name, duck, isOwner = false) {
  const id = crypto.randomBytes(6).toString("hex");
  const token = crypto.randomBytes(16).toString("hex");
  const d = cleanDuck(duck, isOwner);
  const p = { id, name: cleanName(name), color: d.color, duck: d, owner: !!isOwner, alive: true, lives: room.settings.lives, words: 0, connected: false, token };
  room.players.push(p);
  room.tokens.set(token, id);
  return p;
}
// Each player's colour is their duck's colour.
function recolor(room) { room.players.forEach(p => { p.color = p.duck.color; }); }
const playerByToken = (room, token) => room.players.find(p => p.id === room.tokens.get(token));
function startIndex(s) {
  const ls = letterList(s.skipHard);
  if (s.startLetter === "random") return crypto.randomInt(ls.length);
  const i = ls.findIndex(l => l >= s.startLetter); // a skipped letter starts on the next one
  return i < 0 ? 0 : i;
}
// Letters are dealt from a shuffled deck: every letter comes up once before any
// repeats, a new deck is shuffled when it runs out, and never the same letter twice in a row.
function drawLetter(room) {
  const n = letterList(room.settings.skipHard).length;
  const cur = room.letterIdx % n;
  if (!room.deck || !room.deck.length) {
    room.deck = [...Array(n).keys()].filter(i => i !== cur);
    for (let i = room.deck.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [room.deck[i], room.deck[j]] = [room.deck[j], room.deck[i]]; }
  }
  return room.deck.pop();
}
// The letter for the next round: A-to-Z order only if the host turned it on.
const nextRoundLetter = room => (room.settings.inOrder && !room.settings.everyWord) ? room.letterIdx + 1 : drawLetter(room);
const letter = room => { const ls = letterList(room.settings.skipHard); return ls[room.letterIdx % ls.length]; };

function publicState(room) {
  return {
    code: room.code, hostId: room.hostId, phase: room.phase, settings: room.settings,
    players: room.players.map(({ token, owner, ...p }) => p),
    letter: letter(room),
    round: room.round, turn: room.turn, turnLen: room.turnLen, turnSeq: room.turnSeq, deadline: room.deadline,
    used: room.used, said: room.said, lastWord: room.lastWord, out: room.out, winner: room.winner, totalWords: room.totalWords,
    serverNow: Date.now()
  };
}
function broadcast(room) {
  room.touched = Date.now();
  const data = `data: ${JSON.stringify(publicState(room))}\n\n`;
  for (const set of room.streams.values()) for (const res of set) res.write(data);
}

// Small named events that don't carry the whole game state.
function emit(room, event, obj) {
  const data = `event: ${event}\ndata: ${JSON.stringify(obj)}\n\n`;
  for (const set of room.streams.values()) for (const res of set) res.write(data);
}

function setTimer(room, ms, fn) {
  clearTimeout(room.timer);
  room.timer = setTimeout(() => { room.timer = null; fn(); }, ms);
}

function startIntro(room) {
  room.phase = "intro";
  room.used = []; room.lastWord = null; room.turnLen = room.settings.time;
  room.deadline = Date.now() + INTRO_MS;
  setTimer(room, INTRO_MS, () => startTurn(room, true));
  broadcast(room);
}

function startTurn(room, fresh) {
  room.phase = "play";
  room.turnSeq++;
  const p = room.players[room.turn];
  // A player who has left gets a short grace period instead of the full clock.
  const ms = p.connected ? room.turnLen * 1000 : Math.min(room.turnLen * 1000, 3000);
  room.deadline = Date.now() + ms;
  const seq = room.turnSeq;
  setTimer(room, ms + 250, () => { if (room.turnSeq === seq && room.phase === "play") eliminate(room, room.turn, p.connected ? "Time ran out." : "Left the game.", !p.connected); });
  if (!fresh) {} // turn change is broadcast by caller
  broadcast(room);
}

// Costs the player a life (or all of them when final, e.g. they left). The round ends
// either way; they're only out of the game when no lives remain.
function eliminate(room, i, reason, final = false) {
  clearTimeout(room.timer);
  const p = room.players[i];
  p.lives = final ? 0 : Math.max(0, p.lives - 1);
  if (p.lives === 0) p.alive = false;
  const left = room.players.filter(x => x.alive);
  if (left.length <= 1) {
    room.phase = "win";
    room.winner = left[0] ? left[0].id : null;
    broadcast(room);
    return;
  }
  room.out = { id: p.id, name: p.name, reason, letter: letter(room), used: room.used, livesLeft: p.lives, eliminated: !p.alive };
  room.turn = nextAlive(room.players, i);
  room.letterIdx = nextRoundLetter(room);
  room.round++;
  room.phase = "out";
  room.deadline = Date.now() + OUT_MS;
  setTimer(room, OUT_MS, () => startIntro(room));
  broadcast(room);
}

function removePlayer(room, id) {
  const i = room.players.findIndex(p => p.id === id);
  if (i < 0) return;
  const [p] = room.players.splice(i, 1);
  room.tokens.delete(p.token);
  const streams = room.streams.get(id);
  if (streams) for (const res of streams) { res.write(`event: kicked\ndata: {}\n\n`); res.end(); }
  room.streams.delete(id);
  recolor(room);
  if (room.hostId === id) room.hostId = (room.players.find(x => x.connected) || room.players[0] || {}).id || null;
  if (!room.players.length) { clearTimeout(room.timer); rooms.delete(room.code); return; }
  broadcast(room);
}

function newHostIfNeeded(room) {
  const host = room.players.find(p => p.id === room.hostId);
  if (!host || !host.connected) {
    const next = room.players.find(p => p.connected);
    if (next) room.hostId = next.id;
  }
}

async function act(room, p, body) {
  const isHost = p.id === room.hostId;
  switch (body.type) {
    case "settings": {
      if (!isHost || room.phase !== "lobby") return "Only the host can change settings.";
      const s = body.settings || {};
      if ([5, 8, 12, 20].includes(s.time)) room.settings.time = s.time;
      if (typeof s.speedUp === "boolean") room.settings.speedUp = s.speedUp;
      if (LIVES.includes(s.lives)) room.settings.lives = s.lives;
      if (typeof s.skipHard === "boolean") room.settings.skipHard = s.skipHard;
      if (s.startLetter === "random" || /^[A-Z]$/.test(s.startLetter)) room.settings.startLetter = s.startLetter;
      if (typeof s.everyWord === "boolean") room.settings.everyWord = s.everyWord;
      if (typeof s.inOrder === "boolean") room.settings.inOrder = s.inOrder;
      if (typeof s.autocorrect === "boolean") room.settings.autocorrect = s.autocorrect;
      broadcast(room); return null;
    }
    case "kick": {
      if (!isHost || room.phase !== "lobby" || body.id === p.id) return "Only the host can remove players.";
      removePlayer(room, body.id); return null;
    }
    case "start": {
      if (!isHost || room.phase !== "lobby") return "Only the host can start.";
      // Drop anyone who closed the page, keep the first 8.
      for (const x of room.players.filter(x => !x.connected)) removePlayer(room, x.id);
      if (room.players.length < 2) return "You need at least 2 players.";
      for (const x of room.players.slice(MAX_PLAYERS)) removePlayer(room, x.id);
      room.players.forEach(x => { x.alive = true; x.words = 0; x.lives = room.settings.lives; });
      Object.assign(room, { deck: [], letterIdx: startIndex(room.settings), round: 1, turn: 0, used: [], said: [], lastWord: null, out: null, winner: null, totalWords: 0 });
      startIntro(room); return null;
    }
    case "duck": {
      if (room.phase !== "lobby" && room.phase !== "win") return "You can change your duck between games.";
      p.duck = cleanDuck(body.duck, p.owner); p.color = p.duck.color;
      broadcast(room); return null;
    }
    case "typing": {
      // Live preview of what the current player is typing, shown to everyone else.
      if (room.phase !== "play" || room.players[room.turn].id !== p.id) return null;
      emit(room, "typing", { id: p.id, seq: room.turnSeq, text: String(body.text || "").slice(0, 30) });
      return null;
    }
    case "word": {
      if (room.phase !== "play" || room.players[room.turn].id !== p.id) return "It's not your turn.";
      if (room.checking) return "Checking your last word…";
      let w = String(body.word || "").trim().toLowerCase();
      const typed = w;
      const reject = reason => { emit(room, "rejected", { id: p.id, seq: room.turnSeq, word: w, reason }); return reason; };
      const err = wordError(w, letter(room), room.used, room.said);
      if (err) return reject(err);
      const seq = room.turnSeq;
      room.checking = true;
      let res;
      try { res = await isRealWord(w); } finally { room.checking = false; }
      if (room.turnSeq !== seq || room.phase !== "play") return "Too slow!";
      if (!res.ok) {
        const fix = room.settings.autocorrect && pickFix(autocorrectCandidates(w), c => !!repeatError(c, room.used, room.said));
        if (!fix) return reject(res.source === "unavailable" ? `"${w}" isn't in the word list.` : `"${w}" isn't in the dictionary.`);
        w = fix;
      }
      const again = repeatError(w, room.used, room.said);
      if (again) return reject(again);
      room.used.push({ word: w, id: p.id });
      room.said.push(w);
      room.lastWord = { word: w, id: p.id, from: w !== typed ? typed : null };
      p.words++; room.totalWords++;
      if (room.settings.everyWord) room.letterIdx = drawLetter(room);
      if (room.settings.speedUp) room.turnLen = Math.max(3, +(room.turnLen - 0.4).toFixed(1));
      room.turn = nextAlive(room.players, room.turn);
      startTurn(room);
      return null;
    }
    case "stuck": {
      if (room.phase !== "play" || room.players[room.turn].id !== p.id) return "It's not your turn.";
      eliminate(room, room.turn, "Couldn't think of one."); return null;
    }
    case "again": {
      if (!isHost || room.phase !== "win") return "Only the host can start a new game.";
      clearTimeout(room.timer);
      for (const x of room.players.filter(x => !x.connected)) removePlayer(room, x.id);
      room.players.forEach(x => { x.alive = true; x.words = 0; });
      Object.assign(room, { phase: "lobby", used: [], said: [], lastWord: null, out: null, winner: null, createdAt: Date.now() });
      broadcast(room); return null;
    }
    case "leave": {
      if (room.phase === "lobby" || room.phase === "win") removePlayer(room, p.id);
      else {
        p.connected = false; p.left = true;
        newHostIfNeeded(room);
        if (room.phase === "play" && room.players[room.turn].id === p.id) eliminate(room, room.turn, "Left the game.", true);
        else broadcast(room);
      }
      return null;
    }
  }
  return "Unknown action.";
}

module.exports = { autocorrectCandidates };

/* ---------------- http ---------------- */
function json(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve) => {
    let s = "";
    req.on("data", c => { s += c; if (s.length > 10000) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(s || "{}")); } catch { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  try {
    if (req.method === "GET" && (p === "/" || p === "/index.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
      return fs.createReadStream(path.join(ROOT, "index.html")).pipe(res);
    }
    if (req.method === "GET" && p === "/words.txt") { // used by single-player bots
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=86400" });
      return fs.createReadStream(path.join(ROOT, "words.txt")).pipe(res);
    }
    if (p === "/api/health") return json(res, 200, { ok: true, words: WORDS.size });
    if (p === "/api/owner-check" && req.method === "POST") {
      const b = await readBody(req);
      return json(res, 200, { ok: checkOwner(req, b.ownerKey) });
    }

    if (p === "/api/check") {
      const w = String(url.searchParams.get("w") || "").trim().toLowerCase();
      if (!/^[a-z]+$/.test(w)) return json(res, 200, { ok: false, source: "format" });
      const r = await isRealWord(w);
      return json(res, 200, r.ok ? r : Object.assign({ fixes: autocorrectCandidates(w) }, r));
    }

    if (p === "/api/games" && req.method === "GET") {
      const list = [...rooms.values()].filter(r => r.phase === "lobby" && r.players.some(x => x.connected))
        .sort((a, b) => b.createdAt - a.createdAt).slice(0, 10)
        .map(r => ({ code: r.code, host: (r.players.find(x => x.id === r.hostId) || {}).name, players: r.players.length }));
      return json(res, 200, { games: list });
    }

    if (p === "/api/create" && req.method === "POST") {
      const b = await readBody(req);
      const { room, player } = createRoom(b.name, b.duck, checkOwner(req, b.ownerKey));
      return json(res, 200, { code: room.code, id: player.id, token: player.token });
    }

    if (p === "/api/join" && req.method === "POST") {
      const b = await readBody(req);
      const room = rooms.get(String(b.code || "").toUpperCase());
      if (!room) return json(res, 404, { error: "No game with that code." });
      if (b.token && playerByToken(room, b.token)) { const me = playerByToken(room, b.token); return json(res, 200, { code: room.code, id: me.id, token: me.token }); }
      if (room.phase !== "lobby") return json(res, 409, { error: "That game already started. Wait for the next one!" });
      if (room.players.length >= 12) return json(res, 409, { error: "That game is full." });
      const player = addPlayer(room, b.name, b.duck, checkOwner(req, b.ownerKey));
      broadcast(room);
      return json(res, 200, { code: room.code, id: player.id, token: player.token });
    }

    if (p === "/api/events" && req.method === "GET") {
      const room = rooms.get(String(url.searchParams.get("code") || "").toUpperCase());
      const me = room && playerByToken(room, url.searchParams.get("token"));
      if (!room || !me) return json(res, 404, { error: "Game not found." });
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
      res.write(`retry: 2000\n\n`);
      if (!room.streams.has(me.id)) room.streams.set(me.id, new Set());
      room.streams.get(me.id).add(res);
      me.connected = true; delete me.left;
      newHostIfNeeded(room);
      broadcast(room);
      const ping = setInterval(() => res.write(`: ping\n\n`), 15000);
      req.on("close", () => {
        clearInterval(ping);
        const set = room.streams.get(me.id);
        if (set) { set.delete(res); if (!set.size) room.streams.delete(me.id); }
        if (!room.streams.has(me.id) && rooms.has(room.code)) {
          // give them a moment to reconnect (page refresh, flaky wifi)
          setTimeout(() => {
            if (room.streams.has(me.id) || !room.players.includes(me)) return;
            me.connected = false;
            newHostIfNeeded(room);
            if (room.phase === "lobby") removePlayer(room, me.id); else broadcast(room);
          }, 8000);
        }
      });
      return;
    }

    if (p === "/api/action" && req.method === "POST") {
      const b = await readBody(req);
      const room = rooms.get(String(b.code || "").toUpperCase());
      const me = room && playerByToken(room, b.token);
      if (!room || !me) return json(res, 404, { error: "Game not found." });
      const err = await act(room, me, b);
      return err ? json(res, 400, { error: err }) : json(res, 200, { ok: true });
    }

    json(res, 404, { error: "Not found" });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: "Server error" });
  }
});

// Forget rooms nobody has touched for 3 hours.
setInterval(() => {
  for (const [code, r] of rooms) if (Date.now() - r.touched > 3 * 3600e3 && !r.streams.size) { clearTimeout(r.timer); rooms.delete(code); }
}, 600e3).unref();

if (require.main === module) server.listen(PORT, () => console.log(`Word Quackle running on http://localhost:${PORT}`));
