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
const DUCK_COLORS = ["#ffd23f", "#f5f1e8", "#ff9f43", "#f78fb3", "#7cc6ff", "#3ddc97", "#c792ea", "#a1887f", "#2b2d3a"];
const HATS = ["none", "crown", "cap", "bow", "party", "tophat", "flower", "beanie"];
const LIVES = [1, 2, 3, 5];
/* ---------------- owner password ----------------
   Only the person who knows the owner password can use the special sparkle duck and
   remove leaderboard scores. The repo is public, so the password itself is never
   stored: owner.json holds a salted scrypt hash made by `npm run set-password`.
   Checks are timing-safe, wrong guesses are rate-limited, and the password is never
   sent to other players. (An OWNER_KEY environment variable also works, if set.) */
const sha256 = s => crypto.createHash("sha256").update(String(s)).digest();
const OWNER_FILE = path.join(ROOT, "owner.json");
let OWNER_SCRYPT = null; // { N, r, p, salt, hash }
try {
  const m = /^scrypt:(\d+):(\d+):(\d+):([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+)$/.exec(JSON.parse(fs.readFileSync(OWNER_FILE, "utf8")).password || "");
  if (m) OWNER_SCRYPT = { N: +m[1], r: +m[2], p: +m[3], salt: Buffer.from(m[4], "base64"), hash: Buffer.from(m[5], "base64") };
} catch {}
const OWNER_ENV = process.env.OWNER_KEY || "";
const OWNER_ENV_HASH = OWNER_ENV.length >= 8 ? sha256(OWNER_ENV) : null;
const ownerConfigured = () => !!(OWNER_SCRYPT || OWNER_ENV_HASH);
console.log(ownerConfigured() ? "Owner password is set." : "No owner password set (run: npm run set-password).");
const ownerOkCache = new Set(); // sha256 of passwords already verified, so scrypt runs once
function passwordMatches(key) {
  const digest = sha256(key), tag = digest.toString("hex");
  if (ownerOkCache.has(tag)) return true;
  let ok = false;
  if (OWNER_ENV_HASH && crypto.timingSafeEqual(digest, OWNER_ENV_HASH)) ok = true;
  if (!ok && OWNER_SCRYPT) {
    const { N, r, p, salt, hash } = OWNER_SCRYPT;
    const got = crypto.scryptSync(String(key), salt, hash.length, { N, r, p, maxmem: 256 * N * r });
    ok = crypto.timingSafeEqual(got, hash);
  }
  if (ok) ownerOkCache.add(tag);
  return ok;
}
const failedOwner = new Map(); // ip -> { n, until }
let failedGlobal = { n: 0, until: 0 };
function clientIp(req) {
  // The last X-Forwarded-For hop is added by the proxy in front of us (Codespaces), so it can't be faked.
  const xff = String(req.headers["x-forwarded-for"] || "").split(",").map(s => s.trim()).filter(Boolean);
  return xff[xff.length - 1] || req.socket.remoteAddress || "?";
}
function checkOwner(req, key) {
  if (!ownerConfigured() || !key || String(key).length > 200) return false;
  const now = Date.now(), ip = clientIp(req);
  const f = failedOwner.get(ip);
  if ((f && f.n >= 5 && now < f.until) || (failedGlobal.n >= 30 && now < failedGlobal.until)) return false;
  const ok = passwordMatches(key);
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
  if (d.color === "#000" || d.color === "#000000") d = Object.assign({}, d, { color: "#2b2d3a" }); // old black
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

// Second online dictionary: Wiktionary, which knows lots of slang. A word counts if it has an English entry.
const WIKT_API = process.env.WIKT_API || "https://en.wiktionary.org/api/rest_v1/page/definition/";
// Asks one online dictionary: true = real word, false = not a word, null = couldn't tell.
async function askDictionary(url, isMatch) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(2500), headers: { "User-Agent": "WordQuackle/1.0 (word game)", Accept: "application/json" } });
    if (r.status === 404) return false;
    if (r.ok) return await isMatch(r);
  } catch {}
  return null;
}
async function isRealWord(w) {
  if (WORDS.has(w)) return { ok: true, source: "list" };
  if (apiCache.has(w)) return { ok: apiCache.get(w), source: "api" };
  if (DICT_API === "off") return { ok: false, source: "list" };
  const enc = encodeURIComponent(w);
  const asks = [
    askDictionary(DICT_API + enc, async () => true),
    askDictionary(WIKT_API + enc, async r => { const j = await r.json(); return Array.isArray(j.en) && j.en.length > 0; })
  ];
  // Ask both at once; stop as soon as either says it's a real word.
  const answers = await new Promise(resolve => {
    const out = [], n = asks.length; let done = 0;
    asks.forEach((a, i) => a.then(v => { out[i] = v; if (v === true) resolve([true]); else if (++done === n) resolve(out); }));
  });
  const ok = answers.includes(true);
  if (!ok && answers.every(v => v === null)) return { ok: false, source: "unavailable" }; // both down: trust the list only
  if (apiCache.size > 20000) apiCache.clear();
  apiCache.set(w, ok);
  return { ok, source: "api" };
}

