const fs = require("fs");
const path = require("path");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { Chess } = require("chess.js");

const app = express();
const server = http.createServer(app);
const PORT = Number(process.env.PORT) || 3000;
const crypto = require("crypto");
const GLOBAL_ROOM = "global";
const ALLOWED_MINUTES = new Set([1, 3, 5, 10, 15, 30]);
const HISTORY_LIMIT = 100;

const DATA_DIR = path.join(__dirname, "data");

const HISTORY_FILE = path.join(DATA_DIR, "chat-history.json");

app.use(express.static(path.join(__dirname, "public")));

function loadChatStore() {
  try {
    if (!fs.existsSync(HISTORY_FILE)) {
      return { global: [], rooms: {}, games: {} };
    }
    const parsed = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8"));
    return {
      global: Array.isArray(parsed.global) ? parsed.global.slice(-HISTORY_LIMIT) : [],
      rooms: parsed.rooms && typeof parsed.rooms === "object" ? parsed.rooms : {},
      games: parsed.games && typeof parsed.games === "object" ? parsed.games : {},
    };
  } catch {
    return { global: [], rooms: {}, games: {} };
  }
}

const chatStore = loadChatStore();
let saveTimer = null;

function scheduleSaveChatStore() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(HISTORY_FILE, JSON.stringify(chatStore, null, 2));
    } catch (err) {
      console.error("Failed to save chat history:", err.message);
    }
  }, 250);
}

function recordChatMessage(bucket, key, msg) {
  let list;
  if (bucket === "global") {
    list = chatStore.global;
  } else if (bucket === "rooms") {
    if (!chatStore.rooms[key]) chatStore.rooms[key] = [];
    list = chatStore.rooms[key];
  } else {
    if (!chatStore.games[key]) chatStore.games[key] = [];
    list = chatStore.games[key];
  }
  list.push(msg);
  if (list.length > HISTORY_LIMIT) {
    list.splice(0, list.length - HISTORY_LIMIT);
  }
  scheduleSaveChatStore();
}

function hydrateHistoryCrowns(messages) {
  if (!Array.isArray(messages)) return [];
  return messages.map((m) => {
    const copy = Object.assign({}, m);
    const parsedTs = typeof copy.ts === "number" ? copy.ts : Date.parse(copy.time);
    copy.ts = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : null;
    const cleanSender = stripCrownEmoji(copy.sender);
    const showCrown = Boolean(copy.isAdmin);
    copy.isAdmin = showCrown;
    copy.sender = showCrown && cleanSender ? "👑 " + cleanSender : cleanSender;
    return copy;
  });
}

function getChatHistory(bucket, key) {
  if (bucket === "global") return chatStore.global.slice(-HISTORY_LIMIT);
  if (bucket === "rooms") return (chatStore.rooms[key] || []).slice(-HISTORY_LIMIT);
  return (chatStore.games[key] || []).slice(-HISTORY_LIMIT);
}

const games = new Map();
const socketMeta = new Map();

