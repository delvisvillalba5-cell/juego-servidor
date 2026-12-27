const express = require("express");
const http = require("http");
const path = require("path");
const cors = require("cors");
const { Server } = require("socket.io");
const crypto = require("crypto");

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] },
  pingTimeout: 25000,
  pingInterval: 10000
});

const COMMISSION_RATE = 0.20;
const ENTRY_FEE_USD = 1.00;

const CATALOG = {
  weapons: {
    ak_phantom: { name: "AK Phantom", priceDiamonds: 120 },
    mp5_viper: { name: "MP5 Viper", priceDiamonds: 90 }
  },
  outfits: {
    shadow_ops: { name: "Traje Shadow Ops", priceDiamonds: 150 },
    neon_rogue: { name: "Traje Neon Rogue", priceDiamonds: 200 }
  },
  passes: {
    elite_pass_s1: { name: "Pase Élite T1", priceDiamonds: 300 }
  }
};

// En producción reemplaza estos mapas por PostgreSQL/Redis
const users = new Map();
const rooms = new Map();
const rechargeIntents = new Map();

function getOrCreateUser(userId, nick = "Jugador") {
  if (!users.has(userId)) {
    users.set(userId, {
      id: userId,
      nick,
      balanceUsd: 5.00, // Saldo demo inicial para pruebas
      diamonds: 100,
      inventory: {
        weapons: ["mp5_viper"],
        outfits: [],
        passes: []
      },
      equipped: { weapon: "mp5_viper", outfit: null }
    });
  }
  return users.get(userId);
}

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "juego-servidor-1", rooms: rooms.size });
});

app.get("/shop", (_req, res) => {
  res.json({ entryFeeUsd: ENTRY_FEE_USD, commissionRate: COMMISSION_RATE, catalog: CATALOG });
});

// Crear intención de recarga de diamantes (conectar webhook real de pago aquí)
app.post("/diamonds/recharge-intent", (req, res) => {
  const { userId, packDiamonds, amountUsd } = req.body;
  if (!userId || !packDiamonds || !amountUsd) {
    return res.status(400).json({ error: "Datos incompletos" });
  }
  const intentId = "rc_" + crypto.randomBytes(6).toString("hex");
  rechargeIntents.set(intentId, {
    intentId,
    userId,
    packDiamonds: Number(packDiamonds),
    amountUsd: Number(amountUsd),
    status: "pending"
  });
  res.json({ intentId, status: "pending" });
});

// Confirmación idempotente (simula webhook verificado)
app.post("/diamonds/confirm", (req, res) => {
  const { intentId, proofToken } = req.body;
  const intent = rechargeIntents.get(intentId);
  if (!intent) return res.status(404).json({ error: "Intento no encontrado" });
  if (intent.status === "credited") {
    const user = getOrCreateUser(intent.userId);
    return res.json({ ok: true, alreadyCredited: true, diamonds: user.diamonds });
  }
  if (!proofToken) return res.status(400).json({ error: "Falta comprobante/firma" });

  const user = getOrCreateUser(intent.userId);
  user.diamonds += intent.packDiamonds;
  intent.status = "credited";
  res.json({ ok: true, diamonds: user.diamonds });
});

app.post("/shop/buy", (req, res) => {
  const { userId, category, itemId } = req.body;
  const item = CATALOG[category]?.[itemId];
  if (!item) return res.status(404).json({ error: "Ítem no válido" });

  const user = getOrCreateUser(userId);
  if (user.diamonds < item.priceDiamonds) {
    return res.status(400).json({ error: "Diamantes insuficientes" });
  }
  if (user.inventory[category].includes(itemId)) {
    return res.status(409).json({ error: "Ya posees este ítem" });
  }

  user.diamonds -= item.priceDiamonds;
  user.inventory[category].push(itemId);
  if (category === "weapons") user.equipped.weapon = itemId;
  if (category === "outfits") user.equipped.outfit = itemId;

  res.json({ ok: true, user });
});

