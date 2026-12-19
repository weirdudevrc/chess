const path = require("path");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const GLOBAL_ROOM = "global";

// Serve static files from /public (we'll create public/index.html next)
app.use(express.static(path.join(__dirname, "public")));

// Lightweight in-memory state (resets if Render restarts)
const rooms = new Map();     // roomName -> { players: [socketId, ...], fen: string }
const socketMeta = new Map(); // socketId -> { nickname, room, matchId }

const INITIAL_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

function sanitizeName(raw, fallback) {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.trim().slice(0, 24);
  return cleaned || fallback;
}

function sanitizeRoom(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().toLowerCase().replace(/[^a-z0-9-_]/g, "").slice(0, 32);
}

io.on("connection", (socket) => {
  socketMeta.set(socket.id, {
    nickname: `Guest-${socket.id.slice(0, 4)}`,
    room: null,
    matchId: null,
  });

  // Everyone joins General Chat automatically
  socket.join(GLOBAL_ROOM);
  socket.emit("chat:history", {
    channel: "global",
    system: "Connected to General Chat.",
  });

  // Set or update display name
  socket.on("profile:set", (rawName) => {
    const meta = socketMeta.get(socket.id);
    if (!meta) return;
    meta.nickname = sanitizeName(rawName, meta.nickname);
    socket.emit("profile:updated", { nickname: meta.nickname });
  });

  // 1) General Chat (everyone on the site)
  socket.on("chat:global", (rawText) => {
    const text = typeof rawText === "string" ? rawText.trim().slice(0, 400) : "";
    if (!text) return;
    const meta = socketMeta.get(socket.id);
    io.to(GLOBAL_ROOM).emit("chat:message", {
      channel: "global",
      sender: meta ? meta.nickname : "Guest",
      text,
      time: new Date().toISOString(),
    });
  });

  // 2) Join or create a private room by name
  socket.on("room:join", (rawRoomName) => {
    const roomName = sanitizeRoom(rawRoomName);
    if (!roomName) {
      socket.emit("room:error", "Enter a valid room name (letters, numbers, - or _).");
      return;
    }

    const meta = socketMeta.get(socket.id);
    if (!meta) return;

    // Leave previous private room if already in one
    if (meta.room) {
      const prevSocketRoom = `room:${meta.room}`;
      socket.leave(prevSocketRoom);
      const prevRoom = rooms.get(meta.room);
      if (prevRoom) {
        prevRoom.players = prevRoom.players.filter((id) => id !== socket.id);
        io.to(prevSocketRoom).emit("chat:system", {
          channel: "room",
          text: `${meta.nickname} left room "${meta.room}".`,
        });
        if (prevRoom.players.length === 0) rooms.delete(meta.room);
      }
    }

    // Create room if it doesn't exist yet
    if (!rooms.has(roomName)) {
      rooms.set(roomName, { players: [], fen: INITIAL_FEN });
    }
    const roomData = rooms.get(roomName);

    if (roomData.players.length >= 2 && !roomData.players.includes(socket.id)) {
      socket.emit("room:error", `Room "${roomName}" already has 2 players.`);
      return;
    }

    if (!roomData.players.includes(socket.id)) {
      roomData.players.push(socket.id);
    }

    const socketRoom = `room:${roomName}`;
    socket.join(socketRoom);
    meta.room = roomName;
    meta.matchId = socketRoom;

    const color = roomData.players[0] === socket.id ? "white" : "black";
    socket.emit("room:joined", {
      room: roomName,
      color,
      fen: roomData.fen,
      playerCount: roomData.players.length,
    });

    io.to(socketRoom).emit("chat:system", {
      channel: "room",
      text: `${meta.nickname} joined room "${roomName}" (${color}).`,
    });
  });

  // 3) Private Room Chat (everyone with the same room name)
  socket.on("chat:room", (rawText) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.room) return;
    const text = typeof rawText === "string" ? rawText.trim().slice(0, 400) : "";
    if (!text) return;

    io.to(`room:${meta.room}`).emit("chat:message", {
      channel: "room",
      room: meta.room,
      sender: meta.nickname,
      text,
      time: new Date().toISOString(),
    });
  });

  // 4) Opponent Chat (direct match channel; can also be used for 1v1 smack talk)
  socket.on("chat:opponent", (rawText) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.matchId) return;
    const text = typeof rawText === "string" ? rawText.trim().slice(0, 400) : "";
    if (!text) return;

    io.to(meta.matchId).emit("chat:message", {
      channel: "opponent",
      room: meta.room,
      sender: meta.nickname,
      text,
      time: new Date().toISOString(),
    });
  });

  // Chess move sync inside the active room
  socket.on("chess:move", (moveData) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.room || !moveData) return;

    const roomData = rooms.get(meta.room);
    if (roomData && typeof moveData.fen === "string") {
      roomData.fen = moveData.fen;
    }

    socket.to(`room:${meta.room}`).emit("chess:move", moveData);
  });

  socket.on("chess:reset", () => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.room) return;
    const roomData = rooms.get(meta.room);
    if (roomData) {
      roomData.fen = INITIAL_FEN;
    }
    io.to(`room:${meta.room}`).emit("chess:reset", { fen: INITIAL_FEN });
  });

  socket.on("disconnect", () => {
    const meta = socketMeta.get(socket.id);
    if (meta && meta.room) {
      const socketRoom = `room:${meta.room}`;
      const roomData = rooms.get(meta.room);
      if (roomData) {
        roomData.players = roomData.players.filter((id) => id !== socket.id);
        if (roomData.players.length === 0) rooms.delete(meta.room);
      }
      io.to(socketRoom).emit("chat:system", {
        channel: "room",
        text: `${meta.nickname} disconnected.`,
      });
    }
    socketMeta.delete(socket.id);
  });
});

server.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
