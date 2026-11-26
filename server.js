const express = require("express");
const path = require("path");
const crypto = require("crypto");
const { Redis } = require("@upstash/redis");

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const VENDOR_PIN = process.env.VENDOR_PIN || "1234";
if (!process.env.VENDOR_PIN) {
  console.warn("[FlashBite] VENDOR_PIN is not set; using default local PIN '1234'.");
}

// Default canteen menu seeded on first run
const DEFAULT_MENU = [
  { id: "1", name: "Masala Samosa (2 pcs)", price: 30, prepTime: "Ready now", available: true },
  { id: "2", name: "Paneer Kathi Roll", price: 75, prepTime: "6-8 min", available: true },
  { id: "3", name: "Vada Pav", price: 25, prepTime: "Ready now", available: true },
  { id: "4", name: "Cold Coffee", price: 50, prepTime: "2-3 min", available: true },
  { id: "5", name: "Aloo Paratha & Curd", price: 60, prepTime: "8-10 min", available: true },
  { id: "6", name: "Ginger Chai", price: 15, prepTime: "Ready now", available: true },
  { id: "7", name: "Veg Fried Rice", price: 80, prepTime: "7-9 min", available: true },
  { id: "8", name: "Chole Bhature", price: 70, prepTime: "5-7 min", available: true }
];

// Storage adapter: Upstash Redis (or Vercel KV) with automatic in-memory fallback
const redisUrl = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

let storage;

if (redisUrl && redisToken) {
  const redis = new Redis({ url: redisUrl, token: redisToken });
  const MENU_KEY = "flashbite:menu";
  const ORDERS_KEY = "flashbite:orders";
  const TOKEN_SEQ_KEY = "flashbite:token_seq";

  storage = {
    async getMenu() {
      let menu = await redis.get(MENU_KEY);
      if (!menu || !Array.isArray(menu) || menu.length === 0) {
        menu = DEFAULT_MENU.map((item) => ({ ...item }));
        await redis.set(MENU_KEY, menu);
      }
      return menu;
    },
    async saveMenu(menu) {
      await redis.set(MENU_KEY, menu);
    },
    async getOrders() {
      const orders = await redis.get(ORDERS_KEY);
      return Array.isArray(orders) ? orders : [];
    },
    async saveOrders(orders) {
      await redis.set(ORDERS_KEY, orders);
    },
    async nextTokenNumber() {
      // Atomic counter starting at 101 -> S-101, S-102, ...
      await redis.setnx(TOKEN_SEQ_KEY, 100);
      const seq = await redis.incr(TOKEN_SEQ_KEY);
      return `S-${seq}`;
    },
    async clearOrders() {
      await redis.set(ORDERS_KEY, []);
    }
  };
} else {
  console.warn(
    "[FlashBite] No Upstash Redis / KV env vars found. Falling back to in-memory storage (resets on restart)."
  );
  let memMenu = DEFAULT_MENU.map((item) => ({ ...item }));
  let memOrders = [];
  let memTokenSeq = 100;

  storage = {
    async getMenu() {
      return memMenu;
    },
    async saveMenu(menu) {
      memMenu = menu;
    },
    async getOrders() {
      return memOrders;
    },
    async saveOrders(orders) {
      memOrders = orders;
    },
    async nextTokenNumber() {
      memTokenSeq += 1;
      return `S-${memTokenSeq}`;
    },
    async clearOrders() {
      memOrders = [];
    }
  };
}

// Wrap async route handlers so unhandled errors consistently return 500
const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

