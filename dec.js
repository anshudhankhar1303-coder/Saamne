// Saamne - Phase 1 server: Google login, profiles, opposite-gender matching,
// chat, skip, 13-message unlock, photo send, report/block.
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { MongoClient } = require('mongodb');
const { Server } = require('socket.io');
const { OAuth2Client } = require('google-auth-library');

// ---------- Config ----------
const PORT = process.env.PORT || 3000;
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UNLOCK_TOTAL = 13;      // total messages (both sides together) needed
const UNLOCK_MIN_EACH = 3;    // each person must have sent at least this many
const MAX_MSG_LEN = 500;
const MAX_PHOTO_CHARS = 2_500_000;
const REPORTS_TO_BAN = 3;     // distinct reporters before auto-ban
const REMATCH_COOLDOWN_MS = 120_000;
const MONGODB_URI = process.env.MONGODB_URI || '';

// ---------- Database ----------
// Uses MongoDB Atlas when MONGODB_URI is set. Falls back to a local JSON file otherwise.
// Everything is kept in memory for speed; changes are written through to the database.
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'db.json');
let db = { users: {}, sessions: {}, reports: [] };
const col = {};
let saveTimer = null;
function saveFile() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(DB_FILE, JSON.stringify(db), () => {}), 500);
}
function saveUser(u) {
  if (col.users) { const { id, ...rest } = u; col.users.replaceOne({ _id: id }, rest, { upsert: true }).catch(e => console.error('saveUser', e.message)); }
  else saveFile();
}
function saveSession(token, uid) {
  if (col.sessions) col.sessions.replaceOne({ _id: token }, { uid }, { upsert: true }).catch(e => console.error('saveSession', e.message));
  else saveFile();
}
function saveReport(r) {
  if (col.reports) col.reports.insertOne({ ...r }).catch(e => console.error('saveReport', e.message));
  else saveFile();
}
async function initDb() {
  if (MONGODB_URI) {
    try {
      const client = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
      await client.connect();
      const d = client.db('saamne');
      col.users = d.collection('users');
      col.sessions = d.collection('sessions');
      col.reports = d.collection('reports');
      for (const doc of await col.users.find().toArray()) { const { _id, ...rest } = doc; db.users[_id] = { ...rest, id: _id }; }
      for (const doc of await col.sessions.find().toArray()) db.sessions[doc._id] = doc.uid;
      db.reports = (await col.reports.find().toArray()).map(({ _id, ...r }) => r);
      console.log('MongoDB connected: ' + Object.keys(db.users).length + ' users loaded');
      return;
    } catch (e) {
      console.error('MongoDB connection failed, using local file instead:', e.message);
      delete col.users; delete col.sessions; delete col.reports;
    }
  }
  try { db = Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (_) {}
}

// ---------- App ----------
const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 3e6 });
const oauth = new OAuth2Client(GOOGLE_CLIENT_ID);

app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.get('/healthz', (_, res) => res.send('ok'));
app.get('/api/config', (_, res) => res.json({ clientId: GOOGLE_CLIENT_ID }));

function publicUser(u) {
  return { id: u.id, name: u.name, picture: u.picture, profile: u.profile };
}
function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  const uid = db.sessions[token];
  const u = uid && db.users[uid];
  if (!u) return res.status(401).json({ error: 'Please log in again.' });
  if (u.banned) return res.status(403).json({ error: 'This account has been suspended.' });
  req.user = u;
  next();
}

app.post('/api/login', async (req, res) => {
  try {
    if (!GOOGLE_CLIENT_ID) return res.status(500).json({ error: 'Server is missing GOOGLE_CLIENT_ID.' });
    const ticket = await oauth.verifyIdToken({ idToken: String(req.body.credential || ''), audience: GOOGLE_CLIENT_ID });
    const p = ticket.getPayload();
    if (!p.email_verified) return res.status(400).json({ error: 'Your Google email is not verified.' });
    let u = db.users[p.sub];
    if (!u) {
      u = db.users[p.sub] = { id: p.sub, email: p.email, name: p.given_name || p.name || 'User', picture: p.picture || '', profile: null, banned: false, blocked: [], createdAt: Date.now() };
    }
    u.picture = p.picture || u.picture;
    if (u.banned) return res.status(403).json({ error: 'This account has been suspended.' });
    const token = crypto.randomBytes(32).toString('hex');
    db.sessions[token] = u.id;
    saveUser(u);
    saveSession(token, u.id);
    res.json({ session: token, user: publicUser(u) });
  } catch (e) {
    res.status(401).json({ error: 'Google login failed. Try again.' });
  }
});