function stripCrownEmoji(v) {
  return String(v || "").replace(/[👑]/g, "").replace(/\uFE0F/g, "").trim();
}
function sanitizeName(raw, fallback) {
  arguments[0] = stripCrownEmoji(arguments[0]);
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

function seatColorForSocket(g, socketId) {
  if (g.seats.white === socketId) return "white";
  if (g.seats.black === socketId) return "black";
  return null;
}

function computeBoardStatus(g) {
  const chess = g.chess;
  const otherSide = chess.turn() === "w" ? "black" : "white";

  if (g.endReason === "resign") {
    return { statusType: "resign", winner: g.winner };
  }
  if (g.endReason === "draw_agreed") {
    return { statusType: "draw", winner: null };
  }
  if (g.endReason === "timeout") {
    return { statusType: "timeout", winner: g.winner };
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

function emitGameState(gameId) {
  const g = games.get(gameId);
  if (!g) return;
  const turn = g.chess.turn() === "w" ? "white" : "black";
  const status = computeBoardStatus(g);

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
    godMode: Boolean(g._godActive),
    godOwner: g._godOwner || null,
    drawOfferFrom: g.drawOfferFrom,
    resetRequestFrom: g.resetRequestFrom,
    seats: {
      white: Boolean(g.seats.white),
      black: Boolean(g.seats.black),
    },
  });
}

function leaveCurrentGame(socket) {
  const meta = socketMeta.get(socket.id);
  if (!meta || !meta.gameId) return;
  const gameId = meta.gameId;
  const gameChannel = `game:${gameId}`;
  socket.leave(gameChannel);

  const g = games.get(gameId);
  if (g) {
    const leftColor = seatColorForSocket(g, socket.id);
    if (g.seats.white === socket.id) g.seats.white = null;
    if (g.seats.black === socket.id) g.seats.black = null;
    g.spectators.delete(socket.id);

    if (g.drawOfferFrom === leftColor) g.drawOfferFrom = null;
    if (g.resetRequestFrom === leftColor) g.resetRequestFrom = null;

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

function startClockLoop(gameId) {
  const g = games.get(gameId);
  if (!g || g.timeControlMs === null || g.tickTimer) return;

  g.tickTimer = setInterval(() => {
    if (g.gameOver || g._godActive || !g.seats.white || !g.seats.black) return;
    const now = Date.now();
    if (g.lastTickAt) {
      const elapsed = now - g.lastTickAt;
      const active = g.chess.turn() === "w" ? "white" : "black";
      g.clocks[active] -= elapsed;
      if (g.clocks[active] <= 0) {
        g.clocks[active] = 0;
        g.winner = active === "white" ? "black" : "white";
        g.endReason = "timeout";
        g.gameOver = true;
        g.drawOfferFrom = null;
        g.resetRequestFrom = null;
        clearInterval(g.tickTimer);
        g.tickTimer = null;
      }
    }
    g.lastTickAt = now;
    emitGameState(gameId);
  }, 1000);
}

function performReset(gameId, g) {
  if (g.tickTimer) {
    clearInterval(g.tickTimer);
    g.tickTimer = null;
  }
  g.chess.reset();
  g.gameOver = false;
  g.endReason = null;
  g.winner = null;
  g.drawOfferFrom = null;
  g.resetRequestFrom = null;
  const initialMs = g.timeControlMs ?? 0;
  g.clocks = { white: initialMs, black: initialMs };
  g.lastTickAt = g.seats.white && g.seats.black ? Date.now() : null;
  if (g.seats.white && g.seats.black) startClockLoop(gameId);
  emitGameState(gameId);
}

const ADMIN_USER = process.env.ADMIN_USER || "weirdude";
const ADMIN_PASS = process.env.ADMIN_PASS || "5142";

const ADMIN_SESSIONS_FILE = path.join(DATA_DIR, "admin-sessions.json");
const ADMIN_SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7;
let adminSessions = new Map();

function loadAdminSessions() {
  try {
    if (!fs.existsSync(ADMIN_SESSIONS_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(ADMIN_SESSIONS_FILE, "utf8"));
    const now = Date.now();
    for (const [token, exp] of Object.entries(raw || {})) {
      if (typeof exp === "number" && exp > now) adminSessions.set(token, exp);
    }
  } catch {}
}

function saveAdminSessions() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const now = Date.now();
    const out = {};
    for (const [token, exp] of adminSessions.entries()) {
      if (exp > now) out[token] = exp;
    }
    fs.writeFileSync(ADMIN_SESSIONS_FILE, JSON.stringify(out), "utf8");
  } catch {}
}

function issueAdminSession() {
  const token = crypto.randomBytes(24).toString("hex");
  adminSessions.set(token, Date.now() + ADMIN_SESSION_TTL_MS);
  saveAdminSessions();
  return token;
}

function verifyAdminSession(token) {
  if (!token || typeof token !== "string") return false;
  const exp = adminSessions.get(token);
  if (!exp) return false;
  if (Date.now() > exp) {
    adminSessions.delete(token);
    saveAdminSessions();
    return false;
  }
  return true;
}

loadAdminSessions();
const io = new Server(server);



io.on("connection", (socket) => {
  socket.data.isAdmin = false;
  socketMeta.set(socket.id, {
    nickname: `Guest-${socket.id.slice(0, 4)}`,
    gameId: null,
    chatRoom: null,
  });

  socket.join(GLOBAL_ROOM);
  socket.emit("chat:history", {
    channel: "global",
    code: "connected_global",
    messages: hydrateHistoryCrowns(getChatHistory("global", null)),
  });

  socket.on("profile:set", (rawName) => {
    const meta = socketMeta.get(socket.id);
    if (!meta) return;
    meta.nickname = sanitizeName(rawName, meta.nickname);
    socket.emit("profile:updated", { nickname: meta.nickname });
  });

  
  socket.on("admin:resume", ({ token } = {}) => {
    if (verifyAdminSession(token)) {
      socket.data.isAdmin = true;
      if (typeof socket.data.showCrown !== "boolean") socket.data.showCrown = true;
      socket.emit("admin:auth", { ok: true, adminToken: token, resumed: true });
    }
  });

  socket.on("admin:login", ({ username, password } = {}) => {
    const meta = socketMeta.get(socket.id);
    const ok = String(username || "").trim() === ADMIN_USER && String(password || "") === ADMIN_PASS;
    socket.data.isAdmin = ok;
    if (ok) {
      socket.data.isAdmin = true;
      socket.data.showCrown = true;
      if (meta && meta.nickname) meta.nickname = stripCrownEmoji(meta.nickname);
      socket.emit("admin:auth", { ok: true, adminToken: issueAdminSession() });
    } else {
      socket.emit("admin:auth", { ok: false, error: "Invalid credentials" });
    }
  });

  socket.on("admin:setCrown", ({ enabled } = {}) => {
    if (!socket.data.isAdmin) return;
    socket.data.showCrown = Boolean(enabled);
    socket.emit("admin:crownState", { enabled: socket.data.showCrown });
  });

  socket.on("admin:logout", ({ token } = {}) => {
    if (token && typeof adminSessions !== "undefined") {
      adminSessions.delete(token);
      if (typeof saveAdminSessions === "function") saveAdminSessions();
    }
    socket.data.isAdmin = false;
    socket.data.showCrown = false;
    socket.emit("admin:auth", { ok: false, loggedOut: true });
  });


    socket.on("admin:placePiece", ({ square, color, type } = {}) => {
    if (!socket.data.isAdmin) return;
    const meta = socketMeta.get(socket.id);
    const gameId = (meta && meta.gameId) || socket.data.gameId;
    const g = gameId ? games.get(gameId) : null;
    const chess = g && (g.chess || g.game);
    const sq = String(square || "").toLowerCase();
    if (!g || !chess || !/^[a-h][1-8]$/.test(sq)) return;

    try {
      chess.remove(sq);
      if (type) {
        const c = color === "b" ? "b" : "w";
        const t = ["p", "n", "b", "r", "q", "k"].includes(type) ? type : "p";
        const ok = chess.put({ type: t, color: c }, sq);
        if (!ok && typeof chess.fen === "function" && typeof chess.load === "function") {
          // Fallback: splice piece directly into FEN board placement if chess.put rejects
          const parts = chess.fen().split(" ");
          const ranks = parts[0].split("/");
          const fileIdx = sq.charCodeAt(0) - 97;
          const rankIdx = 8 - Number(sq[1]);
          const expanded = ranks[rankIdx].replace(/\d/g, (d) => ".".repeat(Number(d))).split("");
          expanded[fileIdx] = c === "w" ? t.toUpperCase() : t.toLowerCase();
          ranks[rankIdx] = expanded.join("").replace(/.+/g, (dots) => String(dots.length));
          parts[0] = ranks.join("/");
          if (parts.length >= 4) parts[3] = "-";
          chess.load(parts.join(" "));
        }
      }
    } catch {
      // Keep server alive on malformed board state
    }

    if (typeof chess.fen === "function" && typeof chess.load === "function") {
      const parts = chess.fen().split(" ");
      if (g._godActive) {
        const myColor = g.seats?.white === socket.id ? "w" : g.seats?.black === socket.id ? "b" : parts[1];
        parts[1] = myColor;
      }
      if (parts.length >= 4) parts[3] = "-";
      try { chess.load(parts.join(" ")); } catch {}
      g.fen = chess.fen();
    }

    g.lastTickAt = Date.now();
    emitGameState(gameId);
  });

  socket.on("admin:setClock", ({ side, seconds } = {}) => {
    if (!socket.data.isAdmin) return;
    if (side !== "white" && side !== "black") return;
    const sec = Number(seconds);
    if (!Number.isFinite(sec) || sec < 0) return;
    const gameId = socket.data.gameId;
    const g = typeof games !== "undefined" && gameId ? games.get(gameId) : null;
    if (!g || !g.clocks) return;
    g.clocks[side] = Math.floor(sec * 1000);
    g.lastTickAt = Date.now();
    if (typeof emitGameState === "function") emitGameState(g);
    else io.to(`game:${gameId}`).emit("game:state", g);
  });

  socket.on("chat:global", (rawText) => {
    const text = typeof rawText === "string" ? rawText.trim().slice(0, 400) : "";
    if (!text) return;
    const meta = socketMeta.get(socket.id);
    const msg = {
      channel: "global",
      sender: meta ? meta.nickname : "Guest",
      text,
      time: new Date().toISOString(),
      ts: Date.now(),
      isAdmin: Boolean(socket.data.isAdmin && socket.data.showCrown !== false),
    };
    recordChatMessage("global", null, msg);
    (() => {
      const __m = Object.assign({}, msg);
      __m.sender = stripCrownEmoji(__m.sender);
      const showCrown = Boolean(socket.data.isAdmin && socket.data.showCrown !== false);
      __m.isAdmin = showCrown;
      if (showCrown && __m.sender) {
        __m.sender = "👑 " + __m.sender;
      }
      io.to(GLOBAL_ROOM).emit("chat:message", __m);
    })();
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
        endReason: null,
        winner: null,
        drawOfferFrom: null,
        resetRequestFrom: null,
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
    socket.data.gameId = gameId;

    if (g.seats.white && g.seats.black && !g.gameOver) {
      g.lastTickAt = Date.now();
      startClockLoop(gameId);
    }

    socket.emit("game:joined", { gameId, color: assignedColor, timeControlMs: g.timeControlMs });
    socket.emit("chat:history", {
      channel: "opponent",
      gameId,
      messages: hydrateHistoryCrowns(getChatHistory("games", gameId)),
    });
    io.to(`game:${gameId}`).emit("chat:system", {
      channel: "opponent",
      code: "joined_match",
      nickname: meta.nickname,
      gameId,
      color: assignedColor,
    });
    emitGameState(gameId);
  });


function setFenTurn(chess, turnColor) {
  if (!chess || typeof chess.fen !== "function" || typeof chess.load !== "function") return;
  const parts = chess.fen().split(" ");
  if (parts.length >= 2 && parts[1] !== turnColor) {
    parts[1] = turnColor;
    if (parts.length >= 4) parts[3] = "-";
    chess.load(parts.join(" "));
  }
}

  socket.on("admin:godMode", ({ enabled } = {}) => {
    if (!socket.data.isAdmin) return;
    const meta = socketMeta.get(socket.id);
    const gameId = (meta && meta.gameId) || socket.data.gameId;
    const g = gameId ? games.get(gameId) : null;
    const chess = g && (g.chess || g.game);
    if (!g || !chess) return;

    const myColor = g.seats?.white === socket.id ? "w" : g.seats?.black === socket.id ? "b" : "w";

    if (enabled) {
      if (!g._godActive) {
        g._godSnapshot = {
          fen: chess.fen(),
          turn: typeof chess.turn === "function" ? chess.turn() : "w",
          clocks: g.clocks ? { ...g.clocks } : null,
          gameOver: Boolean(g.gameOver),
          endReason: g.endReason ?? null,
          winner: g.winner ?? null,
          drawOfferFrom: g.drawOfferFrom ?? null,
          resetRequestFrom: g.resetRequestFrom ?? null,
        };
      }
      g._godActive = true;
      g._godOwner = socket.id;
      g.gameOver = false;
      g.endReason = null;
      g.winner = null;
      g.drawOfferFrom = null;
      g.resetRequestFrom = null;
      setFenTurn(chess, myColor);
      g.fen = chess.fen();
      g.lastTickAt = null;
      emitGameState(gameId);
    } else {
      g._godActive = false;
      g._godOwner = null;
      if (g._godSnapshot) {
        const snap = g._godSnapshot;
        try {
          if (snap.fen && typeof chess.load === "function") chess.load(snap.fen);
        } catch {}
        setFenTurn(chess, snap.turn);
        if (snap.clocks && g.clocks) {
          g.clocks.white = snap.clocks.white;
          g.clocks.black = snap.clocks.black;
        }
        g.gameOver = Boolean(snap.gameOver);
        g.endReason = snap.endReason;
        g.winner = snap.winner;
        g.drawOfferFrom = snap.drawOfferFrom;
        g.resetRequestFrom = snap.resetRequestFrom;
        g._godSnapshot = null;
      }
      g.fen = chess.fen();
      g.lastTickAt = g.seats?.white && g.seats?.black && !g.gameOver ? Date.now() : null;
      if (!g.gameOver && g.timeControlMs !== null) startClockLoop(gameId);
      emitGameState(gameId);
    }
  });

  socket.on("chess:move", (moveData) => {
    if (socket.data.isAdmin && moveData && moveData.adminFreeMove) {
      const meta = socketMeta.get(socket.id);
      const gameId = (meta && meta.gameId) || socket.data.gameId || moveData.gameId;
      const g = gameId ? games.get(gameId) : null;
      const chess = g && (g.chess || g.game);
      const from = String(moveData.from || "").toLowerCase();
      const to = String(moveData.to || "").toLowerCase();
      if (chess && /^[a-h][1-8]$/.test(from) && /^[a-h][1-8]$/.test(to)) {
        const piece = chess.get(from);
        if (piece) {
          const myColor = g.seats?.white === socket.id ? "w" : g.seats?.black === socket.id ? "b" : chess.turn();
          const isPromoRank = piece.type === "p" && (to[1] === "8" || to[1] === "1");
          const nextType = isPromoRank ? (moveData.promotion || "q") : piece.type;

          const prevFen = chess.fen();
          chess.remove(from);
          chess.put({ type: nextType, color: piece.color }, to);

          const parts = chess.fen().split(" ");
          parts[1] = g._godActive ? myColor : (g._godSnapshot?.turn || chess.turn());
          if (parts.length >= 4) parts[3] = "-";
          try {
            chess.load(parts.join(" "));
          } catch {
            try { chess.load(prevFen); } catch {}
          }

          g.fen = chess.fen();
          g.lastTickAt = Date.now();
          emitGameState(gameId);
          return;
        }
      }
    }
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

    g.drawOfferFrom = null;
    g.resetRequestFrom = null;

    if (g.chess.isGameOver()) {
      if (g.tickTimer) { clearInterval(g.tickTimer); g.tickTimer = null; }
      g.gameOver = true;
    }

    emitGameState(meta.gameId);
  });

  socket.on("game:resign", () => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.gameId) return;
    const g = games.get(meta.gameId);
    if (!g || g.gameOver) return;
    const color = seatColorForSocket(g, socket.id);
    if (!color) return;

    g.gameOver = true;
    g.endReason = "resign";
    g.winner = color === "white" ? "black" : "white";
    g.drawOfferFrom = null;
    g.resetRequestFrom = null;
    if (g.tickTimer) { clearInterval(g.tickTimer); g.tickTimer = null; }

    io.to(`game:${meta.gameId}`).emit("chat:system", {
      channel: "opponent",
      code: "resigned",
      nickname: meta.nickname,
      color,
    });
    emitGameState(meta.gameId);
  });

  socket.on("draw:offer", () => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.gameId) return;
    const g = games.get(meta.gameId);
    if (!g || g.gameOver) return;
    const color = seatColorForSocket(g, socket.id);
    if (!color) return;

    const opponentSocketId = color === "white" ? g.seats.black : g.seats.white;
    if (!opponentSocketId) return;

    g.drawOfferFrom = color;
    io.to(opponentSocketId).emit("draw:offered", { from: color, nickname: meta.nickname });
    emitGameState(meta.gameId);
  });

  socket.on("draw:respond", (accept) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.gameId) return;
    const g = games.get(meta.gameId);
    if (!g || g.gameOver || !g.drawOfferFrom) return;
    const color = seatColorForSocket(g, socket.id);
    if (!color || color === g.drawOfferFrom) return;

    if (accept) {
      g.gameOver = true;
      g.endReason = "draw_agreed";
      g.winner = null;
      g.drawOfferFrom = null;
      g.resetRequestFrom = null;
      if (g.tickTimer) { clearInterval(g.tickTimer); g.tickTimer = null; }
      io.to(`game:${meta.gameId}`).emit("chat:system", {
        channel: "opponent",
        code: "draw_accepted",
        nickname: meta.nickname,
      });
    } else {
      g.drawOfferFrom = null;
      io.to(`game:${meta.gameId}`).emit("chat:system", {
        channel: "opponent",
        code: "draw_declined",
        nickname: meta.nickname,
      });
    }
    emitGameState(meta.gameId);
  });

  socket.on("reset:request", () => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.gameId) return;
    const g = games.get(meta.gameId);
    if (!g) return;
    const color = seatColorForSocket(g, socket.id);
    if (!color) return;

    const opponentSocketId = color === "white" ? g.seats.black : g.seats.white;
    if (!opponentSocketId) {
      performReset(meta.gameId, g);
      return;
    }

    g.resetRequestFrom = color;
    io.to(opponentSocketId).emit("reset:requested", { from: color, nickname: meta.nickname });
    emitGameState(meta.gameId);
  });

  socket.on("reset:respond", (accept) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.gameId) return;
    const g = games.get(meta.gameId);
    if (!g || !g.resetRequestFrom) return;
    const color = seatColorForSocket(g, socket.id);
    if (!color || color === g.resetRequestFrom) return;

    if (accept) {
      performReset(meta.gameId, g);
      io.to(`game:${meta.gameId}`).emit("chat:system", {
        channel: "opponent",
        code: "reset_accepted",
        nickname: meta.nickname,
      });
    } else {
      g.resetRequestFrom = null;
      io.to(`game:${meta.gameId}`).emit("chat:system", {
        channel: "opponent",
        code: "reset_declined",
        nickname: meta.nickname,
      });
      emitGameState(meta.gameId);
    }
  });

  socket.on("chat:opponent", (rawText) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.gameId) return;
    const text = typeof rawText === "string" ? rawText.trim().slice(0, 400) : "";
    if (!text) return;
    const msg = {
      channel: "opponent",
      sender: meta.nickname,
      text,
      time: new Date().toISOString(),
      ts: Date.now(),
      isAdmin: Boolean(socket.data.isAdmin && socket.data.showCrown !== false),
    };
    recordChatMessage("games", meta.gameId, msg);
    (() => {
      const __m = Object.assign({}, msg);
      __m.sender = stripCrownEmoji(__m.sender);
      const showCrown = Boolean(socket.data.isAdmin && socket.data.showCrown !== false);
      __m.isAdmin = showCrown;
      if (showCrown && __m.sender) {
        __m.sender = "👑 " + __m.sender;
      }
      io.to(`game:${meta.gameId}`).emit("chat:message", __m);
    })();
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
    socket.emit("chat:history", {
      channel: "room",
      roomName,
      messages: hydrateHistoryCrowns(getChatHistory("rooms", roomName)),
    });
    io.to(ch).emit("chat:system", { channel: "room", code: "joined_room", nickname: meta.nickname, roomName });
  });

  socket.on("chat:room", (rawText) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.chatRoom) return;
    const text = typeof rawText === "string" ? rawText.trim().slice(0, 400) : "";
    if (!text) return;
    const msg = {
      channel: "room",
      sender: meta.nickname,
      text,
      time: new Date().toISOString(),
      ts: Date.now(),
      isAdmin: Boolean(socket.data.isAdmin && socket.data.showCrown !== false),
    };
    recordChatMessage("rooms", meta.chatRoom, msg);
    (() => {
      const __m = Object.assign({}, msg);
      __m.sender = stripCrownEmoji(__m.sender);
      const showCrown = Boolean(socket.data.isAdmin && socket.data.showCrown !== false);
      __m.isAdmin = showCrown;
      if (showCrown && __m.sender) {
        __m.sender = "👑 " + __m.sender;
      }
      io.to(`chatroom:${meta.chatRoom}`).emit("chat:message", __m);
    })();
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