// Timing-safe PIN comparison
function isValidPin(providedPin) {
  if (typeof providedPin !== "string" || !providedPin) return false;
  const a = Buffer.from(providedPin);
  const b = Buffer.from(VENDOR_PIN);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Middleware protecting vendor-only routes
function requireVendorPin(req, res, next) {
  const headerPin = req.get("x-vendor-pin") || "";
  if (!isValidPin(headerPin)) {
    return res.status(401).json({ error: "Invalid or missing vendor PIN" });
  }
  next();
}

// Public: Get current menu and stock status
app.get(
  "/api/menu",
  asyncHandler(async (req, res) => {
    const menu = await storage.getMenu();
    res.json(menu);
  })
);

// Vendor: Toggle item availability
app.post(
  "/api/menu/:id/toggle",
  requireVendorPin,
  asyncHandler(async (req, res) => {
    const menu = await storage.getMenu();
    const item = menu.find((m) => String(m.id) === String(req.params.id));
    if (!item) {
      return res.status(404).json({ error: "Menu item not found" });
    }
    item.available = !item.available;
    await storage.saveMenu(menu);
    res.json(item);
  })
);

// Vendor: Verify PIN before unlocking Vendor Desk
app.post(
  "/api/vendor/verify",
  asyncHandler(async (req, res) => {
    const { pin } = req.body || {};
    if (!isValidPin(String(pin || ""))) {
      return res.status(401).json({ error: "Incorrect vendor PIN" });
    }
    res.json({ ok: true });
  })
);

// Public: Place a new order (prices & totals computed strictly on server)
app.post(
  "/api/orders",
  asyncHandler(async (req, res) => {
    const { name, items } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: "Order must include at least one item" });
    }

    const menu = await storage.getMenu();
    const menuById = new Map(menu.map((m) => [String(m.id), m]));

    // Merge duplicate item IDs if submitted and validate quantities (1-10)
    const qtyById = new Map();
    for (const entry of items) {
      if (!entry || entry.id === undefined || entry.id === null) {
        return res.status(400).json({ error: "Invalid item in order" });
      }
      const id = String(entry.id);
      const qty = Number(entry.qty);
      if (!Number.isInteger(qty) || qty < 1 || qty > 10) {
        return res.status(400).json({ error: "Item quantity must be between 1 and 10" });
      }
      const nextQty = (qtyById.get(id) || 0) + qty;
      if (nextQty > 10) {
        return res.status(400).json({ error: "Item quantity cannot exceed 10" });
      }
      qtyById.set(id, nextQty);
    }

    const verifiedItems = [];
    let total = 0;

    for (const [id, qty] of qtyById.entries()) {
      const menuItem = menuById.get(id);
      if (!menuItem) {
        return res.status(400).json({ error: `Unknown menu item: ${id}` });
      }
      if (!menuItem.available) {
        return res.status(409).json({ error: `${menuItem.name} is currently sold out` });
      }
      const lineTotal = menuItem.price * qty;
      total += lineTotal;
      verifiedItems.push({
        id: menuItem.id,
        name: menuItem.name,
        price: menuItem.price,
        qty
      });
    }

    const cleanName =
      typeof name === "string" && name.trim() ? name.trim().slice(0, 40) : "Student";
    const token = await storage.nextTokenNumber();
    const randomPart = crypto.randomBytes(3).toString("hex");
    const now = Date.now();

    const newOrder = {
      id: `ORD-${now}-${randomPart}`,
      token,
      name: cleanName,
      items: verifiedItems,
      total,
      status: "PLACED",
      createdAt: now,
      readyAt: null,
      collectedAt: null
    };

    const orders = await storage.getOrders();
    orders.push(newOrder);
    await storage.saveOrders(orders);

    res.status(201).json(newOrder);
  })
);

// Public (individual student order): Fetch single order + number of earlier PLACED orders ahead
app.get(
  "/api/orders/:id",
  asyncHandler(async (req, res) => {
    const orders = await storage.getOrders();
    const order = orders.find((o) => String(o.id) === String(req.params.id));
    if (!order) {
      return res.status(404).json({ error: "Order not found" });
    }

    const ahead =
      order.status === "PLACED"
        ? orders.filter((o) => o.status === "PLACED" && o.createdAt < order.createdAt).length
        : 0;

    res.json({ order, ahead });
  })
);

// Vendor: List all orders
app.get(
  "/api/orders",
  requireVendorPin,
  asyncHandler(async (req, res) => {
    const orders = await storage.getOrders();
    res.json(orders);
  })
);

// Vendor: Advance order status (PLACED -> READY -> COLLECTED)
app.patch(
  "/api/orders/:id/status",
  requireVendorPin,
  asyncHandler(async (req, res) => {
    const { status } = req.body || {};
    const allowed = ["PLACED", "READY", "COLLECTED"];
    if (!allowed.includes(status)) {
      return res.status(400).json({ error: "Invalid order status" });
    }

    const orders = await storage.getOrders();
    const order = orders.find((o) => String(o.id) === String(req.params.id));
    if (!order) {
      return res.status(404).json({ error: "Order not found" });
    }

    const now = Date.now();
    order.status = status;
    if (status === "READY" && !order.readyAt) {
      order.readyAt = now;
    }
    if (status === "COLLECTED") {
      if (!order.readyAt) order.readyAt = now;
      order.collectedAt = now;
    }

    await storage.saveOrders(orders);
    res.json(order);
  })
);

// Vendor: Clear all orders between test sessions
app.delete(
  "/api/orders",
  requireVendorPin,
  asyncHandler(async (req, res) => {
    await storage.clearOrders();
    res.json({ ok: true });
  })
);

// Global error handler
app.use((err, req, res, next) => {
  console.error("[FlashBite Server Error]", err);
  res.status(500).json({ error: "Server error" });
});

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`FlashBite running on http://localhost:${PORT}`);
  });
}

module.exports = app;