app.get('/api/me', auth, (req, res) => res.json({ user: publicUser(req.user) }));

app.post('/api/profile', auth, (req, res) => {
  const { name, gender, age, adult } = req.body || {};
  const n = String(name || '').trim();
  const a = parseInt(age, 10);
  if (n.length < 2 || n.length > 20) return res.status(400).json({ error: 'Name must be 2 to 20 characters.' });
  if (!['male', 'female'].includes(gender)) return res.status(400).json({ error: 'Choose your gender.' });
  if (!adult || !(a >= 18 && a <= 80)) return res.status(400).json({ error: 'You must be 18 or older to use this site.' });
  req.user.profile = { name: n, gender, age: a };
  saveUser(req.user);
  const o = online.get(req.user.id);
  if (o) { o.socket.emit('profile_updated'); broadcastCounts(); }
  res.json({ user: publicUser(req.user) });
});

// ---------- Realtime state ----------
const online = new Map();      // uid -> { socket, state: 'idle'|'waiting'|'chatting', roomId, last: 0, avoid: Map }
const waiting = { male: [], female: [] };
const rooms = new Map();       // roomId -> { a, b, sent: {a:0,b:0}, unlocked }

function broadcastCounts() {
  let male = 0, female = 0;
  for (const [uid] of online) {
    const g = db.users[uid] && db.users[uid].profile && db.users[uid].profile.gender;
    if (g === 'male') male++; else if (g === 'female') female++;
  }
  io.emit('counts', { male, female });
}

function partnerCard(u, revealPhoto) {
  return { name: u.profile.name, age: u.profile.age, gender: u.profile.gender, picture: revealPhoto ? u.picture : '' };
}

function removeFromQueues(uid) {
  for (const g of ['male', 'female']) {
    const i = waiting[g].indexOf(uid);
    if (i >= 0) waiting[g].splice(i, 1);
  }
}

function endRoom(uid, notifyPartner) {
  const me = online.get(uid);
  if (!me || !me.roomId) return null;
  const room = rooms.get(me.roomId);
  rooms.delete(me.roomId);
  me.roomId = null;
  me.state = 'idle';
  if (!room) return null;
  const pid = room.a === uid ? room.b : room.a;
  const p = online.get(pid);
  if (p) {
    p.roomId = null;
    p.state = 'idle';
    if (notifyPartner) p.socket.emit('partner_left');
  }
  me.avoid.set(pid, Date.now());
  if (p) p.avoid.set(uid, Date.now());
  return pid;
}

function recentlyMet(a, b) {
  const t1 = online.get(a).avoid.get(b) || 0;
  const t2 = (online.get(b) && online.get(b).avoid.get(a)) || 0;
  return Date.now() - Math.max(t1, t2) < REMATCH_COOLDOWN_MS;
}

function startChat(aId, bId) {
  const roomId = crypto.randomBytes(8).toString('hex');
  rooms.set(roomId, { a: aId, b: bId, sent: { [aId]: 0, [bId]: 0 }, unlocked: false });
  const A = online.get(aId), B = online.get(bId);
  A.roomId = B.roomId = roomId;
  A.state = B.state = 'chatting';
  A.socket.emit('matched', { partner: partnerCard(db.users[bId], false), need: UNLOCK_TOTAL });
  B.socket.emit('matched', { partner: partnerCard(db.users[aId], false), need: UNLOCK_TOTAL });
}

