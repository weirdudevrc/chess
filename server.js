const path = require("path");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { Chess } = require("chess.js");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const GLOBAL_ROOM = "global";
const ALLOWED_MINUTES = new Set([1, 3, 5, 10, 15, 30]);

app.use(express.static(path.join(__dirname, "public")));

const games = new Map();
const socketMeta = new Map();

function sanitizeName(raw, fallback) {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.trim().slice(0, 24);
  return cleaned || fallback;
}

function sanitizeId(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().toLowerCase().replace(/[^a-z0-9-_]/g, "").slice(0, 32);
}

function normalizeTimeControl(raw) {
  if (raw === "infinite" || raw === null || raw === undefined) return null;
  const mins = Number(raw);
  return ALLOWED_MINUTES.has(mins) ? mins * 60 * 1000 : 10 * 60 * 1000;
}

function pickHostColor(pref) {
  if (pref === "white" || pref === "black") return pref;
  return Math.random() < 0.5 ? "white" : "black";
}

function computeBoardStatus(chess, timeoutWinner = null) {
  const otherSide = chess.turn() === "w" ? "black" : "white";

  if (timeoutWinner) {
    return { statusType: "timeout", winner: timeoutWinner };
  }
  if (chess.isCheckmate()) {
    return { statusType: "checkmate", winner: otherSide };
  }
  if (
    chess.isStalemate() ||
    chess.isThreefoldRepetition() ||
    chess.isInsufficientMaterial() ||
    chess.isDraw()
  ) {
    return { statusType: "draw", winner: null };
  }
  if (chess.isCheck()) {
    return { statusType: "check", winner: null };
  }
  return { statusType: "normal", winner: null };
}

function leaveCurrentGame(socket) {
  const meta = socketMeta.get(socket.id);
  if (!meta || !meta.gameId) return;
  const gameId = meta.gameId;
  const gameChannel = `game:${gameId}`;
  socket.leave(gameChannel);

  const g = games.get(gameId);
  if (g) {
    if (g.seats.white === socket.id) g.seats.white = null;
    if (g.seats.black === socket.id) g.seats.black = null;
    g.spectators.delete(socket.id);

    io.to(gameChannel).emit("chat:system", {
      channel: "opponent",
      code: "left_match",
      nickname: meta.nickname,
    });

    if (!g.seats.white && !g.seats.black && g.spectators.size === 0) {
      if (g.tickTimer) clearInterval(g.tickTimer);
      games.delete(gameId);
    } else {
      emitGameState(gameId);
    }
  }
  meta.gameId = null;
}

function emitGameState(gameId) {
  const g = games.get(gameId);
  if (!g) return;
  const turn = g.chess.turn() === "w" ? "white" : "black";
  const status = computeBoardStatus(g.chess, g.timeoutWinner);

  io.to(`game:${gameId}`).emit("game:state", {
    gameId,
    fen: g.chess.fen(),
    turn,
    inCheck: g.chess.isCheck(),
    statusType: status.statusType,
    winner: status.winner,
    timeControlMs: g.timeControlMs,
    clocks: {
      white: Math.max(0, Math.ceil(g.clocks.white / 1000)),
      black: Math.max(0, Math.ceil(g.clocks.black / 1000)),
    },
    gameOver: Boolean(g.gameOver),
    seats: {
      white: Boolean(g.seats.white),
      black: Boolean(g.seats.black),
    },
  });
}

function startClockLoop(gameId) {
  const g = games.get(gameId);
  if (!g || g.timeControlMs === null || g.tickTimer) return;

  g.tickTimer = setInterval(() => {
    if (g.gameOver || !g.seats.white || !g.seats.black) return;
    const now = Date.now();
    if (g.lastTickAt) {
      const elapsed = now - g.lastTickAt;
      const active = g.chess.turn() === "w" ? "white" : "black";
      g.clocks[active] -= elapsed;
      if (g.clocks[active] <= 0) {
        g.clocks[active] = 0;
        const winner = active === "white" ? "black" : "white";
        g.timeoutWinner = winner;
        g.gameOver = true;
        clearInterval(g.tickTimer);
        g.tickTimer = null;
      }
    }
    g.lastTickAt = now;
    emitGameState(gameId);
  }, 1000);
}

