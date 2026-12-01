'use strict';
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');
const { AccessToken, RoomServiceClient } = require('livekit-server-sdk');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: false }, maxHttpBufferSize: 1e5 });
app.use(express.json({ limit: '20kb' }));
app.use(express.static('public', { extensions: ['html'] }));

const PORT = process.env.PORT || 3000;
const STUDENT_CODE = process.env.STUDENT_CODE || '123456';
const TEACHER_CODE = process.env.TEACHER_CODE || '7710';
// LiveKit Build currently allows 100 concurrent participants total; reserve one seat for the teacher.
const MAX_STUDENTS = Math.min(99, Math.max(1, Number(process.env.MAX_STUDENTS || 99)));
const MAX_SPEAKERS = 4;
const ROOM_NAME = 'madrese-plus-main-class';
const LIVEKIT_URL = process.env.LIVEKIT_URL || '';
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || '';
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || '';
const livekitReady = Boolean(LIVEKIT_URL && LIVEKIT_API_KEY && LIVEKIT_API_SECRET);
const roomService = livekitReady ? new RoomServiceClient(LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET) : null;

// Demo-grade in-memory state. A database is needed for durable history and multi-instance hosting.
const sessions = new Map();
const participants = new Map(); // sessionId -> participant
const messages = [];
const speakingQueue = [];
const approvedSpeakers = new Set();
let teacherSessionId = null;
let chatEnabled = false;

const cleanName = value => String(value || '').trim().replace(/[<>\u0000-\u001f]/g, '').slice(0, 32);
const publicPeople = () => [...participants.values()].map(p => ({ id: p.id, name: p.name, role: p.role, speaking: approvedSpeakers.has(p.id), waiting: speakingQueue.includes(p.id), online: Boolean(p.socketId) }));
function stateForClient() {
  return { people: publicPeople(), messages: messages.slice(-80), queue: speakingQueue.map(id => ({ id, name: participants.get(id)?.name || 'کاربر' })), speakers: [...approvedSpeakers].map(id => ({ id, name: participants.get(id)?.name || 'کاربر' })), chatEnabled, maxStudents: MAX_STUDENTS, maxSpeakers: MAX_SPEAKERS, videoReady: livekitReady };
}
function broadcastState() { io.emit('class-state', stateForClient()); }
function getSession(req) { return sessions.get(String(req.body?.sessionId || req.query?.sessionId || '')); }
function teacherOnly(socket) { return socket.data.person?.role === 'teacher'; }
function removePerson(id) {
  const p = participants.get(id);
  if (!p) return;
  participants.delete(id); sessions.delete(id);
  const qi = speakingQueue.indexOf(id); if (qi >= 0) speakingQueue.splice(qi, 1);
  approvedSpeakers.delete(id);
  if (teacherSessionId === id) { teacherSessionId = null; chatEnabled = false; }
}

app.get('/api/health', (_req, res) => res.json({ ok: true, videoReady: livekitReady, room: ROOM_NAME }));
app.post('/api/join', (req, res) => {
  const name = cleanName(req.body?.name);
  const code = String(req.body?.code || '').trim();
  if (name.length < 2) return res.status(400).json({ error: 'نام باید حداقل ۲ حرف داشته باشد.' });
  const role = code === TEACHER_CODE ? 'teacher' : code === STUDENT_CODE ? 'student' : null;
  if (!role) return res.status(401).json({ error: 'کد ورود درست نیست.' });
  if (role === 'teacher' && teacherSessionId && participants.has(teacherSessionId)) return res.status(409).json({ error: 'معلم دیگری هم‌اکنون وارد کلاس است.' });
  if (role === 'student' && [...participants.values()].filter(p => p.role === 'student').length >= MAX_STUDENTS) return res.status(403).json({ error: 'ظرفیت کلاس تکمیل است.' });
  const id = crypto.randomUUID();
  const person = { id, name, role, socketId: null, joinedAt: Date.now() };
  sessions.set(id, person); participants.set(id, person);
  if (role === 'teacher') teacherSessionId = id;
  res.json({ sessionId: id, person: { id, name, role }, videoReady: livekitReady });
  broadcastState();
});