function findPartner(uid) {
  const me = online.get(uid);
  const u = db.users[uid];
  if (!me || !u || !u.profile || u.banned) return;
  if (me.state === 'chatting') return;
  const g = u.profile.gender;
  const opp = g === 'male' ? 'female' : 'male';
  removeFromQueues(uid);
  const q = waiting[opp];
  for (let i = 0; i < q.length; i++) {
    const oid = q[i];
    const o = online.get(oid);
    const ou = db.users[oid];
    if (!o || o.state !== 'waiting' || !ou) { q.splice(i, 1); i--; continue; }
    if (oid === uid || u.blocked.includes(oid) || ou.blocked.includes(uid) || recentlyMet(uid, oid)) continue;
    q.splice(i, 1);
    startChat(uid, oid);
    return;
  }
  waiting[g].push(uid);
  me.state = 'waiting';
  me.socket.emit('searching');
}

// ---------- Games ----------
const WIN = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
function gameView(room, uid) {
  const g = room.game;
  let winner = null;
  if (g.over) winner = g.winner === 'draw' ? 'draw' : (g.winner === uid ? 'me' : 'them');
  return { type: 'ttt', board: g.board, mine: g.marks[uid], yourTurn: !g.over && g.turn === uid, over: g.over, winner, line: g.line };
}
function sendGame(room) {
  for (const id of [room.a, room.b]) {
    const o = online.get(id);
    if (o) o.socket.emit('game_state', gameView(room, id));
  }
}
function closeGame(room) {
  room.game = null;
  for (const id of [room.a, room.b]) {
    const o = online.get(id);
    if (o) o.socket.emit('game_state', { closed: true });
  }
}

io.use((socket, next) => {
  const uid = db.sessions[socket.handshake.auth && socket.handshake.auth.session];
  const u = uid && db.users[uid];
  if (!u || u.banned) return next(new Error('auth'));
  socket.data.uid = uid;
  next();
});