io.on("connection", (socket) => {
  socketMeta.set(socket.id, {
    nickname: `Guest-${socket.id.slice(0, 4)}`,
    gameId: null,
    chatRoom: null,
  });

  socket.join(GLOBAL_ROOM);
  socket.emit("chat:history", { channel: "global", code: "connected_global" });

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

  socket.on("game:join", (payload) => {
    const rawId = typeof payload === "string" ? payload : payload?.gameId;
    const gameId = sanitizeId(rawId);
    if (!gameId) {
      socket.emit("game:errorCode", "invalid_game_code");
      return;
    }

    const meta = socketMeta.get(socket.id);
    if (!meta) return;
    leaveCurrentGame(socket);

    let g = games.get(gameId);
    let assignedColor = "spectator";

    if (!g) {
      const timeControlMs = normalizeTimeControl(payload?.timeMinutes);
      const hostColor = pickHostColor(payload?.colorPref);
      const initialMs = timeControlMs ?? 0;

      g = {
        chess: new Chess(),
        timeControlMs,
        clocks: { white: initialMs, black: initialMs },
        lastTickAt: null,
        gameOver: false,
        timeoutWinner: null,
        seats: { white: null, black: null },
        spectators: new Set(),
        tickTimer: null,
      };
      g.seats[hostColor] = socket.id;
      assignedColor = hostColor;
      games.set(gameId, g);
    } else {
      if (!g.seats.white) { g.seats.white = socket.id; assignedColor = "white"; }
      else if (!g.seats.black) { g.seats.black = socket.id; assignedColor = "black"; }
      else { g.spectators.add(socket.id); assignedColor = "spectator"; }
    }

    socket.join(`game:${gameId}`);
    meta.gameId = gameId;

    if (g.seats.white && g.seats.black && !g.gameOver) {
      g.lastTickAt = Date.now();
      startClockLoop(gameId);
    }

    socket.emit("game:joined", { gameId, color: assignedColor, timeControlMs: g.timeControlMs });
    io.to(`game:${gameId}`).emit("chat:system", {
      channel: "opponent",
      code: "joined_match",
      nickname: meta.nickname,
      gameId,
      color: assignedColor,
    });
    emitGameState(gameId);
  });

  socket.on("chess:move", (moveData) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.gameId || !moveData) return;
    const g = games.get(meta.gameId);
    if (!g || g.gameOver) return;

    const myColor = g.seats.white === socket.id ? "w" : g.seats.black === socket.id ? "b" : null;
    if (!myColor) { socket.emit("game:errorCode", "spectator_move"); return; }
    if (g.chess.turn() !== myColor) { socket.emit("game:errorCode", "not_your_turn"); return; }

    if (g.timeControlMs !== null && g.seats.white && g.seats.black && g.lastTickAt) {
      const now = Date.now();
      const active = g.chess.turn() === "w" ? "white" : "black";
      g.clocks[active] = Math.max(0, g.clocks[active] - (now - g.lastTickAt));
      g.lastTickAt = now;
    }

    let result = null;
    try {
      result = g.chess.move({ from: moveData.from, to: moveData.to, promotion: moveData.promotion || "q" });
    } catch {
      result = null;
    }
    if (!result) { socket.emit("game:errorCode", "illegal_move"); return; }

    if (g.chess.isGameOver()) {
      if (g.tickTimer) { clearInterval(g.tickTimer); g.tickTimer = null; }
      g.gameOver = true;
    }

    emitGameState(meta.gameId);
  });

  socket.on("chess:reset", () => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.gameId) return;
    const g = games.get(meta.gameId);
    if (!g) return;

    if (g.tickTimer) { clearInterval(g.tickTimer); g.tickTimer = null; }
    g.chess.reset();
    g.gameOver = false;
    g.timeoutWinner = null;
    const initialMs = g.timeControlMs ?? 0;
    g.clocks = { white: initialMs, black: initialMs };
    g.lastTickAt = g.seats.white && g.seats.black ? Date.now() : null;
    if (g.seats.white && g.seats.black) startClockLoop(meta.gameId);
    emitGameState(meta.gameId);
  });

  socket.on("chat:opponent", (rawText) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.gameId) return;
    const text = typeof rawText === "string" ? rawText.trim().slice(0, 400) : "";
    if (!text) return;
    io.to(`game:${meta.gameId}`).emit("chat:message", {
      channel: "opponent", sender: meta.nickname, text, time: new Date().toISOString(),
    });
  });

  socket.on("chatroom:join", (rawRoomName) => {
    const roomName = sanitizeId(rawRoomName);
    if (!roomName) return;
    const meta = socketMeta.get(socket.id);
    if (!meta) return;

    if (meta.chatRoom) {
      const prev = `chatroom:${meta.chatRoom}`;
      socket.leave(prev);
      io.to(prev).emit("chat:system", { channel: "room", code: "left_room", nickname: meta.nickname, roomName: meta.chatRoom });
    }
    const ch = `chatroom:${roomName}`;
    socket.join(ch);
    meta.chatRoom = roomName;
    socket.emit("chatroom:joined", { roomName });
    io.to(ch).emit("chat:system", { channel: "room", code: "joined_room", nickname: meta.nickname, roomName });
  });

  socket.on("chat:room", (rawText) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.chatRoom) return;
    const text = typeof rawText === "string" ? rawText.trim().slice(0, 400) : "";
    if (!text) return;
    io.to(`chatroom:${meta.chatRoom}`).emit("chat:message", {
      channel: "room", sender: meta.nickname, text, time: new Date().toISOString(),
    });
  });

  socket.on("disconnect", () => {
    leaveCurrentGame(socket);
    const meta = socketMeta.get(socket.id);
    if (meta?.chatRoom) {
      io.to(`chatroom:${meta.chatRoom}`).emit("chat:system", {
        channel: "room", code: "disconnected", nickname: meta.nickname,
      });
    }
    socketMeta.delete(socket.id);
  });
});

server.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
