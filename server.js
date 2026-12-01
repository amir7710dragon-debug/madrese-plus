const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;
const MAX_STUDENTS = Number(process.env.MAX_STUDENTS || 100);
const ROOM_CAPACITY = Number(process.env.ROOM_CAPACITY || 50);
const rooms = new Map();

app.use(express.json());
app.use(express.static("public"));

function clean(v, max = 40) {
  return String(v || "").trim().slice(0, max);
}
function getRoom(code) {
  return rooms.get(String(code || "").toUpperCase());
}
function studentsCount(room) {
  return [...room.people.values()].filter(p => p.role === "student").length;
}
function publicPeople(room) {
  return [...room.people.values()].map(({id, name, role, speaking}) => ({id, name, role, speaking: !!speaking}));
}

app.get("/health", (_req, res) => res.json({ok: true}));

app.post("/api/rooms", (req, res) => {
  const name = clean(req.body.className, 50);
  const code = clean(req.body.code, 16).toUpperCase();
  if (!name || !/^[A-Z0-9_-]{4,16}$/.test(code)) {
    return res.status(400).json({error: "نام کلاس و کد ۴ تا ۱۶ حرفی انگلیسی/عدد لازم است."});
  }
  if (rooms.has(code)) return res.status(409).json({error: "این کد قبلاً استفاده شده است."});
  const teacherSecret = crypto.randomBytes(24).toString("hex");
  rooms.set(code, {
    name, code, teacherSecret, chatOpen: false, people: new Map(),
    requests: [], speakers: new Set(), messages: []
  });
  res.json({ok: true, code, teacherSecret, className: name});
});

app.post("/api/rooms/:code/join", (req, res) => {
  const room = getRoom(req.params.code);
  if (!room) return res.status(404).json({error: "کلاس پیدا نشد."});
  const name = clean(req.body.name, 50);
  const role = req.body.role === "teacher" ? "teacher" : "student";
  if (!name) return res.status(400).json({error: "نام را وارد کن."});
  if (role === "teacher" && req.body.teacherSecret !== room.teacherSecret) {
    return res.status(403).json({error: "رمز معلم درست نیست."});
  }
  if (role === "student") {
    const total = [...rooms.values()].reduce((n, r) => n + studentsCount(r), 0);
    if (total >= MAX_STUDENTS) return res.status(403).json({error: "ظرفیت کل سامانه تکمیل است."});
    if (studentsCount(room) >= ROOM_CAPACITY - 1) return res.status(403).json({error: "ظرفیت این کلاس تکمیل است."});
  }
  res.json({ok: true, role, className: room.name});
});

io.on("connection", socket => {
  socket.on("enter", ({code, name, role, teacherSecret} = {}, cb = () => {}) => {
    const room = getRoom(code);
    name = clean(name, 50);
    role = role === "teacher" ? "teacher" : "student";
    if (!room || !name || (role === "teacher" && teacherSecret !== room.teacherSecret)) {
      return cb({ok:false, error:"اطلاعات ورود معتبر نیست."});
    }
    if (role === "student") {
      const total = [...rooms.values()].reduce((n, r) => n + studentsCount(r), 0);
      if (total >= MAX_STUDENTS || studentsCount(room) >= ROOM_CAPACITY - 1) {
        return cb({ok:false, error:"ظرفیت کلاس یا سامانه تکمیل است."});
      }
    }
    socket.join(room.code);
    socket.data.code = room.code;
    socket.data.role = role;
    socket.data.name = name;
    room.people.set(socket.id, {id:socket.id, name, role, speaking:false});
    cb({ok:true, className:room.name, chatOpen:room.chatOpen, messages:room.messages});
    io.to(room.code).emit("people", publicPeople(room));
  });

  socket.on("chat", text => {
    const room = getRoom(socket.data.code);
    if (!room || !room.chatOpen) return;
    const message = clean(text, 500);
    if (!message) return;
    const item = {name:socket.data.name, role:socket.data.role, text:message, at:new Date().toISOString()};
    room.messages.push(item);
    room.messages = room.messages.slice(-100);
    io.to(room.code).emit("chat-message", item);
  });

  socket.on("toggle-chat", open => {
    const room = getRoom(socket.data.code);
    if (!room || socket.data.role !== "teacher") return;
    room.chatOpen = !!open;
    io.to(room.code).emit("chat-state", room.chatOpen);
  });

  socket.on("request-speak", () => {
    const room = getRoom(socket.data.code);
    if (!room || socket.data.role !== "student" || room.requests.includes(socket.id) || room.speakers.has(socket.id)) return;
    room.requests.push(socket.id);
    io.to(room.code).emit("speak-queue", room.requests.map(id => room.people.get(id)).filter(Boolean).map(p => p.name));
  });

  socket.on("approve-speak", targetId => {
    const room = getRoom(socket.data.code);
    if (!room || socket.data.role !== "teacher" || room.speakers.size >= 4) return;
    const target = room.people.get(targetId);
    if (!target || target.role !== "student" || !room.requests.includes(targetId)) return;
    room.requests = room.requests.filter(id => id !== targetId);
    room.speakers.add(targetId);
    target.speaking = true;
    io.to(room.code).emit("people", publicPeople(room));
    io.to(room.code).emit("speak-queue", room.requests.map(id => room.people.get(id)).filter(Boolean).map(p => p.name));
  });

  socket.on("end-speak", () => {
    const room = getRoom(socket.data.code);
    if (!room) return;
    if (socket.data.role !== "teacher" && socket.data.role !== "student") return;
    room.speakers.delete(socket.id);
    room.requests = room.requests.filter(id => id !== socket.id);
    const person = room.people.get(socket.id);
    if (person) person.speaking = false;
    io.to(room.code).emit("people", publicPeople(room));
    io.to(room.code).emit("speak-queue", room.requests.map(id => room.people.get(id)).filter(Boolean).map(p => p.name));
  });

  socket.on("end-class", () => {
    const room = getRoom(socket.data.code);
    if (!room || socket.data.role !== "teacher") return;
    io.to(room.code).emit("class-ended");
    rooms.delete(room.code);
  });

  socket.on("disconnect", () => {
    const room = getRoom(socket.data.code);
    if (!room) return;
    room.people.delete(socket.id);
    room.requests = room.requests.filter(id => id !== socket.id);
    room.speakers.delete(socket.id);
    io.to(room.code).emit("people", publicPeople(room));
    io.to(room.code).emit("speak-queue", room.requests.map(id => room.people.get(id)).filter(Boolean).map(p => p.name));
  });
});

server.listen(PORT, () => console.log(`Madrese Plus listening on ${PORT}`));
