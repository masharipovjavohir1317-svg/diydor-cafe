const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = Number(process.env.PORT || 3000);
const HOST = "0.0.0.0";
const DATA_DIR = process.env.DIYDOR_DATA_DIR || path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "diydor-db.json");

app.set("trust proxy", 1);
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

const defaults = () => ({
  cafe: "Diydor", tables: 12, service: 0, seq: 5,
  users: [
    { id: 1, name: "Administrator", pin: process.env.ADMIN_PIN || "1111", role: "admin" },
    { id: 2, name: "Ofitsiant 1", pin: "2222", role: "waiter" },
    { id: 3, name: "Kassir", pin: "3333", role: "cashier" },
    { id: 4, name: "Oshpaz", pin: "4444", role: "kitchen" }
  ],
  menu: [
    { id: 1, name: "Osh", category: "Asosiy taomlar", price: 45000, active: true },
    { id: 2, name: "Lag'mon", category: "Asosiy taomlar", price: 38000, active: true },
    { id: 3, name: "Shashlik (mol go'shti)", category: "Asosiy taomlar", price: 18000, active: true },
    { id: 4, name: "Manti (4 dona)", category: "Asosiy taomlar", price: 32000, active: true },
    { id: 5, name: "Mastava", category: "Sho'rvalar", price: 28000, active: true },
    { id: 6, name: "Achichuk salat", category: "Salatlar", price: 15000, active: true },
    { id: 7, name: "Non", category: "Salatlar", price: 4000, active: true },
    { id: 8, name: "Choy (choynak)", category: "Ichimliklar", price: 8000, active: true },
    { id: 9, name: "Kompot", category: "Ichimliklar", price: 10000, active: true },
    { id: 10, name: "Coca-Cola 0.5L", category: "Ichimliklar", price: 9000, active: true }
  ],
  orders: []
});

fs.mkdirSync(DATA_DIR, { recursive: true });
if (process.env.NODE_ENV === "production" && !/^\d{4}$/.test(process.env.ADMIN_PIN || "")) {
  throw new Error("Production uchun ADMIN_PIN muhit o'zgaruvchisiga 4 xonali PIN kiriting.");
}
let db;
function loadDb() {
  try {
    db = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    if (!db.users || !db.menu || !db.orders) throw new Error("invalid db");
  } catch {
    db = defaults();
    saveDb();
  }
}
function saveDb() {
  const temp = DATA_FILE + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(db, null, 2), "utf8");
  fs.renameSync(temp, DATA_FILE);
}
loadDb();

const sessions = new Map();
const sub = o => o.items.filter(i => !i.cancelled).reduce((s, i) => s + i.price * i.qty, 0);
const calcTotal = (s, d, v) => Math.round(s * (1 - d / 100) * (1 + v / 100));
const view = o => ({ ...o, subtotal: sub(o), total: calcTotal(sub(o), 0, db.service) });
const nextId = () => db.seq++;
const fail = (res, status, error) => res.status(status).json({ error });
const roles = ["admin", "waiter", "cashier", "kitchen"];

function auth(req, res, next) {
  const token = req.get("x-auth-token");
  const userId = sessions.get(String(token));
  const user = db.users.find(u => String(u.id) === String(userId));
  if (!user) return fail(res, 401, "Qayta PIN bilan kiring");
  req.user = user;
  next();
}
function allow(req, ...allowed) {
  return req.user.role === "admin" || allowed.includes(req.user.role);
}
function changed() { io.emit("data-change"); }

const loginAttempts = new Map();
app.post("/api/login", (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const record = loginAttempts.get(ip);
  if (record && record.blockedUntil > now) return fail(res, 429, "Juda ko'p urinish. 15 daqiqadan keyin qayta urinib ko'ring.");
  const pin = String(req.body.pin || "");
  const user = db.users.find(u => u.pin === pin);
  if (!user) {
    const attempts = record && now - record.startedAt < 15 * 60 * 1000 ? record.attempts + 1 : 1;
    loginAttempts.set(ip, { startedAt: now, attempts, blockedUntil: attempts >= 10 ? now + 15 * 60 * 1000 : 0 });
    return fail(res, 400, "PIN noto'g'ri");
  }
  loginAttempts.delete(ip);
  const token = `${user.id}-${require("crypto").randomBytes(32).toString("hex")}`;
  sessions.set(token, user.id);
  res.json({ token, user: { id: user.id, name: user.name, role: user.role } });
});