io.on('connection', (socket) => {
  const uid = socket.data.uid;
  const old = online.get(uid);
  if (old) { endRoom(uid, true); removeFromQueues(uid); old.socket.emit('replaced'); old.socket.disconnect(true); }
  online.set(uid, { socket, state: 'idle', roomId: null, last: 0, avoid: old ? old.avoid : new Map() });
  socket.emit('counts', countsNow());
  broadcastCounts();

  const me = () => online.get(uid);
  const roomOf = () => { const m = me(); return m && m.roomId ? rooms.get(m.roomId) : null; };
  const partnerId = (room) => (room.a === uid ? room.b : room.a);

  socket.on('find', () => findPartner(uid));

  socket.on('skip', () => {
    endRoom(uid, true);
    removeFromQueues(uid);
    findPartner(uid);
  });

  socket.on('stop', () => {
    endRoom(uid, true);
    removeFromQueues(uid);
    const m = me(); if (m) m.state = 'idle';
  });

  socket.on('typing', () => {
    const room = roomOf(); if (!room) return;
    const p = online.get(partnerId(room)); if (p) p.socket.emit('typing');
  });

  socket.on('msg', (text) => {
    const room = roomOf(); const m = me(); if (!room || !m) return;
    text = String(text || '').trim().slice(0, MAX_MSG_LEN);
    if (!text) return;
    const now = Date.now();
    if (now - m.last < 350) return;
    m.last = now;
    const p = online.get(partnerId(room));
    if (p) p.socket.emit('msg', text);
    room.sent[uid]++;
    const total = room.sent[room.a] + room.sent[room.b];
    const eachOk = room.sent[room.a] >= UNLOCK_MIN_EACH && room.sent[room.b] >= UNLOCK_MIN_EACH;
    if (!room.unlocked) {
      if (total >= UNLOCK_TOTAL && eachOk) {
        room.unlocked = true;
        for (const id of [room.a, room.b]) {
          const o = online.get(id);
          const other = db.users[id === room.a ? room.b : room.a];
          if (o) o.socket.emit('unlocked', { partner: partnerCard(other, true) });
        }
      } else {
        for (const id of [room.a, room.b]) {
          const o = online.get(id); if (o) o.socket.emit('progress', { total: Math.min(total, UNLOCK_TOTAL), need: UNLOCK_TOTAL });
        }
      }
    }
  });

  socket.on('photo', (data) => {
    const room = roomOf(); const m = me();
    if (!room || !room.unlocked || !m) return;
    if (typeof data !== 'string' || data.length > MAX_PHOTO_CHARS || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(data)) {
      return socket.emit('notice', 'That photo could not be sent. Try a smaller image.');
    }
    const now = Date.now();
    if (now - m.last < 1500) return;
    m.last = now;
    const p = online.get(partnerId(room));
    if (p) p.socket.emit('photo', data);
    socket.emit('photo_sent');
  });

  socket.on('report', (reason) => {
    const room = roomOf(); if (!room) return;
    const pid = partnerId(room);
    const rep = { by: uid, against: pid, reason: String(reason || '').slice(0, 200), at: Date.now() };
    db.reports.push(rep);
    saveReport(rep);
    const reporters = new Set(db.reports.filter(r => r.against === pid).map(r => r.by));
    const target = db.users[pid];
    if (target && reporters.size >= REPORTS_TO_BAN) {
      target.banned = true;
      saveUser(target);
      const t = online.get(pid);
      if (t) { t.socket.emit('banned'); t.socket.disconnect(true); }
    }
    const u = db.users[uid];
    if (!u.blocked.includes(pid)) u.blocked.push(pid);
    saveUser(u);
    socket.emit('notice', 'Report sent. You will not be matched with this person again.');
    endRoom(uid, true);
    removeFromQueues(uid);
    findPartner(uid);
  });

  socket.on('block', () => {
    const room = roomOf(); if (!room) return;
    const pid = partnerId(room);
    const u = db.users[uid];
    if (!u.blocked.includes(pid)) u.blocked.push(pid);
    saveUser(u);
    endRoom(uid, true);
    removeFromQueues(uid);
    findPartner(uid);
  });

  socket.on('game_invite', (type) => {
    const room = roomOf(); if (!room || type !== 'ttt') return;
    if (room.game && !room.game.over) return;
    if (room.invite && room.invite.from !== uid) return;
    if (room.game) closeGame(room);
    room.invite = { type, from: uid };
    const p = online.get(partnerId(room)); if (p) p.socket.emit('game_invite', type);
    socket.emit('notice', 'Invite sent. Waiting for your partner...');
  });

  socket.on('game_reply', (accept) => {
    const room = roomOf(); if (!room || !room.invite || room.invite.from === uid) return;
    const from = room.invite.from;
    room.invite = null;
    if (!accept) {
      const inv = online.get(from); if (inv) inv.socket.emit('notice', 'Your partner said no to the game.');
      return;
    }
    const first = Math.random() < 0.5 ? room.a : room.b;
    const other = first === room.a ? room.b : room.a;
    room.game = { type: 'ttt', board: Array(9).fill(null), marks: { [first]: 'X', [other]: 'O' }, turn: first, over: false, winner: null, line: [] };
    sendGame(room);
  });

  socket.on('game_move', (i) => {
    const room = roomOf(); const g = room && room.game;
    if (!g || g.over || g.turn !== uid || !Number.isInteger(i) || i < 0 || i > 8 || g.board[i]) return;
    const mark = g.marks[uid];
    g.board[i] = mark;
    const line = WIN.find(l => l.every(k => g.board[k] === mark));
    if (line) { g.over = true; g.winner = uid; g.line = line; }
    else if (g.board.every(Boolean)) { g.over = true; g.winner = 'draw'; }
    else g.turn = partnerId(room);
    sendGame(room);
  });

  socket.on('game_close', () => {
    const room = roomOf(); if (!room || !room.game) return;
    closeGame(room);
  });

  socket.on('disconnect', () => {
    const m = online.get(uid);
    if (!m || m.socket !== socket) return;
    endRoom(uid, true);
    removeFromQueues(uid);
    online.delete(uid);
    broadcastCounts();
  });
});

function countsNow() {
  let male = 0, female = 0;
  for (const [uid] of online) {
    const g = db.users[uid] && db.users[uid].profile && db.users[uid].profile.gender;
    if (g === 'male') male++; else if (g === 'female') female++;
  }
  return { male, female };
}

initDb().then(() => server.listen(PORT, () => console.log('Saamne running on port ' + PORT)));