app.post('/api/token', async (req, res) => {
  const person = getSession(req);
  if (!person || !participants.has(person.id)) return res.status(401).json({ error: 'نشست معتبر نیست؛ دوباره وارد کلاس شو.' });
  if (!livekitReady) return res.status(503).json({ error: 'ارتباط تصویری هنوز تنظیم نشده است.' });
  const canPublish = person.role === 'teacher' || approvedSpeakers.has(person.id);
  try {
    const token = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, { identity: person.id, name: person.name, ttl: '15m' });
    token.addGrant({ roomJoin: true, room: ROOM_NAME, canSubscribe: true, canPublish, canPublishData: true });
    res.json({ serverUrl: LIVEKIT_URL, token: await token.toJwt(), canPublish });
  } catch (e) {
    console.error('Token error:', e.message);
    res.status(500).json({ error: 'ساخت دسترسی تماس تصویری ناموفق بود.' });
  }
});

io.use((socket, next) => {
  const id = String(socket.handshake.auth?.sessionId || '');
  const person = sessions.get(id);
  if (!person || !participants.has(id)) return next(new Error('ابتدا وارد کلاس شو.'));
  socket.data.person = person;
  next();
});

io.on('connection', socket => {
  const person = socket.data.person;
  person.socketId = socket.id;
  socket.emit('class-state', stateForClient());
  broadcastState();

  socket.on('chat-message', raw => {
    const text = String(raw || '').trim().slice(0, 500);
    if (!text || (person.role !== 'teacher' && !chatEnabled)) return;
    messages.push({ id: crypto.randomUUID(), name: person.name, role: person.role, text, time: Date.now() });
    if (messages.length > 100) messages.shift();
    io.emit('new-message', messages[messages.length - 1]);
  });

  socket.on('request-speak', () => {
    if (person.role !== 'student' || approvedSpeakers.has(person.id) || speakingQueue.includes(person.id)) return;
    speakingQueue.push(person.id); broadcastState();
  });

  socket.on('approve-speaker', id => {
    if (!teacherOnly(socket) || !participants.has(id) || participants.get(id).role !== 'student' || approvedSpeakers.size >= MAX_SPEAKERS) return;
    const qi = speakingQueue.indexOf(id); if (qi >= 0) speakingQueue.splice(qi, 1);
    approvedSpeakers.add(id);
    const target = participants.get(id);
    if (target.socketId) io.to(target.socketId).emit('media-permission-changed', { canPublish: true });
    broadcastState();
  });

  socket.on('deny-speaker', id => {
    if (!teacherOnly(socket)) return;
    const qi = speakingQueue.indexOf(id); if (qi >= 0) speakingQueue.splice(qi, 1);
    broadcastState();
  });

  socket.on('stop-speaker', id => {
    if (!teacherOnly(socket) || !approvedSpeakers.has(id)) return;
    approvedSpeakers.delete(id);
    const target = participants.get(id);
    if (target?.socketId) io.to(target.socketId).emit('media-permission-changed', { canPublish: false });
    // Promote the oldest waiting student automatically when a seat opens.
    const nextId = speakingQueue.shift();
    if (nextId && participants.has(nextId)) {
      approvedSpeakers.add(nextId);
      const nextPerson = participants.get(nextId);
      if (nextPerson.socketId) io.to(nextPerson.socketId).emit('media-permission-changed', { canPublish: true });
    }
    broadcastState();
  });

  socket.on('toggle-chat', enabled => {
    if (!teacherOnly(socket)) return;
    chatEnabled = Boolean(enabled); broadcastState();
  });

  socket.on('disconnect', () => {
    const current = participants.get(person.id);
    if (current) current.socketId = null;
    // Keep a disconnected session briefly so a refresh/reconnect can recover.
    setTimeout(() => {
      const still = participants.get(person.id);
      if (still && !still.socketId) { removePerson(person.id); broadcastState(); }
    }, 90_000);
    broadcastState();
  });
});

server.listen(PORT, () => console.log(`Madrese Plus listening on ${PORT}; LiveKit: ${livekitReady ? 'ready' : 'not configured'}`));