app.get("/api/state", auth, (req, res) => {
  const u = req.user;
  res.json({
    me: { id: u.id, name: u.name, role: u.role },
    cafe: db.cafe, tables: db.tables, service: db.service,
    menu: u.role === "admin" ? db.menu : db.menu.filter(m => m.active),
    orders: db.orders.filter(o => o.status === "open").map(view),
    users: u.role === "admin" ? db.users : undefined
  });
});

app.post("/api/order", auth, (req, res) => {
  if (!allow(req, "waiter")) return fail(res, 403, "Ruxsat yo'q");
  const table = Number(req.body.table);
  if (!(Number.isInteger(table) && table >= 1 && table <= db.tables)) return fail(res, 400, "Stol noto'g'ri");
  const lines = Array.isArray(req.body.items) ? req.body.items.filter(l => Number(l.qty) > 0) : [];
  if (!lines.length) return fail(res, 400, "Buyurtma bo'sh");
  let order = db.orders.find(o => o.table === table && o.status === "open");
  if (!order) {
    order = { id: nextId(), table, status: "open", createdAt: Date.now(), waiter: req.user.name, items: [] };
    db.orders.push(order);
  }
  for (const line of lines) {
    const menu = db.menu.find(m => m.id === Number(line.menuId) && m.active);
    if (!menu) continue;
    order.items.push({
      id: nextId(), menuId: menu.id, name: menu.name, price: menu.price,
      qty: Math.min(99, Math.floor(Number(line.qty))),
      note: String(line.note || "").slice(0, 80), status: "new",
      cancelled: false, by: req.user.name, ts: Date.now()
    });
  }
  saveDb(); changed(); res.json(view(order));
});

app.post("/api/item", auth, (req, res) => {
  const order = db.orders.find(o => o.id === Number(req.body.orderId) && o.status === "open");
  const item = order && order.items.find(i => i.id === Number(req.body.itemId));
  if (!item) return fail(res, 404, "Buyurtma yoki taom topilmadi");
  if (req.body.status === "ready" && allow(req, "kitchen")) item.status = "ready";
  else if (req.body.status === "served" && allow(req, "waiter")) item.status = "served";
  else if (req.body.status === "cancel" && req.user.role === "admin") item.cancelled = true;
  else return fail(res, 403, "Ruxsat yo'q");
  saveDb(); changed(); res.json(view(order));
});

app.post("/api/pay", auth, (req, res) => {
  if (!allow(req, "cashier")) return fail(res, 403, "Ruxsat yo'q");
  const order = db.orders.find(o => o.id === Number(req.body.orderId) && o.status === "open");
  if (!order) return fail(res, 404, "Buyurtma topilmadi");
  const discount = Math.min(100, Math.max(0, Number(req.body.discount) || 0));
  Object.assign(order, {
    status: "paid", paidAt: Date.now(), method: req.body.method === "card" ? "card" : "cash",
    discount, service: db.service, subtotal: sub(order),
    total: calcTotal(sub(order), discount, db.service), cashier: req.user.name
  });
  saveDb(); changed(); res.json(order);
});