/* Bots pick from the word list minus swears and slurs (players can still use any real word).
   bot-blocklist.txt: one entry per line; "stem*" blocks every word starting with stem. */
let BOT_WORDS_TXT = "";
function buildBotWords() {
  let exact = new Set(), stems = [];
  try {
    for (const line of fs.readFileSync(path.join(ROOT, "bot-blocklist.txt"), "utf8").split("\n")) {
      const t = line.trim().toLowerCase();
      if (!t || t.startsWith("#")) continue;
      if (t.endsWith("*")) stems.push(t.slice(0, -1)); else exact.add(t);
    }
  } catch {}
  const clean = [...WORDS].filter(w => !exact.has(w) && !stems.some(s => w.startsWith(s)));
  BOT_WORDS_TXT = clean.join("\n") + "\n";
}
buildBotWords();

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

// THE word check. Online games, ranked runs and single player all use this, so every
// mode accepts exactly the same words (same list, same autocorrect, same repeat rule).
async function judgeWord(raw, { letter, used = [], said = [], autocorrect = true, repeatWhere = "round" }) {
  let w = String(raw || "").trim().toLowerCase();
  const typed = w;
  const err = wordError(w, letter, used, said, repeatWhere);
  if (err) return { error: err };
  const res = await isRealWord(w);
  if (!res.ok) {
    const fix = autocorrect && pickFix(autocorrectCandidates(w), c => !!repeatError(c, used, said));
    if (!fix) return { error: res.source === "unavailable" ? `"${w}" isn't in the word list.` : `"${w}" isn't in the dictionary.` };
    w = fix;
  }
  return { word: w, from: w !== typed ? typed : null };
}

