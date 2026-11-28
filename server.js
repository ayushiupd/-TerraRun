// TerraRun backend: Express + PostgreSQL
// API paths and response shapes are kept compatible with the supplied index.html.
require("dotenv").config();

const express = require("express");
const path = require("path");
const crypto = require("crypto");
const { Pool } = require("pg");

const app = express();
app.use(express.json({ limit: "5mb" }));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : undefined,
  max: Number(process.env.PG_POOL_MAX || 10),
});

const PORT = Number(process.env.PORT || 3000);
const DECAY_MS = 48 * 3600e3;
const CENTER = { lat: 37.7765, lng: -122.4230 };

const rad = d => d * Math.PI / 180;
const hav = (a, b) => {
  const dLat = rad(b[0] - a[0]), dLng = rad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.asin(Math.sqrt(h));
};
const pathLen = points => points.reduce((sum, p, i) => i ? sum + hav(points[i - 1], p) : 0, 0);
const areaKm2 = points => {
  if (!points || points.length < 3) return 0;
  const origin = points[0];
  const xy = points.map(p => [
    (p[1] - origin[1]) * 111320 * Math.cos(rad(origin[0])),
    (p[0] - origin[0]) * 111320
  ]);
  let sum = 0;
  for (let i = 0; i < xy.length; i++) {
    const [x1, y1] = xy[i], [x2, y2] = xy[(i + 1) % xy.length];
    sum += x1 * y2 - x2 * y1;
  }
  return Math.abs(sum / 2) / 1e6;
};
const centroid = points => [
  points.reduce((s, p) => s + p[0], 0) / points.length,
  points.reduce((s, p) => s + p[1], 0) / points.length
];
const inPoly = (pt, poly) => {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [yi, xi] = poly[i], [yj, xj] = poly[j];
    if ((yi > pt[0]) !== (yj > pt[0]) &&
      pt[1] < (xj - xi) * (pt[0] - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};
const hexagon = (lat, lng, radius) => Array.from({ length: 6 }, (_, i) => {
  const a = Math.PI / 3 * i;
  return [
    lat + (radius * Math.sin(a)) / 111320,
    lng + (radius * Math.cos(a)) / (111320 * Math.cos(rad(lat)))
  ];
});
const makeId = prefix => `${prefix}_${crypto.randomBytes(5).toString("hex")}`;
const hashPassword = (password) => {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
};
const verifyPassword = (password, stored) => {
  if (!stored || !stored.includes(":")) return false;
  const [salt, expectedHex] = stored.split(":");
  const actual = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
};
const hashToken = token => crypto.createHash("sha256").update(token).digest("hex");

async function initDb() {
  const schema = `
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      email VARCHAR(255) NOT NULL UNIQUE,
      password_hash TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name VARCHAR(40) NOT NULL DEFAULT 'Loop',
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      distance_m DOUBLE PRECISION NOT NULL CHECK (distance_m >= 0),
      duration_sec INTEGER NOT NULL CHECK (duration_sec > 0),
      speed_kmh NUMERIC(6,2) NOT NULL CHECK (speed_kmh >= 0 AND speed_kmh <= 30),
      is_closed BOOLEAN NOT NULL DEFAULT FALSE,
      gap_m INTEGER NOT NULL DEFAULT 0 CHECK (gap_m >= 0),
      area_km2 NUMERIC(12,4) NOT NULL DEFAULT 0 CHECK (area_km2 >= 0)
    );
    CREATE INDEX IF NOT EXISTS runs_user_recorded_idx ON runs(user_id, recorded_at DESC);
    CREATE TABLE IF NOT EXISTS run_points (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      sequence_no INTEGER NOT NULL CHECK (sequence_no >= 0),
      latitude DOUBLE PRECISION NOT NULL CHECK (latitude BETWEEN -90 AND 90),
      longitude DOUBLE PRECISION NOT NULL CHECK (longitude BETWEEN -180 AND 180),
      UNIQUE(run_id, sequence_no)
    );
    CREATE INDEX IF NOT EXISTS run_points_run_idx ON run_points(run_id, sequence_no);
    CREATE TABLE IF NOT EXISTS kingdoms (
      id TEXT PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      owner_name VARCHAR(100) NOT NULL,
      polygon JSONB NOT NULL CHECK (jsonb_typeof(polygon) = 'array'),
      strength INTEGER NOT NULL DEFAULT 0 CHECK (strength BETWEEN 0 AND 100),
      last_run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS kingdoms_owner_idx ON kingdoms(owner_id);
    CREATE TABLE IF NOT EXISTS kingdom_claims (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      kingdom_id TEXT NOT NULL REFERENCES kingdoms(id) ON DELETE CASCADE,
      previous_owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      new_owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
      event_type VARCHAR(20) NOT NULL CHECK (event_type IN ('claimed','conquered','reinforced')),
      claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS kingdom_claims_kingdom_time_idx
      ON kingdom_claims(kingdom_id, claimed_at DESC);
  `;
  await pool.query(schema);

  // Seed two neutral demo opponents so the map is populated on first launch.
  await pool.query(
    `INSERT INTO users (id, name, email, password_hash)
     VALUES ('seed1','Maya Moves','demo.maya@terrarun.app',NULL),
            ('seed2','Dario Run','demo.dario@terrarun.app',NULL)
     ON CONFLICT (id) DO NOTHING`
  );
  const seeds = [
    { id: "k_hayes", name: "Hayes Valley", owner: "seed1", ownerName: "mayamoves",
      poly: hexagon(37.7765, -122.4150, 260), strength: 72, ago: 6 },
    { id: "k_alamo", name: "Alamo", owner: "seed2", ownerName: "dariorun",
      poly: hexagon(37.7775, -122.4330, 200), strength: 61, ago: 20 }
  ];
  for (const k of seeds) {
    await pool.query(
      `INSERT INTO kingdoms (id,name,owner_id,owner_name,polygon,strength,last_run_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,NOW()-($7 * INTERVAL '1 hour'))
       ON CONFLICT (id) DO NOTHING`,
      [k.id, k.name, k.owner, k.ownerName, JSON.stringify(k.poly), k.strength, k.ago]
    );
  }
}

async function getUserStats(userId) {
  const { rows } = await pool.query(
    `SELECT id, name, recorded_at, distance_m, duration_sec, speed_kmh, is_closed, gap_m, area_km2
     FROM runs WHERE user_id=$1 ORDER BY recorded_at ASC`, [userId]
  );
  const runs = rows.map(r => ({
    id: r.id, name: r.name, at: new Date(r.recorded_at).getTime(),
    distance: Number(r.distance_m), duration: Number(r.duration_sec),
    speed: Number(r.speed_kmh), closed: r.is_closed, gap: r.gap_m, area: Number(r.area_km2)
  }));
  const cutoff = Date.now() - 10 * 86400e3;
  const recent = runs.filter(r => r.at > cutoff);
  const days = new Set(recent.map(r => new Date(r.at).toDateString())).size;
  const avgSpeed = recent.length ? recent.reduce((s, r) => s + r.speed, 0) / recent.length : 0;
  const speedScore = Math.min(100, Math.round(avgSpeed / 14 * 100));
  const consistency = Math.round(days / 10 * 100);
  return {
    runs, avgSpeed: +avgSpeed.toFixed(1), speedScore, consistency, daysActive: days,
    strength: Math.round(speedScore * 0.4 + consistency * 0.6),
    totalKm: +runs.reduce((s, r) => s + r.distance / 1000, 0).toFixed(1)
  };
}
const publicUser = async u => {
  const stats = await getUserStats(u.id);
  return { id: u.id, name: u.name, email: u.email, level: 1 + Math.floor(stats.totalKm / 20) };
};
const kingdomView = k => {
  const lastRun = new Date(k.last_run_at).getTime();
  const decayIn = Math.max(0, lastRun + DECAY_MS - Date.now());
  const overdue = Math.max(0, Date.now() - (lastRun + DECAY_MS));
  const strength = Math.max(0, Number(k.strength) -
    Math.floor(overdue / 86400e3 + (overdue > 0 ? 1 : 0)) * 3);
  const poly = typeof k.polygon === "string" ? JSON.parse(k.polygon) : k.polygon;
  return {
    id: k.id, name: k.name, owner: k.owner_id, ownerName: k.owner_name,
    poly, strength, lastRun, decayInMs: decayIn,
    area: +areaKm2(poly).toFixed(2), status: decayIn <= 0 ? "Decaying" : "Owned"
  };
};
async function createSession(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  await pool.query(
    `INSERT INTO sessions(token_hash,user_id,expires_at)
     VALUES($1,$2,NOW()+INTERVAL '30 days')`,
    [hashToken(token), userId]
  );
  return token;
}

async function auth(req, res, next) {
  try {
    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!token) return res.status(401).json({ error: "Not signed in" });
    const { rows } = await pool.query(
      `SELECT u.id,u.name,u.email,u.password_hash
       FROM sessions s JOIN users u ON u.id=s.user_id
       WHERE s.token_hash=$1 AND s.expires_at>NOW()`,
      [hashToken(token)]
    );
    if (!rows[0]) return res.status(401).json({ error: "Not signed in" });
    req.user = rows[0];
    req.tokenHash = hashToken(token);
    next();
  } catch (err) { next(err); }
}

// ---------- authentication ----------
app.post("/api/auth/register", async (req, res, next) => {
  try {
    const { name, email, password } = req.body || {};
    if (!name || !/\S+@\S+\.\S+/.test(email || "") || (password || "").length < 6)
      return res.status(400).json({ error: "Name, valid email and 6+ char password required" });
    const id = makeId("u");
    const { rows } = await pool.query(
      `INSERT INTO users(id,name,email,password_hash) VALUES($1,$2,$3,$4)
       RETURNING id,name,email,password_hash`,
      [id, name.trim().slice(0, 100), email.trim().toLowerCase(), hashPassword(password)]
    );
    const token = await createSession(id);
    res.json({ token, user: await publicUser(rows[0]) });
  } catch (err) {
    if (err.code === "23505") return res.status(409).json({ error: "Email already registered" });
    next(err);
  }
});

app.post("/api/auth/login", async (req, res, next) => {
  try {
    const { email, password } = req.body || {};
    const { rows } = await pool.query(
      `SELECT id,name,email,password_hash FROM users WHERE email=$1`,
      [(email || "").trim().toLowerCase()]
    );
    const user = rows[0];
    if (!user || !verifyPassword(password || "", user.password_hash))
      return res.status(401).json({ error: "Invalid email or password" });
    res.json({ token: await createSession(user.id), user: await publicUser(user) });
  } catch (err) { next(err); }
});

// Demo-only social login. It does NOT verify a real Google or Apple identity.
app.post("/api/auth/social", async (req, res, next) => {
  try {
    const provider = req.body?.provider === "apple" ? "apple" : "google";
    const email = `demo.${provider}@terrarun.app`;
    let { rows } = await pool.query(
      `SELECT id,name,email,password_hash FROM users WHERE email=$1`, [email]
    );
    let user = rows[0];
    if (!user) {
      const id = makeId("u");
      ({ rows } = await pool.query(
        `INSERT INTO users(id,name,email) VALUES($1,$2,$3)
         RETURNING id,name,email,password_hash`,
        [id, provider === "apple" ? "Apple Demo Runner" : "Google Demo Runner", email]
      ));
      user = rows[0];
    }
    res.json({ token: await createSession(user.id), user: await publicUser(user), demo: true });
  } catch (err) { next(err); }
});

app.post("/api/auth/logout", auth, async (req, res, next) => {
  try {
    await pool.query("DELETE FROM sessions WHERE token_hash=$1", [req.tokenHash]);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ---------- user and game APIs ----------
app.get("/api/me", auth, async (req, res, next) => {
  try {
    const stats = await getUserStats(req.user.id);
    const { rows } = await pool.query(
      "SELECT * FROM kingdoms WHERE owner_id=$1 ORDER BY created_at DESC", [req.user.id]
    );
    const mine = rows.map(kingdomView);
    res.json({
      user: await publicUser(req.user),
      stats: {
        ...stats, runs: undefined, runCount: stats.runs.length, kingdoms: mine.length,
        areaKm2: +mine.reduce((sum, k) => sum + k.area, 0).toFixed(2)
      },
      kingdoms: mine, recentRuns: stats.runs.slice(-5).reverse()
    });
  } catch (err) { next(err); }
});

app.get("/api/kingdoms", auth, async (_req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT * FROM kingdoms ORDER BY created_at");
    res.json({ center: CENTER, kingdoms: rows.map(kingdomView) });
  } catch (err) { next(err); }
});

app.post("/api/kingdoms/:id/challenge", auth, async (req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT * FROM kingdoms WHERE id=$1", [req.params.id]);
    const k = rows[0];
    if (!k) return res.status(404).json({ error: "Kingdom not found" });
    if (k.owner_id === req.user.id) return res.status(400).json({ error: "That is already your kingdom" });
    const me = await getUserStats(req.user.id);
    const need = kingdomView(k).strength;
    res.json({
      ok: true, kingdomId: k.id, name: k.name, need: need + 1, yourStrength: me.strength,
      message: me.strength > need
        ? "You are strong enough. Run a loop through this kingdom to conquer it!"
        : `You need KS > ${need} to conquer. Keep running to build consistency.`
    });
  } catch (err) { next(err); }
});

app.post("/api/runs", auth, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { points, duration, name, challengeId } = req.body || {};
    if (!Array.isArray(points) || points.length < 8 || !(Number(duration) > 0))
      return res.status(400).json({ error: "Run too short to validate" });
    const pts = points.map(p => [Number(p?.[0]), Number(p?.[1])]);
    if (pts.some(p => !Number.isFinite(p[0]) || !Number.isFinite(p[1]) ||
      p[0] < -90 || p[0] > 90 || p[1] < -180 || p[1] > 180))
      return res.status(400).json({ error: "Bad GPS data" });

    const distance = pathLen(pts);
    const runDuration = Math.floor(Number(duration));
    const speed = distance / runDuration * 3.6;
    const gap = hav(pts[0], pts[pts.length - 1]);
    const closed = gap <= 20 && distance >= 300;
    const area = closed ? areaKm2(pts) : 0;
    if (speed > 30) return res.status(400).json({ error: "Speed looks too high for running (anti-cheat)" });

    const run = {
      id: makeId("r"), userId: req.user.id, at: Date.now(), distance,
      duration: runDuration, speed: +speed.toFixed(1), closed,
      gap: Math.round(gap), area: +area.toFixed(2),
      name: (name || "Loop").slice(0, 40)
    };

    await client.query("BEGIN");
    await client.query(
      `INSERT INTO runs(id,user_id,name,recorded_at,distance_m,duration_sec,speed_kmh,is_closed,gap_m,area_km2)
       VALUES($1,$2,$3,to_timestamp($4/1000.0),$5,$6,$7,$8,$9,$10)`,
      [run.id, run.userId, run.name, run.at, run.distance, run.duration, run.speed,
       run.closed, run.gap, run.area]
    );
    for (let i = 0; i < pts.length; i++) {
      await client.query(
        "INSERT INTO run_points(run_id,sequence_no,latitude,longitude) VALUES($1,$2,$3,$4)",
        [run.id, i, pts[i][0], pts[i][1]]
      );
    }

    let result = {
      run, event: closed ? "loop" : "open",
      message: closed ? "" : `Loop not closed (${Math.round(gap)} m gap). Start and finish within 20 m to claim.`
    };

    if (closed) {
      // Stats include the run just inserted; calculate inside this transaction.
      const { rows: recentRows } = await client.query(
        `SELECT recorded_at,speed_kmh FROM runs WHERE user_id=$1 AND recorded_at>NOW()-INTERVAL '10 days'`,
        [req.user.id]
      );
      const days = new Set(recentRows.map(r => new Date(r.recorded_at).toDateString())).size;
      const avgSpeed = recentRows.length
        ? recentRows.reduce((s, r) => s + Number(r.speed_kmh), 0) / recentRows.length : 0;
      const ks = Math.round(Math.min(100, Math.round(avgSpeed / 14 * 100)) * 0.4 + Math.round(days / 10 * 100) * 0.6);
      const c = centroid(pts);

      const { rows: allKingdoms } = await client.query("SELECT * FROM kingdoms FOR UPDATE");
      const kingdoms = allKingdoms.map(kingdomView);
      const rival = allKingdoms.find(k => k.owner_id !== req.user.id &&
        (inPoly(c, typeof k.polygon === "string" ? JSON.parse(k.polygon) : k.polygon) || k.id === challengeId));
      const own = allKingdoms.find(k => k.owner_id === req.user.id &&
        (inPoly(c, typeof k.polygon === "string" ? JSON.parse(k.polygon) : k.polygon) ||
         hav(centroid(typeof k.polygon === "string" ? JSON.parse(k.polygon) : k.polygon), c) < 400));

      if (own) {
        const oldPoly = typeof own.polygon === "string" ? JSON.parse(own.polygon) : own.polygon;
        const newPoly = area > areaKm2(oldPoly) ? pts : oldPoly;
        await client.query(
          `UPDATE kingdoms SET last_run_at=NOW(),strength=$2,polygon=$3::jsonb WHERE id=$1`,
          [own.id, ks, JSON.stringify(newPoly)]
        );
        await client.query(
          `INSERT INTO kingdom_claims(kingdom_id,previous_owner_id,new_owner_id,run_id,event_type)
           VALUES($1,$2,$2,$3,'reinforced')`, [own.id, req.user.id, run.id]
        );
        const { rows } = await client.query("SELECT * FROM kingdoms WHERE id=$1", [own.id]);
        result = { ...result, event: "reinforced", kingdom: kingdomView(rows[0]), message: `${own.name} reinforced. Decay timer reset.` };
      } else if (rival) {
        const need = kingdomView(rival).strength;
        if (ks > need) {
          await client.query(
            `UPDATE kingdoms SET owner_id=$2,owner_name=$3,polygon=$4::jsonb,strength=$5,last_run_at=NOW()
             WHERE id=$1`,
            [rival.id, req.user.id, req.user.name, JSON.stringify(pts), ks]
          );
          await client.query(
            `INSERT INTO kingdom_claims(kingdom_id,previous_owner_id,new_owner_id,run_id,event_type)
             VALUES($1,$2,$3,$4,'conquered')`,
            [rival.id, rival.owner_id, req.user.id, run.id]
          );
          const { rows } = await client.query("SELECT * FROM kingdoms WHERE id=$1", [rival.id]);
          result = { ...result, event: "conquered", kingdom: kingdomView(rows[0]), message: `You conquered ${rival.name}!` };
        } else {
          result = { ...result, event: "failed", message: `Your KS ${ks} is not above ${need}. Build speed and consistency, then try again.` };
        }
      } else {
        const id = makeId("k");
        const kingdomName = run.name;
        await client.query(
          `INSERT INTO kingdoms(id,name,owner_id,owner_name,polygon,strength,last_run_at)
           VALUES($1,$2,$3,$4,$5::jsonb,$6,NOW())`,
          [id, kingdomName, req.user.id, req.user.name, JSON.stringify(pts), ks]
        );
        await client.query(
          `INSERT INTO kingdom_claims(kingdom_id,previous_owner_id,new_owner_id,run_id,event_type)
           VALUES($1,NULL,$2,$3,'claimed')`, [id, req.user.id, run.id]
        );
        const { rows } = await client.query("SELECT * FROM kingdoms WHERE id=$1", [id]);
        result = { ...result, event: "claimed", kingdom: kingdomView(rows[0]), message: `New kingdom "${kingdomName}" claimed (${run.area} km²).` };
      }
    }

    await client.query("COMMIT");
    res.json(result);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    next(err);
  } finally {
    client.release();
  }
});

app.get("/api/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, database: "connected" });
  } catch {
    res.status(503).json({ ok: false, database: "disconnected" });
  }
});

// Serve the supplied frontend without exposing backend source/config files.
app.get("/", (_req, res) => res.sendFile(path.join(__dirname, "index.html")));

app.use((err, _req, res, _next) => {
  console.error(err);
  if (err.code === "23503") return res.status(400).json({ error: "Related record was not found" });
  res.status(500).json({ error: "Server error. Check the backend terminal for details." });
});

initDb()
  .then(() => app.listen(PORT, () => console.log(`TerraRun running at http://localhost:${PORT}`)))
  .catch(err => {
    console.error("Could not initialize PostgreSQL:", err.message);
    process.exit(1);
  });

process.on("SIGINT", async () => { await pool.end(); process.exit(0); });
process.on("SIGTERM", async () => { await pool.end(); process.exit(0); });