app.get("/api/report", auth, (req, res) => {
  if (!allow(req, "cashier")) return fail(res, 403, "Ruxsat yo'q");
  const from = Number(req.query.from), to = Number(req.query.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return fail(res, 400, "Sana oralig'i noto'g'ri");
  const paid = db.orders.filter(o => o.status === "paid" && o.paidAt >= from && o.paidAt < to);
  const top = {};
  for (const o of paid) for (const i of o.items) if (!i.cancelled) top[i.name] = (top[i.name] || 0) + i.qty;
  const sum = f => paid.filter(f).reduce((s, o) => s + o.total, 0);
  res.json({
    count: paid.length, total: sum(() => true), cash: sum(o => o.method === "cash"),
    card: sum(o => o.method === "card"),
    top: Object.entries(top).sort((a, b) => b[1] - a[1]).slice(0, 8),
    orders: paid.sort((a, b) => b.paidAt - a.paidAt)
  });
});

app.post("/api/admin/menu", auth, (req, res) => {
  if (req.user.role !== "admin") return fail(res, 403, "Faqat administrator");
  const body = req.body, price = Math.round(Number(body.price));
  if (!body.name || !(price >= 0)) return fail(res, 400, "Nom va narx kerak");
  const rec = { name: String(body.name).slice(0, 60), category: String(body.category || "Boshqa").slice(0, 40), price, active: body.active !== false };
  if (body.id) {
    const item = db.menu.find(x => x.id === Number(body.id));
    if (!item) return fail(res, 404, "Taom topilmadi");
    Object.assign(item, rec);
  } else db.menu.push({ id: nextId(), ...rec });
  saveDb(); changed(); res.json({ ok: true });
});
app.post("/api/admin/menu-delete", auth, (req, res) => {
  if (req.user.role !== "admin") return fail(res, 403, "Faqat administrator");
  db.menu = db.menu.filter(x => x.id !== Number(req.body.id));
  saveDb(); changed(); res.json({ ok: true });
});
app.post("/api/admin/user", auth, (req, res) => {
  if (req.user.role !== "admin") return fail(res, 403, "Faqat administrator");
  const body = req.body, pin = String(body.pin || "");
  if (!body.name || !/^\d{4}$/.test(pin)) return fail(res, 400, "Ism va 4 xonali PIN kerak");
  if (db.users.some(x => x.pin === pin && x.id !== Number(body.id))) return fail(res, 400, "Bu PIN band");
  if (!roles.includes(body.role)) return fail(res, 400, "Rol noto'g'ri");
  const rec = { name: String(body.name).slice(0, 40), pin, role: body.role };
  if (body.id) {
    const user = db.users.find(x => x.id === Number(body.id));
    if (!user) return fail(res, 404, "Xodim topilmadi");
    const pinChanged = user.pin !== pin;
    Object.assign(user, rec);
    if (pinChanged) for (const [token, id] of sessions) if (id === user.id) sessions.delete(token);
  } else db.users.push({ id: nextId(), ...rec });
  saveDb(); changed(); res.json({ ok: true });
});
app.post("/api/admin/user-delete", auth, (req, res) => {
  if (req.user.role !== "admin") return fail(res, 403, "Faqat administrator");
  if (Number(req.body.id) === req.user.id) return fail(res, 400, "O'zingizni o'chira olmaysiz");
  const id = Number(req.body.id);
  db.users = db.users.filter(x => x.id !== id);
  for (const [token, userId] of sessions) if (userId === id) sessions.delete(token);
  saveDb(); changed(); res.json({ ok: true });
});
app.post("/api/admin/settings", auth, (req, res) => {
  if (req.user.role !== "admin") return fail(res, 403, "Faqat administrator");
  const t = Math.floor(Number(req.body.tables)), service = Number(req.body.service);
  if (t >= 1 && t <= 200) db.tables = t;
  if (service >= 0 && service <= 50) db.service = service;
  if (req.body.cafe) db.cafe = String(req.body.cafe).slice(0, 40);
  saveDb(); changed(); res.json({ ok: true });
});

app.get("/api/health", (_req, res) => res.json({ ok: true, app: "Diydor internet server" }));
app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

io.on("connection", socket => {
  // All clients receive a lightweight refresh event after a successful update.
});

server.listen(PORT, HOST, () => {
  console.log("\\n====================================");
  console.log("  DIYDOR INTERNET SERVER ISHLAMOQDA");
  console.log(`  Server porti: ${PORT}`);
  console.log(`  Saqlash papkasi: ${DATA_DIR}`);
  console.log("====================================\\n");
});