function wordError(w, letter, used, said = [], repeatWhere = "round") {
  if (!w) return "Type a word first.";
  if (!/^[a-z]+$/.test(w)) return "Letters only, one word.";
  if (w[0] !== letter.toLowerCase()) return `It has to start with ${letter}.`;
  if (w.length < 2) return "Needs at least 2 letters.";
  return repeatError(w, used, said, repeatWhere);
}
function repeatError(w, used, said, repeatWhere = "round") {
  if (used.some(u => (u.word || u) === w)) return `"${w}" was already said!`;
  if (said.includes(w)) return repeatWhere === "run" ? `You already used "${w}" this run!` : `"${w}" was said in an earlier round!`;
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
    settings: { mode: "classic", time: 8, lives: 3, speedUp: true, skipHard: false, startLetter: "random", inOrder: false, everyWord: false, autocorrect: true },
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
// Lava mode always skips Q, X and Z (everyone types at once, so hard letters would stall the game).
const skipsHard = room => !!(room.settings.skipHard || room.settings.mode === "lava");
function drawLetter(room) {
  const n = letterList(skipsHard(room)).length;
  const cur = room.letterIdx % n;
  if (!room.deck || !room.deck.length) {
    room.deck = [...Array(n).keys()].filter(i => i !== cur);
    for (let i = room.deck.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [room.deck[i], room.deck[j]] = [room.deck[j], room.deck[i]]; }
  }
  return room.deck.pop();
}
// The letter for the next round: A-to-Z order only if the host turned it on.
const nextRoundLetter = room => (room.settings.inOrder && !room.settings.everyWord) ? room.letterIdx + 1 : drawLetter(room);
const letter = room => { const ls = letterList(skipsHard(room)); return ls[room.letterIdx % ls.length]; };

function publicState(room) {
  return {
    code: room.code, hostId: room.hostId, phase: room.phase, settings: room.settings,
    players: room.players.map(({ token, owner, checking, ...p }) => p),
    letter: letter(room),
    round: room.round, turn: room.turn, turnLen: room.turnLen, turnSeq: room.turnSeq, deadline: room.deadline,
    used: room.used, said: room.said, lastWord: room.lastWord, out: room.out, winner: room.winner, totalWords: room.totalWords,
    lava: room.lava || null, lavaStart: room.lavaStart || 0,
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
  setTimer(room, INTRO_MS, () => room.settings.mode === "lava" ? startLava(room) : startTurn(room, true));
  broadcast(room);
}

/* ---------------- lava mode ----------------
   Fixed rules: everyone types at the same time on one letter. Every real word stacks
   bricks under your duck (1 per letter, +2 for 7-9 letters, +5 for 10+). The lava starts
   20 bricks below everyone and rises about 1 brick a second, a little faster all the time,
   so standing still gets you caught in about 20 seconds. Whoever the lava catches is out,
   and then the letter changes. Last duck standing wins. Words can't be repeated all game. */
const LAVA = { start: 20, speed0: 1, accel: 1 / 45, tickMs: 200, syncMs: 1000 };
const bricksFor = w => w.length + (w.length >= 10 ? 5 : w.length >= 7 ? 2 : 0);
function startLava(room) {
  room.phase = "lava";
  room.lavaStart = Date.now();
  room.lava = { level: 0, speed: LAVA.speed0, at: room.lavaStart };
  room.lastSync = 0;
  clearInterval(room.lavaTimer);
  room.lavaTimer = setInterval(() => lavaTick(room), LAVA.tickMs);
  broadcast(room);
}
function lavaTick(room) {
  if (room.phase !== "lava") return clearInterval(room.lavaTimer);
  const now = Date.now(), L = room.lava;
  const speed = LAVA.speed0 + ((now - room.lavaStart) / 1000) * LAVA.accel;
  L.level += speed * (now - L.at) / 1000; L.speed = speed; L.at = now;
  const caught = room.players.filter(p => p.alive && p.h <= L.level);
  if (caught.length) {
    for (const p of caught) { p.alive = false; emit(room, "lavaOut", { id: p.id, name: p.name, letter: letter(room) }); }
    const left = room.players.filter(p => p.alive);
    if (left.length <= 1) {
      clearInterval(room.lavaTimer);
      room.phase = "win";
      // if the last ducks fell in together, the highest one wins
      room.winner = left[0] ? left[0].id : caught.slice().sort((a, b) => b.h - a.h)[0].id;
      return broadcast(room);
    }
    room.letterIdx = drawLetter(room); room.round++; // someone's out: new letter
    return broadcast(room);
  }
  if (now - room.lastSync >= LAVA.syncMs) { room.lastSync = now; broadcast(room); }
}
async function lavaWord(room, p, raw) {
  if (room.phase !== "lava") return "The lava isn't rising right now.";
  if (!p.alive) return "You're out. Watch the others!";
  if (p.checking) return "Checking your last word…";
  p.checking = true;
  let j;
  try { j = await judgeWord(raw, { letter: letter(room), said: room.said, autocorrect: room.settings.autocorrect !== false }); }
  finally { p.checking = false; }
  if (room.phase !== "lava" || !p.alive) return "Too late, the lava got you!";
  if (j.error) return j.error;
  if (room.said.includes(j.word)) return `"${j.word}" was already said!`;
  const bricks = bricksFor(j.word);
  room.said.push(j.word);
  p.h += bricks; p.words++; room.totalWords++;
  p.lastWord = { word: j.word, bricks, from: j.from, at: Date.now() };
  broadcast(room);
  return null;
}

function startTurn(room, fresh) {
  room.phase = "play";
  room.turnSeq++;
  const p = room.players[room.turn];
  // A player who has left gets a short grace period instead of the full clock.
  const ms = p.connected ? room.turnLen * 1000 : Math.min(room.turnLen * 1000, 3000);
  room.deadline = Date.now() + ms;
  const seq = room.turnSeq;
  setTimer(room, ms + 250, () => {
    if (room.turnSeq !== seq || room.phase !== "play") return;
    // Out of time while their word is still being checked: wait for the answer before deciding.
    if (room.checking) { room.expiredSeq = seq; return; }
    eliminate(room, room.turn, p.connected ? "Time ran out." : "Left the game.", !p.connected);
  });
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
  if (!room.players.length) { clearTimeout(room.timer); clearInterval(room.lavaTimer); rooms.delete(room.code); return; }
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
      if (s.mode === "classic" || s.mode === "lava") room.settings.mode = s.mode;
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
      room.players.forEach(x => { x.alive = true; x.words = 0; x.lives = room.settings.lives; x.h = LAVA.start; x.lastWord = null; delete x.spectator; });
      const lavaMode = room.settings.mode === "lava";
      Object.assign(room, { deck: [], letterIdx: lavaMode ? crypto.randomInt(letterList(true).length) : startIndex(room.settings), round: 1, lava: null, turn: 0, used: [], said: [], lastWord: null, out: null, winner: null, totalWords: 0 });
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
    case "lavaword": return lavaWord(room, p, body.word);
    case "word": {
      if (room.phase !== "play" || room.players[room.turn].id !== p.id) return "It's not your turn.";
      if (room.checking) return "Checking your last word…";
      const typed = String(body.word || "").trim().toLowerCase();
      const reject = reason => { emit(room, "rejected", { id: p.id, seq: room.turnSeq, word: typed, reason }); return reason; };
      const seq = room.turnSeq;
      room.checking = true;
      let j;
      try { j = await judgeWord(typed, { letter: letter(room), used: room.used, said: room.said, autocorrect: room.settings.autocorrect }); }
      finally { room.checking = false; }
      if (room.turnSeq !== seq || room.phase !== "play") return "Too slow!";
      const expired = room.expiredSeq === seq;
      // If the clock ran out during the check, only a word that isn't real costs a life.
      const failed = j.error || repeatError(j.word, room.used, room.said);
      if (failed) {
        reject(failed);
        if (expired) eliminate(room, room.turn, `Time ran out, and ${failed.charAt(0).toLowerCase() + failed.slice(1)}`);
        return failed;
      }
      const w = j.word;
      room.used.push({ word: w, id: p.id });
      room.said.push(w);
      room.lastWord = { word: w, id: p.id, from: j.from };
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
      clearTimeout(room.timer); clearInterval(room.lavaTimer); room.lava = null;
      for (const x of room.players.filter(x => !x.connected)) removePlayer(room, x.id);
      room.players.forEach(x => { x.alive = true; x.words = 0; delete x.spectator; });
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

/* ---------------- survival leaderboard ----------------
   Ranked survival runs are refereed here, not in the browser: the server picks the
   letters, runs the clock and checks every word, so a score can't be made up.
   Ranked rules: 12s to start, 0.4s faster per word (never below 2.5s), a random
   start letter, a new random letter after every word, Q/X/Z skipped, autocorrect on.
   RULES is bumped whenever these change, so old scores don't mix with new ones. */
const RULES = 2;
const LB_FILE = process.env.LEADERBOARD_FILE || path.join(ROOT, "leaderboard.json");
const LB_MAX = 50;
const RUN = { startDelay: 3000, time: 12, step: 0.4, min: 2.5, perLetter: 1, skipHard: true, grace: 600 };
let leaderboard = [];
try { leaderboard = JSON.parse(fs.readFileSync(LB_FILE, "utf8")); if (!Array.isArray(leaderboard)) leaderboard = []; } catch {}
leaderboard = leaderboard.filter(e => e.rules === RULES); // scores from older rules are retired
function saveLeaderboard() {
  const tmp = LB_FILE + ".tmp";
  fs.writeFile(tmp, JSON.stringify(leaderboard), err => { if (!err) fs.rename(tmp, LB_FILE, () => {}); });
}
const publicBoard = (n = 20) => leaderboard.slice(0, n).map(({ id, name, duck, words, letters, at }) => ({ id, name, duck, words, letters, at }));

const runs = new Map(); // runId -> run
const runStarts = new Map(); // ip -> [timestamps]
function runState(run) {
  return { runId: run.id, letter: letter(run), words: run.words, turnLen: run.turnLen, deadline: run.deadline, serverNow: Date.now(), over: !!run.result };
}
function armRunTimer(run) {
  clearTimeout(run.timer);
  run.timer = setTimeout(() => {
    if (run.checking) { run.expired = true; return; } // wait for the word being checked
    finishRun(run, "Time ran out.");
  }, Math.max(0, run.deadline - Date.now()) + RUN.grace);
}
function finishRun(run, reason) {
  if (run.result) return run.result;
  clearTimeout(run.timer);
  let rank = null;
  if (run.words > 0) {
    const entry = { rules: RULES, id: run.id, name: run.name, duck: run.duck, words: run.words, letters: run.lettersSeen, at: Date.now() };
    leaderboard.push(entry);
    leaderboard.sort((a, b) => b.words - a.words || b.letters - a.letters || a.at - b.at);
    leaderboard = leaderboard.slice(0, LB_MAX);
    const i = leaderboard.indexOf(entry);
    if (i >= 0) { rank = i + 1; saveLeaderboard(); }
  }
  run.result = { over: true, reason, words: run.words, letters: run.lettersSeen, rank, leaderboard: publicBoard(10) };
  setTimeout(() => runs.delete(run.id), 60e3);
  return run.result;
}
function startRun(req, b) {
  const ip = clientIp(req), now = Date.now();
  const recent = (runStarts.get(ip) || []).filter(t => now - t < 60e3);
  if (recent.length >= 10) return { error: "Too many runs at once. Wait a minute and try again." };
  recent.push(now); runStarts.set(ip, recent);
  const run = {
    id: crypto.randomBytes(8).toString("hex"), token: crypto.randomBytes(16).toString("hex"),
    name: cleanName(b.name), duck: cleanDuck(b.duck, checkOwner(req, b.ownerKey)),
    settings: { skipHard: RUN.skipHard }, deck: [], letterIdx: crypto.randomInt(letterList(RUN.skipHard).length),
    words: 0, letterWords: 0, lettersSeen: 1, said: [], turnLen: RUN.time, checking: false,
    startsAt: now + RUN.startDelay, deadline: now + RUN.startDelay + RUN.time * 1000, result: null, timer: null
  };
  runs.set(run.id, run);
  armRunTimer(run);
  return Object.assign({ token: run.token, startsAt: run.startsAt }, runState(run));
}
async function runWord(run, raw) {
  if (run.result) return run.result;
  const now = Date.now();
  if (now < run.startsAt) return { error: "Wait for the countdown!" };
  if (now > run.deadline + RUN.grace) return finishRun(run, "Time ran out.");
  if (run.checking) return { error: "Checking your last word…" };
  run.checking = true;
  let j;
  try { j = await judgeWord(raw, { letter: letter(run), said: run.said, autocorrect: true, repeatWhere: "run" }); }
  finally { run.checking = false; }
  if (run.result) return run.result;
  const failed = j.error || (run.said.includes(j.word) ? `You already used "${j.word}" this run!` : null);
  if (failed) return run.expired ? finishRun(run, "Time ran out.") : { error: failed };
  run.expired = false;
  const w = j.word, typed = j.from || w;
  run.said.push(w); run.words++;
  run.turnLen = Math.max(RUN.min, +(run.turnLen - RUN.step).toFixed(1));
  if (++run.letterWords >= RUN.perLetter) { run.letterWords = 0; run.letterIdx = drawLetter(run); run.lettersSeen++; }
  run.deadline = Date.now() + run.turnLen * 1000;
  armRunTimer(run);
  return Object.assign({ ok: true, word: w, from: w !== typed ? typed : null }, runState(run));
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
    if (req.method === "GET" && p === "/bot-words.txt") { // single-player bots' vocabulary (no swears or slurs)
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache" });
      return res.end(BOT_WORDS_TXT);
    }
    if (req.method === "GET" && p === "/words.txt") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache" });
      return fs.createReadStream(path.join(ROOT, "words.txt")).pipe(res);
    }
    if (p === "/api/health") return json(res, 200, { ok: true, words: WORDS.size });
    if (p === "/api/owner-check" && req.method === "POST") {
      const b = await readBody(req);
      return json(res, 200, { ok: checkOwner(req, b.ownerKey) });
    }

    if (p === "/api/judge" && req.method === "POST") { // single player uses the same check as online
      const b = await readBody(req);
      const letterOk = /^[A-Z]$/.test(b.letter);
      const strs = a => (Array.isArray(a) ? a : []).slice(0, 5000).map(String);
      if (!letterOk) return json(res, 400, { error: "Bad letter." });
      return json(res, 200, await judgeWord(b.word, { letter: b.letter, used: strs(b.used), said: strs(b.said), autocorrect: b.autocorrect !== false, repeatWhere: b.repeatWhere === "run" ? "run" : "round" }));
    }
    if (p === "/api/check") {
      const w = String(url.searchParams.get("w") || "").trim().toLowerCase();
      if (!/^[a-z]+$/.test(w)) return json(res, 200, { ok: false, source: "format" });
      const r = await isRealWord(w);
      return json(res, 200, r.ok ? r : Object.assign({ fixes: autocorrectCandidates(w) }, r));
    }

    if (p === "/api/leaderboard" && req.method === "GET") return json(res, 200, { leaderboard: publicBoard(20) });
    if (p === "/api/leaderboard/remove" && req.method === "POST") {
      const b = await readBody(req);
      if (!checkOwner(req, b.ownerKey)) return json(res, 403, { error: "Only the owner can remove scores." });
      leaderboard = leaderboard.filter(e => e.id !== b.id); saveLeaderboard();
      return json(res, 200, { leaderboard: publicBoard(20) });
    }
    if (p.startsWith("/api/run/") && req.method === "POST") {
      const b = await readBody(req);
      if (p === "/api/run/start") { const r = startRun(req, b); return json(res, r.error ? 429 : 200, r); }
      const run = runs.get(String(b.runId || ""));
      if (!run || run.token !== b.token) return json(res, 404, { error: "That run has ended." });
      if (p === "/api/run/word") { const r = await runWord(run, b.word); return json(res, r.error ? 400 : 200, r); }
      if (p === "/api/run/end") return json(res, 200, finishRun(run, b.reason === "stuck" ? "Couldn't think of one." : "Run ended."));
      return json(res, 404, { error: "Not found" });
    }

    if (p === "/api/games" && req.method === "GET") {
      // Open lobbies first, then games in progress (joining one means watching until the next game).
      const list = [...rooms.values()].filter(r => r.players.some(x => x.connected) && r.players.length < 12)
        .sort((a, b) => (a.phase !== "lobby") - (b.phase !== "lobby") || b.createdAt - a.createdAt).slice(0, 10)
        .map(r => ({ code: r.code, host: (r.players.find(x => x.id === r.hostId) || {}).name, players: r.players.length, inProgress: r.phase !== "lobby" }));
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
      if (room.players.length >= 12) return json(res, 409, { error: "That game is full." });
      const player = addPlayer(room, b.name, b.duck, checkOwner(req, b.ownerKey));
      // Joining mid-game: you're added already out, and watch until the next game starts.
      // (Added at the end of the list, so nobody's turn order changes.)
      if (["intro", "play", "out"].includes(room.phase)) { player.spectator = true; player.alive = false; player.lives = 0; }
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
  for (const [code, r] of rooms) if (Date.now() - r.touched > 3 * 3600e3 && !r.streams.size) { clearTimeout(r.timer); clearInterval(r.lavaTimer); rooms.delete(code); }
}, 600e3).unref();

if (require.main === module) server.listen(PORT, () => console.log(`Word Quackle running on http://localhost:${PORT}`));
