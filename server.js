const path = require("path");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const GLOBAL_ROOM = "global";

app.use(express.static(path.join(__dirname, "public")));

// Separate state for 2-player Chess Games vs. multi-user Private Chat Rooms
const games = new Map();      // gameId -> { players: [socketId, ...], fen: string }
const socketMeta = new Map(); // socketId -> { nickname, gameId, chatRoom }

const INITIAL_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

function sanitizeName(raw, fallback) {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.trim().slice(0, 24);
  return cleaned || fallback;
}

function sanitizeId(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().toLowerCase().replace(/[^a-z0-9-_]/g, "").slice(0, 32);
}

io.on("connection", (socket) => {
  socketMeta.set(socket.id, {
    nickname: `Guest-${socket.id.slice(0, 4)}`,
    gameId: null,
    chatRoom: null,
  });

  // 1) Everyone joins General Chat automatically
  socket.join(GLOBAL_ROOM);
  socket.emit("chat:history", {
    channel: "global",
    system: "Connected to General Chat.",
  });

  socket.on("profile:set", (rawName) => {
    const meta = socketMeta.get(socket.id);
    if (!meta) return;
    meta.nickname = sanitizeName(rawName, meta.nickname);
    socket.emit("profile:updated", { nickname: meta.nickname });
  });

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

  // 2) CHESS GAME + OPPONENT CHAT (2-player match)
  socket.on("game:join", (rawGameId) => {
    const gameId = sanitizeId(rawGameId);
    if (!gameId) {
      socket.emit("game:error", "Enter a valid Game Code (letters, numbers, - or _).");
      return;
    }

    const meta = socketMeta.get(socket.id);
    if (!meta) return;

    // Leave previous game if in one
    if (meta.gameId) {
      const prevChannel = `game:${meta.gameId}`;
      socket.leave(prevChannel);
      const prevGame = games.get(meta.gameId);
      if (prevGame) {
        prevGame.players = prevGame.players.filter((id) => id !== socket.id);
        io.to(prevChannel).emit("chat:system", {
          channel: "opponent",
          text: `${meta.nickname} left the chess match.`,
        });
        if (prevGame.players.length === 0) games.delete(meta.gameId);
      }
    }

    if (!games.has(gameId)) {
      games.set(gameId, { players: [], fen: INITIAL_FEN });
    }
    const gameData = games.get(gameId);

    if (gameData.players.length >= 2 && !gameData.players.includes(socket.id)) {
      socket.emit("game:error", `Game "${gameId}" already has 2 players.`);
      return;
    }

    if (!gameData.players.includes(socket.id)) {
      gameData.players.push(socket.id);
    }

    const gameChannel = `game:${gameId}`;
    socket.join(gameChannel);
    meta.gameId = gameId;

    const color = gameData.players[0] === socket.id ? "white" : "black";
    socket.emit("game:joined", {
      gameId,
      color,
      fen: gameData.fen,
      playerCount: gameData.players.length,
    });

    io.to(gameChannel).emit("chat:system", {
      channel: "opponent",
      text: `${meta.nickname} joined game "${gameId}" as ${color}.`,
    });
  });

  socket.on("chat:opponent", (rawText) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.gameId) return;
    const text = typeof rawText === "string" ? rawText.trim().slice(0, 400) : "";
    if (!text) return;

    io.to(`game:${meta.gameId}`).emit("chat:message", {
      channel: "opponent",
      sender: meta.nickname,
      text,
      time: new Date().toISOString(),
    });
  });

  // 3) STANDALONE PRIVATE CHAT ROOM (Unlimited users, separate from chess)
  socket.on("chatroom:join", (rawRoomName) => {
    const roomName = sanitizeId(rawRoomName);
    if (!roomName) {
      socket.emit("chat:system", {
        channel: "room",
        text: "Enter a valid room name (letters, numbers, - or _).",
      });
      return;
    }

    const meta = socketMeta.get(socket.id);
    if (!meta) return;

    // Leave previous private chat room if in one
    if (meta.chatRoom) {
      const prevChannel = `chatroom:${meta.chatRoom}`;
      socket.leave(prevChannel);
      io.to(prevChannel).emit("chat:system", {
        channel: "room",
        text: `${meta.nickname} left #${meta.chatRoom}.`,
      });
    }

    const roomChannel = `chatroom:${roomName}`;
    socket.join(roomChannel);
    meta.chatRoom = roomName;

    socket.emit("chatroom:joined", { roomName });
    io.to(roomChannel).emit("chat:system", {
      channel: "room",
      text: `${meta.nickname} joined private room #${roomName}.`,
    });
  });

  socket.on("chat:room", (rawText) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.chatRoom) return;
    const text = typeof rawText === "string" ? rawText.trim().slice(0, 400) : "";
    if (!text) return;

    io.to(`chatroom:${meta.chatRoom}`).emit("chat:message", {
      channel: "room",
      sender: meta.nickname,
      text,
      time: new Date().toISOString(),
    });
  });

  // Chess move & reset events (tied strictly to gameId)
  socket.on("chess:move", (moveData) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.gameId || !moveData) return;

    const gameData = games.get(meta.gameId);
    if (gameData && typeof moveData.fen === "string") {
      gameData.fen = moveData.fen;
    }

    socket.to(`game:${meta.gameId}`).emit("chess:move", moveData);
  });

  socket.on("chess:reset", () => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.gameId) return;
    const gameData = games.get(meta.gameId);
    if (gameData) {
      gameData.fen = INITIAL_FEN;
    }
    io.to(`game:${meta.gameId}`).emit("chess:reset", { fen: INITIAL_FEN });
  });

  socket.on("disconnect", () => {
    const meta = socketMeta.get(socket.id);
    if (meta) {
      if (meta.gameId) {
        const gameChannel = `game:${meta.gameId}`;
        const gameData = games.get(meta.gameId);
        if (gameData) {
          gameData.players = gameData.players.filter((id) => id !== socket.id);
          if (gameData.players.length === 0) games.delete(meta.gameId);
        }
        io.to(gameChannel).emit("chat:system", {
          channel: "opponent",
          text: `${meta.nickname} disconnected from the match.`,
        });
      }
      if (meta.chatRoom) {
        io.to(`chatroom:${meta.chatRoom}`).emit("chat:system", {
          channel: "room",
          text: `${meta.nickname} disconnected.`,
        });
      }
    }
    socketMeta.delete(socket.id);
  });
});

server.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