io.on("connection", (socket) => {
  socket.on("auth", ({ userId, nick }) => {
    const user = getOrCreateUser(userId, nick);
    socket.data.userId = user.id;
    socket.emit("profile", user);
  });

  socket.on("create_room", ({ mode = "1v1", vision = "BR" }) => {
    const userId = socket.data.userId;
    if (!userId) return socket.emit("error_msg", "Autentícate primero");
    const user = getOrCreateUser(userId);

    if (user.balanceUsd < ENTRY_FEE_USD) {
      return socket.emit("error_msg", "Saldo insuficiente para apuesta de $1");
    }

    const maxPlayers = mode === "4v4" ? 8 : 2;
    const roomId = "room_" + crypto.randomBytes(3).toString("hex");

    user.balanceUsd = Number((user.balanceUsd - ENTRY_FEE_USD).toFixed(2));

    const room = {
      id: roomId,
      mode,
      vision, // "BR" | "DECRA" | "TACTICAL"
      maxPlayers,
      entryFeeUsd: ENTRY_FEE_USD,
      escrowPool: ENTRY_FEE_USD,
      status: "waiting",
      zoneRadius: 420,
      players: {
        [userId]: {
          id: userId,
          socketId: socket.id,
          team: "A",
          x: 160,
          y: 160,
          hp: 100,
          alive: true,
          kills: 0
        }
      }
    };

    rooms.set(roomId, room);
    socket.join(roomId);
    socket.emit("room_state", room);
    socket.emit("profile", user);
  });

  socket.on("join_room", ({ roomId }) => {
    const userId = socket.data.userId;
    const room = rooms.get(roomId);
    if (!room || room.status !== "waiting") return socket.emit("error_msg", "Sala no disponible");

    const count = Object.keys(room.players).length;
    if (count >= room.maxPlayers) return socket.emit("error_msg", "Sala llena");

    const user = getOrCreateUser(userId);
    if (room.players[userId]) return;
    if (user.balanceUsd < room.entryFeeUsd) {
      return socket.emit("error_msg", "Saldo insuficiente para apuesta de $1");
    }

    user.balanceUsd = Number((user.balanceUsd - room.entryFeeUsd).toFixed(2));
    room.escrowPool = Number((room.escrowPool + room.entryFeeUsd).toFixed(2));

    const team = count < room.maxPlayers / 2 ? "A" : "B";
    room.players[userId] = {
      id: userId,
      socketId: socket.id,
      team,
      x: team === "A" ? 180 : 620,
      y: 260,
      hp: 100,
      alive: true,
      kills: 0
    };

    socket.join(roomId);
    io.to(roomId).emit("room_state", room);
    io.to(socket.id).emit("profile", user);

    if (Object.keys(room.players).length === room.maxPlayers) {
      room.status = "playing";
      io.to(roomId).emit("match_start", { roomId, mode: room.mode, vision: room.vision });
    }
  });

  socket.on("move", ({ roomId, dx, dy }) => {
    const room = rooms.get(roomId);
    const p = room?.players?.[socket.data.userId];
    if (!room || !p || !p.alive || room.status !== "playing") return;

    const speed = 10;
    p.x = Math.max(40, Math.min(760, p.x + Number(dx || 0) * speed));
    p.y = Math.max(40, Math.min(480, p.y + Number(dy || 0) * speed));
    io.to(roomId).emit("players_sync", room.players);
  });

  socket.on("shoot", ({ roomId, targetId }) => {
    const room = rooms.get(roomId);
    const shooter = room?.players?.[socket.data.userId];
    const target = room?.players?.[targetId];
    if (!room || !shooter || !target || !shooter.alive || !target.alive) return;
    if (shooter.team === target.team) return;

    target.hp -= 35;
    if (target.hp <= 0) {
      target.hp = 0;
      target.alive = false;
      shooter.kills += 1;
    }

    io.to(roomId).emit("players_sync", room.players);
    checkMatchEnd(room);
  });
});

function checkMatchEnd(room) {
  const alivePlayers = Object.values(room.players).filter((p) => p.alive);
  const aliveTeams = [...new Set(alivePlayers.map((p) => p.team))];
  if (aliveTeams.length !== 1) return;

  const winningTeam = aliveTeams[0];
  const gross = room.escrowPool;
  const commission = Number((gross * COMMISSION_RATE).toFixed(2));
  const netPrize = Number((gross - commission).toFixed(2));

  const winners = Object.values(room.players).filter((p) => p.team === winningTeam);
  const share = Number((netPrize / winners.length).toFixed(2));

  for (const w of winners) {
    const u = users.get(w.id);
    if (u) {
      u.balanceUsd = Number((u.balanceUsd + share).toFixed(2));
      io.to(w.socketId).emit("profile", u);
    }
  }

  room.status = "finished";
  io.to(room.id).emit("match_end", {
    winningTeam,
    grossPool: gross,
    commission,
    netPrize,
    sharePerWinner: share
  });
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log("Servidor activo en puerto", PORT));
