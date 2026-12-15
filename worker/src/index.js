// Cloudflare Worker：纽约送餐下单 + 店里设备取单（D1 存订单）
// 契约：POST /api/order 下单 → GET /api/agent/pending 取单 → POST /api/agent/status 回写
// 多租户：根路径 / 继续服务 Store 1（tenant 'legacy'，key = env.AGENT_KEY）；
//        /s/{slug}/... 服务 stores 表里对应的独立店铺。
import * as D from "./delivery.js";
import * as C from "./catalog.js";
import * as S from "./schedule.js";
import { renderDashboardHtml } from "./dashboard.js";

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8" };
// Pages 前端跟 Worker 不同源，必须给 CORS，否则顾客点「下单」会被浏览器拦
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, x-agent-key, x-admin-key",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
};
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj, null, 2), { status, headers: { ...JSON_HEADERS, ...CORS } });

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const KEY_HASH_RE = /^[0-9a-f]{64}$/i;
const enc = new TextEncoder();

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(String(str)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// 常数时间比较，避免按前缀逐字节提前返回泄露密钥信息
function timingSafeEqual(a, b) {
  const ab = enc.encode(String(a ?? ""));
  const bb = enc.encode(String(b ?? ""));
  let diff = ab.length ^ bb.length;
  const len = Math.max(ab.length, bb.length);
  for (let i = 0; i < len; i++) diff |= (ab[i] || 0) ^ (bb[i] || 0);
  return diff === 0;
}

// 时间一律纽约时间（EDT=UTC-4 / EST=UTC-5，按夏令时自动切），不要 UTC：
// 用 UTC 时，当地晚上 8 点以后下的单会掉进第二天的日报。
const TZ = "America/New_York";
const NY_FMT = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit",
  day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const stamp = (d = new Date()) => {
  const p = {};
  for (const x of NY_FMT.formatToParts(d)) p[x.type] = x.value;
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
};
const nowISO = () => stamp();
const nyDay = (d = new Date()) => stamp(d).slice(0, 10);
const orderNo = () => stamp().replace(/\D/g, "").slice(2) + String(Math.floor(Math.random() * 1000)).padStart(3, "0");

async function getSettings(env, tenantId) {
  const row = await env.DB.prepare(
    "SELECT value FROM settings WHERE tenant_id = ?1 AND key = 'delivery'"
  ).bind(tenantId).first();
  const cfg = row ? JSON.parse(row.value) : {};
  return { ...D.DEFAULT_DELIVERY, ...cfg };
}

async function getRow(env, tenantId, key) {
  const row = await env.DB.prepare(
    "SELECT value FROM settings WHERE tenant_id = ?1 AND key = ?2"
  ).bind(tenantId, key).first();
  return row ? JSON.parse(row.value) : null;
}

async function saveRow(env, tenantId, key, value) {
  await env.DB.prepare(
    "INSERT INTO settings (tenant_id, key, value) VALUES (?1, ?2, ?3) ON CONFLICT(tenant_id, key) DO UPDATE SET value = ?3"
  ).bind(tenantId, key, JSON.stringify(value)).run();
  return value;
}

// 店名/电话/菜单存库里（改信息不用改代码），库里没记录时用 catalog.js 的默认值
const getShop = async (env, tenantId) => C.readShop(await getRow(env, tenantId, "shop"));
const getMenu = async (env, tenantId) => C.readMenu(await getRow(env, tenantId, "menu"));

async function saveSettings(env, tenantId, cfg) {
  await env.DB.prepare(
    "INSERT INTO settings (tenant_id, key, value) VALUES (?1, 'delivery', ?2) ON CONFLICT(tenant_id, key) DO UPDATE SET value = ?2"
  ).bind(tenantId, JSON.stringify(cfg)).run();
  return cfg;
}

// 简易限流：同一个 IP 一小时最多 N 单（先插后验，并发请求互不穿透）
// bucket 已由调用方按租户隔离（`${tenantId}:${bucket}`）；legacy 保持旧 key 形态兼容已有测试/旧 hits。
async function rateLimited(env, ip, limit = 20, bucket = "default") {
  const now = Math.floor(Date.now() / 1000);
  const since = now - 3600;
  const b = String(bucket).startsWith("legacy:") ? String(bucket).slice("legacy:".length) : String(bucket);
  const key = `${b}:${ip}`;
  // 概率清理（10% 概率）：避免每个请求都执行全表 DELETE 产生额外锁和开销
  if (Math.random() < 0.1) {
    try { await env.DB.prepare("DELETE FROM hits WHERE ts < ?1").bind(now - 7200).run(); } catch (_) {}
  }
  await env.DB.prepare("INSERT INTO hits (ip, ts) VALUES (?1, ?2)").bind(key, now).run();
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM hits WHERE ip = ?1 AND ts > ?2").bind(key, since).first();
  return (row?.n ?? 0) > limit;
}

const publicOrder = (r) => ({
  no: r.id, created_at: r.created_at, status: r.status, customer: r.customer, phone: r.phone,
  address: r.address, borough: r.borough, distance_miles: r.distance_miles, eta_minutes: r.eta_minutes,
  remark: r.remark, items: JSON.parse(r.items || "[]"), subtotal: r.subtotal, discount: r.discount, tax: r.tax,
  tax_rate: r.tax_rate, tip: r.tip, delivery_fee: r.delivery_fee, total: r.total,
  pay_type: r.pay_type, pickup: !!r.pickup, needs_manual_review: !!r.needs_manual_review,
  pickup_at: r.pickup_at, paid: !!r.paid, paid_at: r.paid_at,
  taken_at: r.taken_at, printed_at: r.printed_at, done_at: r.done_at, error: r.error,
  cash_collected: r.cash_collected,
});


async function createOrder(env, tenantId, body, ip) {
  const customer = String((body && body.customer) || "").trim();
  const phone = String((body && body.phone) || "").trim();
  if (!customer) return json({ ok: false, error: "请填姓名" }, 400);
  if (phone.replace(/[^0-9]/g, "").length < 10) return json({ ok: false, error: "请填完整手机号（10 位以上数字）" }, 400);
  const asked = Array.isArray(body.items) ? body.items : [];
  if (!asked.length) return json({ ok: false, error: "购物车是空的" }, 400);
  if (await rateLimited(env, ip, 20, `${tenantId}:order`)) return json({ ok: false, error: "下单太频繁，请稍后再试或打电话订" }, 429);
  const cfg = await getSettings(env, tenantId);
  const pickup = !!body.pickup;
  // 菜单以店里发布上来的为准：菜名和价格都从库里取，不信前端传的。
  // 顺带挡住"已下架/已售完"和下架后还挂着的旧页面。
  const menu = await getMenu(env, tenantId);
  const items = [];
  for (const a of asked.slice(0, 60)) {
    const hit = C.findItem(menu, a && a.id);
    if (!hit) return json({ ok: false, error: `菜单里没有这道菜了（可能刚下架）：${String((a && a.name) || (a && a.id) || "?").slice(0, 40)}` }, 400);
    if (hit.available === false) return json({ ok: false, error: `这道菜已售完：${hit.name}` }, 400);
    // 内部用的菜（App 里"不上网页"）：顾客菜单里根本没有，但也可能有人拿旧页面提交
    if (hit.publish === false) return json({ ok: false, error: `这道菜只在店里卖，网页点不了：${hit.name}` }, 400);
    const qty = Math.max(1, Math.min(99, Math.floor(Number((a && a.qty) || 1) || 1)));
    items.push({ id: hit.id, name: hit.name, en: hit.en || "", price: hit.price, qty, amount: D.money(hit.price * qty) });
  }
  const subtotal = D.money(items.reduce((s, i) => s + i.price * i.qty, 0));
  if (!pickup && subtotal < cfg.min_order)
    return json({ ok: false, error: `还没到起送价 $${cfg.min_order.toFixed(2)}（当前 $${subtotal.toFixed(2)}）` }, 400);

  // 金额一律服务端重算，不信前端传的
  const q = await D.quote(cfg.restaurant, pickup ? "" : (body.address || "").trim(), subtotal, cfg,
    Number(body.tip_rate || 0), pickup, env.GOOGLE_MAPS_API_KEY);
  if (!q.ok) return json({ ok: false, error: q.error, quote: q }, 400);
  const stampNow = nowISO();
  const pickupAt = String(body.pickup_at || "").trim();
  if (pickup) {
    if (!pickupAt) return json({ ok: false, error: "请选择取餐时间" }, 400);
    if (!S.validPickup(pickupAt, stampNow))
      return json({
        ok: false,
        error: "取餐时间已过期，请按新的可选时间重新选择",
        pickup: { ...S.pickupPlan(stampNow), day_offset: stampNow.slice(11, 16) < S.PICKUP_RULES.cutoff ? 1 : 2 }
      }, 400);
  } else if (pickupAt) {
    if (!S.validPickup(pickupAt, stampNow))
      return json({
        ok: false,
        error: "送餐时间已过期，请按新的可选时间重新选择",
        pickup: { ...S.pickupPlan(stampNow), day_offset: stampNow.slice(11, 16) < S.PICKUP_RULES.cutoff ? 1 : 2 }
      }, 400);
  }
  let id = "";
  const manual = !pickup && (q.distance || {}).ok === false;
  const payList = Array.isArray(cfg.payment) && cfg.payment.length ? cfg.payment : ["现金 Cash"];
  const payType = payList.includes(body.pay_type) ? String(body.pay_type) : payList[0];
  let inserted = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    id = orderNo();
    try {
      await env.DB.prepare(`INSERT INTO orders
        (id, tenant_id, created_at, source, customer, phone, address, borough, distance_miles, drive_minutes, eta_minutes,
         remark, items, subtotal, tax, tax_rate, tip, delivery_fee, discount, total, pay_type, pickup_at, pickup, status, needs_manual_review)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,'pending',?24)`).bind(
        id, tenantId, stampNow, String(body.source || "web").slice(0, 32), customer.slice(0, 60),
        phone.slice(0, 32), (q.address || {}).matched || String(body.address || "").slice(0, 200),
        (q.address || {}).borough || "", (q.distance || {}).miles ?? null, (q.distance || {}).minutes ?? null,
        q.eta_minutes ?? null, String(body.remark || "").slice(0, 300), JSON.stringify(items.slice(0, 50)),
        q.subtotal, q.tax, q.tax_rate, q.tip, q.delivery_fee, q.discount || 0, q.total,
        payType, pickupAt, pickup ? 1 : 0, manual ? 1 : 0
      ).run();
      inserted = true;
      break;
    } catch (e) {
      if (attempt === 2) throw e;
    }
  }
  if (!inserted) return json({ ok: false, error: "下单繁忙，请重试" }, 500);

  const row = await env.DB.prepare("SELECT * FROM orders WHERE id = ?1 AND tenant_id = ?2").bind(id, tenantId).first();
  return json({ ok: true, order: publicOrder(row), quote: q });
}

async function resolveStore(env, slug, isTenantPath) {
  const row = await env.DB.prepare(
    "SELECT id, slug, name, key_hash, status FROM stores WHERE slug = ?1"
  ).bind(slug).first();
  if (isTenantPath) {
    if (!row || row.status !== "active") return null;
    return row;
  }
  // 根路径 /：默认是 legacy 店；legacy 行若被停用也拒绝，缺失时兜底 env.AGENT_KEY
  if (row) return row.status === "active" ? row : null;
  return { id: "legacy", slug: "legacy", name: "", key_hash: "env:AGENT_KEY", status: "active" };
}

async function agentKeyMatches(env, store, agentKey) {
  if (!agentKey) return false;
  if (store.key_hash === "env:AGENT_KEY") {
    return !!env.AGENT_KEY && timingSafeEqual(agentKey, env.AGENT_KEY);
  }
  if (typeof store.key_hash === "string" && KEY_HASH_RE.test(store.key_hash)) {
    const hash = await sha256Hex(agentKey);
    return timingSafeEqual(hash.toLowerCase(), store.key_hash.toLowerCase());
  }
  return false;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const rawPath = url.pathname.replace(/\/+$/, "") || "/";
    const ip = request.headers.get("cf-connecting-ip") || "local";
    // key 只从 header 走：query string 里的 key 会留在 Cloudflare 日志和 URL 里
    const agentKey = request.headers.get("x-agent-key") || "";

    try {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

      // ---- 多租户路由解析：/s/{slug}/... 或根路径 /（legacy） ----
      let isTenantPath = false;
      let slug = "legacy";
      let routePath = rawPath;
      let tenantPrefix = "";
      if (rawPath === "/s" || rawPath === "/s/") {
        return json({ ok: false, error: "店铺不存在" }, 404);
      }
      if (rawPath.startsWith("/s/")) {
        const rest = rawPath.slice("/s/".length);
        const slash = rest.indexOf("/");
        const rawSlug = slash === -1 ? rest : rest.slice(0, slash);
        slug = rawSlug.toLowerCase();
        if (!SLUG_RE.test(slug)) return json({ ok: false, error: "店铺不存在" }, 404);
        routePath = slash === -1 ? "/" : "/" + rest.slice(slash + 1).replace(/^\/+/, "");
        isTenantPath = true;
        tenantPrefix = "/s/" + slug;
      }
      const p = routePath;

      // ---- 管理接口：只在根路径开放，必须 env.ADMIN_KEY（fail-closed），绝不接受 AGENT_KEY ----
      if (!isTenantPath && p === "/api/admin/stores") {
        if (request.method !== "GET" && request.method !== "POST")
          return json({ ok: false, error: "不支持的方法" }, 405);
        const adminKey = request.headers.get("x-admin-key") || "";
        if (!env.ADMIN_KEY || !timingSafeEqual(adminKey, env.ADMIN_KEY))
          return json({ ok: false, error: "admin key 不对" }, 403);
        if (request.method === "GET") {
          const rs = await env.DB.prepare(
            "SELECT id, slug, name, status, created_at FROM stores ORDER BY created_at ASC, slug ASC"
          ).all();
          const stores = (rs.results || []).map((s) => ({
            id: s.id, slug: s.slug, name: s.name, status: s.status, created_at: s.created_at,
          }));
          return json({ ok: true, stores });
        }
        const b = await request.json().catch(() => ({}));
        const newSlug = String(b.slug || "").trim().toLowerCase();
        if (!SLUG_RE.test(newSlug))
          return json({ ok: false, error: "slug 格式不对（小写字母/数字/横线，最长 40）" }, 400);
        if (newSlug === "legacy")
          return json({ ok: false, error: "legacy 为系统保留默认店铺，请使用 env.AGENT_KEY 管理" }, 400);
        const existing = await env.DB.prepare(
          "SELECT id, slug, name, key_hash, status FROM stores WHERE slug = ?1"
        ).bind(newSlug).first();
        const newKey = b.agentKey !== undefined ? String(b.agentKey) : "";
        if (!existing && !newKey) return json({ ok: false, error: "agentKey 不能为空" }, 400);
        if (b.agentKey !== undefined && !newKey) return json({ ok: false, error: "agentKey 不能为空" }, 400);
        const name = b.name !== undefined
          ? String(b.name).slice(0, 100)
          : (existing ? existing.name : "");
        const status = b.status !== undefined
          ? String(b.status)
          : (existing ? existing.status : "active");
        if (status !== "active" && status !== "disabled")
          return json({ ok: false, error: "status 只能是 active 或 disabled" }, 400);
        const keyHash = newKey ? await sha256Hex(newKey) : existing.key_hash;
        if (existing) {
          await env.DB.prepare(
            "UPDATE stores SET name = ?1, key_hash = ?2, status = ?3 WHERE slug = ?4"
          ).bind(name, keyHash, status, newSlug).run();
        } else {
          await env.DB.prepare(
            "INSERT INTO stores (id, slug, name, key_hash, status) VALUES (?1, ?2, ?3, ?4, ?5)"
          ).bind(newSlug, newSlug, name, keyHash, status).run();
        }
        const saved = await env.DB.prepare(
          "SELECT id, slug, name, status FROM stores WHERE slug = ?1"
        ).bind(newSlug).first();
        return json({ ok: true, store: { id: saved.id, slug: saved.slug, name: saved.name, status: saved.status } });
      }

      const store = await resolveStore(env, slug, isTenantPath);
      if (!store) return json({ ok: false, error: "店铺不存在或已停用" }, 404);
      const tenantId = store.id;

      // 菜品照片：公开只读，顾客页面的 <img> 直接打这个地址
      if (p.startsWith("/api/menu/image/") || p === "/api/menu/image") {
        let id = "";
        try {
          id = p === "/api/menu/image" ? "" : decodeURIComponent(p.slice("/api/menu/image/".length));
        } catch {
          id = p.slice("/api/menu/image/".length);
        }
        if (!id) return json({ ok: false, error: "缺图片 id" }, 400);
        const row = await env.DB.prepare(
          "SELECT mime, data, updated_at FROM menu_images WHERE tenant_id = ?1 AND id = ?2"
        ).bind(tenantId, id).first();
        if (!row) return json({ ok: false, error: "没有这张图" }, 404);
        const bin = Uint8Array.from(atob(row.data), (c) => c.charCodeAt(0));
        return new Response(bin, { headers: {
          "Content-Type": row.mime || "image/jpeg",
          "Cache-Control": "public, max-age=300",
          "ETag": `"${row.updated_at}"`,
          "Access-Control-Allow-Origin": "*",
        }});
      }

      // 前端可读的配置（不含密钥）：配送费规则 + 店名/电话 + 菜单
      if (p === "/api/config") {
        const cfg = await getSettings(env, tenantId);
        const ids = new Set((await env.DB.prepare(
          "SELECT id FROM menu_images WHERE tenant_id = ?1"
        ).bind(tenantId).all()).results.map((r) => r.id));
        const pubMenu = C.publicMenu(await getMenu(env, tenantId)).map((c) => ({
          ...c,
          items: c.items.map((it) => {
            if (ids.has(it.id)) {
              return { ...it, image: "/api/menu/image/" + encodeURIComponent(it.id) };
            }
            return { ...it };
          }),
        }));
        return json({ ok: true, shop: await getShop(env, tenantId), menu: pubMenu,
          pos: await getRow(env, tenantId, "pos"), config: {
          restaurant_addr: cfg.restaurant_addr, restaurant: cfg.restaurant, max_miles: cfg.max_miles,
          min_order: cfg.min_order, tax_rate: cfg.tax_rate, tiers: cfg.tiers, free_miles: cfg.free_miles,
          per_mile_beyond: cfg.per_mile_beyond, prep_minutes: cfg.prep_minutes, tip_options: cfg.tip_options,
          payment: cfg.payment,
          pickup: { ...S.pickupPlan(nowISO()), day_offset: nowISO().slice(11, 16) < S.PICKUP_RULES.cutoff ? 1 : 2 } } });
      }
      if (p === "/api/health") return json({ ok: true, at: nowISO() });

      // 顾客页要的「可选哪天 / 哪些时间」
      if (p === "/api/pickup-slots") {
        const plan = S.pickupPlan(nowISO());
        return json({ ok: true, now: nowISO(), ...plan, day_offset: nowISO().slice(11,16) < S.PICKUP_RULES.cutoff ? 1 : 2 });
      }

      if (p === "/api/quote") {
        if (await rateLimited(env, ip, 120, `${tenantId}:quote`)) return json({ ok: false, error: "请求太频繁，请稍后再试" }, 429);
        const cfg = await getSettings(env, tenantId);
        const q = await D.quote(cfg.restaurant, url.searchParams.get("address") || "",
          Number(url.searchParams.get("subtotal") || 0), cfg,
          Number(url.searchParams.get("tip_rate") || 0), url.searchParams.get("pickup") === "1", env.GOOGLE_MAPS_API_KEY);
        q.address_check = D.looksLikeAddress(url.searchParams.get("address") || "");
        return json(q);
      }

      if (p === "/api/autocomplete") {
        if (await rateLimited(env, ip, 120, `${tenantId}:autocomplete`)) return json({ ok: false, error: "请求太频繁，请稍后再试" }, 429);
        return json({ ok: true, items: await D.geocodeCandidates(url.searchParams.get("q") || "", 6, env.GOOGLE_MAPS_API_KEY) });
      }
      if (p === "/api/order" && request.method === "POST")
        return await createOrder(env, tenantId, await request.json().catch(() => ({})), ip);

      // 远程经营数据看板 (Web Companion Dashboard)
      if (p === "/dashboard" || p === "/companion" || p === "/pos") {
        const shop = await getShop(env, tenantId);
        const cfg = await getSettings(env, tenantId);
        return new Response(renderDashboardHtml(shop, cfg, tenantPrefix), {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-cache, no-store, must-revalidate",
            ...CORS,
          },
        });
      }

      // ---- 店里设备（Agent）用的接口，需要 agent key ----
      // /api/pos/ 也要口令：发布接口要是敞着，谁都能改店里的菜单和价格
      const needKey = p.startsWith("/api/agent/") || p.startsWith("/api/report") || p.startsWith("/api/pos/");
      if (needKey && !(await agentKeyMatches(env, store, agentKey)))
        return json({ ok: false, error: "agent key 不对" }, 403);

      if (p === "/api/agent/pending") {
        const row = await env.DB.prepare(
          "SELECT id FROM orders WHERE tenant_id = ?1 AND status = 'pending' ORDER BY created_at ASC LIMIT 1"
        ).bind(tenantId).first();
        if (!row) return json({ ok: true, order: null, msg: "没有待处理订单" });
        const takenAt = nowISO();
        const claimed = await env.DB.prepare(
          "UPDATE orders SET status='taken', taken_at=?1 WHERE id=?2 AND tenant_id=?3 AND status='pending'")
          .bind(takenAt, row.id, tenantId).run();
        if (!(claimed.meta && claimed.meta.changes === 1))
          return json({ ok: false, error: "这单刚被另一台设备取走，请重新刷新" }, 409);
        const claimedRow = await env.DB.prepare(
          "SELECT * FROM orders WHERE id=?1 AND tenant_id=?2"
        ).bind(row.id, tenantId).first();
        return json({ ok: true, order: publicOrder(claimedRow) });
      }

      if (p === "/api/agent/status" && request.method === "POST") {
        const b = await request.json().catch(() => ({}));
        const requested = String(b.status || "");
        const id = String(b.id || "");
        const err = String(b.error || "").slice(0, 300);
        const cash = b.cash_collected === undefined || b.cash_collected === null ? null : Number(b.cash_collected);
        if (cash !== null && (!Number.isFinite(cash) || cash < 0))
          return json({ ok: false, error: "收款金额无效（必须为非负数字）" }, 400);

        const row = await env.DB.prepare(
          "SELECT * FROM orders WHERE id = ?1 AND tenant_id = ?2"
        ).bind(id, tenantId).first();
        if (!row) return json({ ok: false, error: "订单不存在" }, 404);
        const transitions = {
          pending: ["taken", "printed", "failed", "void"],
          taken:   ["printed", "failed", "void"],
          printed: ["done", "failed", "void"],
          failed:  ["taken", "printed", "void"],   // printed：店里重打失败的票
          done:    ["void"],
          void:    [],
        };
        // 同状态重复上报视为幂等（店里会重复上报 printed），直接放行
        if (requested !== row.status && !transitions[row.status]?.includes(requested))
          return json({ ok: false, error: `不允许从 ${row.status} 变成 ${requested}` }, 409);
        const paid = b.paid === undefined || b.paid === null ? null : (b.paid ? 1 : 0);
        const sets = ["status = ?1", "error = ?2", "cash_collected = ?3"];
        const args = [requested, err, cash];
        if (paid !== null) { args.push(paid); sets.push(`paid = ?${args.length}`); }
        if (requested === "printed") { args.push(nowISO()); sets.push(`printed_at = ?${args.length}`); }
        if (requested === "done") { args.push(nowISO()); sets.push(`done_at = ?${args.length}`); }
        if (paid === 1) { args.push(nowISO()); sets.push(`paid_at = ?${args.length}`); }
        args.push(id);
        const idIdx = args.length;
        args.push(tenantId);
        const tenantIdx = args.length;
        args.push(row.status);
        const statusIdx = args.length;
        const res = await env.DB.prepare(`UPDATE orders SET ${sets.join(", ")} WHERE id = ?${idIdx} AND tenant_id = ?${tenantIdx} AND status = ?${statusIdx}`)
          .bind(...args).run();
        if (!(res.meta && res.meta.changes === 1)) {
          const current = await env.DB.prepare(
            "SELECT * FROM orders WHERE id = ?1 AND tenant_id = ?2"
          ).bind(id, tenantId).first();
          if (current && current.status === requested)
            return json({ ok: true, order: publicOrder(current) });
          return json({ ok: false, error: `订单状态已发生并发变更（当前状态：${current?.status || "未知"}），请重新拉取` }, 409);
        }
        const nextRow = await env.DB.prepare(
          "SELECT * FROM orders WHERE id = ?1 AND tenant_id = ?2"
        ).bind(id, tenantId).first();
        return json({ ok: true, order: publicOrder(nextRow) });
      }

      // 设备同步用：拉一批订单（默认最近 30 天），记账在设备本地做
      if (p === "/api/agent/orders") {
        const since = url.searchParams.get("since") || stamp(new Date(Date.now() - 30 * 864e5));
        const lim = Math.min(Number(url.searchParams.get("limit") || 500), 2000);
        const rs = await env.DB.prepare(
          "SELECT * FROM orders WHERE tenant_id = ?1 AND created_at >= ?2 ORDER BY created_at DESC LIMIT ?3"
        ).bind(tenantId, since, lim).all();
        return json({ ok: true, orders: (rs.results || []).map(publicOrder) });
      }

      if (p === "/api/report/summary") {
        // 店里 App 拿来做日报/月报对账（设备本地也会算一遍）
        const from = url.searchParams.get("from") || nyDay();
        const to = url.searchParams.get("to") || from;
        const r = await env.DB.prepare(`SELECT
            COUNT(*) AS orders,
            SUM(CASE WHEN status IN ('done','printed') THEN 1 ELSE 0 END) AS fulfilled,
            SUM(CASE WHEN pickup = 0 AND status IN ('done','printed') THEN 1 ELSE 0 END) AS delivery_orders,
            SUM(CASE WHEN pickup = 1 AND status IN ('done','printed') THEN 1 ELSE 0 END) AS pickup_orders,
            ROUND(SUM(CASE WHEN status IN ('done','printed') THEN total ELSE 0 END), 2) AS revenue,
            ROUND(SUM(CASE WHEN status IN ('done','printed') THEN subtotal ELSE 0 END), 2) AS subtotal,
            ROUND(SUM(CASE WHEN status IN ('done','printed') THEN tax ELSE 0 END), 2) AS tax,
            ROUND(SUM(CASE WHEN status IN ('done','printed') THEN tip ELSE 0 END), 2) AS tip,
            ROUND(SUM(CASE WHEN status IN ('done','printed') AND pickup = 0 THEN delivery_fee ELSE 0 END), 2) AS delivery_fee,
            ROUND(SUM(CASE WHEN status IN ('done','printed') THEN COALESCE(cash_collected,0) ELSE 0 END), 2) AS cash_collected,
            ROUND(AVG(CASE WHEN status IN ('done','printed') THEN total END), 2) AS avg_order,
            SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_prints,
            SUM(CASE WHEN needs_manual_review = 1 THEN 1 ELSE 0 END) AS manual_review
          FROM orders WHERE tenant_id = ?1 AND date(created_at) BETWEEN ?2 AND ?3`)
          .bind(tenantId, from, to).first();
        if (r) r.cash_difference = Math.round(((r.cash_collected || 0) - (r.revenue || 0)) * 100) / 100;
        return json({ ok: true, from, to, summary: r });
      }

      // 店里那个 App（TabPOS）把菜单和店信息发布上来 —— App 是唯一的后台，
      // 网站只读它发布的内容（云端连不进店里局域网，所以只能 App 主动推）
      if (p === "/api/pos/publish" && request.method === "POST") {
        const MAX_BODY_BYTES = 8 * 1024 * 1024;
        const declaredLength = Number(request.headers.get("content-length") || 0);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES)
          return json({ ok: false, error: "请求体过大（上限 8MB）" }, 413);
        const rawText = await request.text();
        if (rawText.length > MAX_BODY_BYTES || (rawText.length * 3 > MAX_BODY_BYTES && new TextEncoder().encode(rawText).length > MAX_BODY_BYTES))
          return json({ ok: false, error: "请求体过大（上限 8MB）" }, 413);
        let b = {};
        if (rawText.trim()) {
          try { b = JSON.parse(rawText); } catch {}
        }
        const m = C.buildFromPos(b);
        if (!m.ok) return json({ ok: false, error: m.error }, 400);

        const rawList = Array.isArray(b?.items) ? b.items : (Array.isArray(b?.menu) ? b.menu : []);
        const flatRawItems = [];
        if (rawList.length && rawList[0] && Array.isArray(rawList[0].items)) {
          for (const c of rawList) {
            if (c && Array.isArray(c.items)) {
              for (const it of c.items) if (it && typeof it === "object") flatRawItems.push(it);
            }
          }
        } else {
          for (const it of rawList) if (it && typeof it === "object") flatRawItems.push(it);
        }

        let skipped = 0;
        const validImages = new Map();
        for (const it of flatRawItems) {
          if (!it || typeof it !== "object" || !it.id) continue;
          if ("image" in it && it.image !== undefined) {
            const rawImage = it.image;
            const match = typeof rawImage === "string" ? rawImage.match(/^data:image\/(jpeg|png|webp);base64,(.+)$/s) : null;
            if (!match) {
              skipped++;
              continue;
            }
            try {
              const b64 = match[2].trim();
              const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
              if (bin.length === 0 || bin.length > 400_000) {
                skipped++;
              } else {
                validImages.set(String(it.id), { mime: `image/${match[1]}`, data: b64 });
              }
            } catch {
              skipped++;
            }
          }
        }

        const hasShop = !!(b.shop || b.settings);
        const s = C.shopFromPos(b.shop || b.settings || {});
        const cfg = await getSettings(env, tenantId);
        const next = { ...cfg };
        if (Number.isFinite(s.tax_rate) && s.tax_rate > 0 && s.tax_rate < 0.5) next.tax_rate = s.tax_rate;
        if (s.tip_options && s.tip_options.length) next.tip_options = s.tip_options;
        if (s.payment && s.payment.length) next.payment = s.payment;
        // 店址改了要重新解析坐标，不然全站里程都错；解不出来宁可拒绝发布
        if (s.address && s.address !== cfg.restaurant_addr) {
          const g = await D.geocode(s.address, env.GOOGLE_MAPS_API_KEY);
          if (!g.ok) return json({ ok: false, error: "店址解析失败（网站没法算里程）：" + g.error }, 400);
          next.restaurant_addr = s.address;
          next.restaurant = { lat: g.lat, lon: g.lon };
        }
        const shop = hasShop
          ? { name: s.name, phone: s.phone, slogan: s.slogan, notice: s.notice }
          : await getShop(env, tenantId);

        const currentItemIds = new Set();
        for (const cat of m.menu) {
          for (const it of cat.items) currentItemIds.add(it.id);
        }

        let stored = 0;
        const now = nowISO();
        const all = m.menu.reduce((n, c) => n + c.items.length, 0);
        const pub = C.publicMenu(m.menu).reduce((n, c) => n + c.items.length, 0);
        const meta = { at: now, device: String(b.device || "").slice(0, 40), items: all,
          categories: m.menu.length, available: pub, skipped: m.dropped || 0 };

        const stmts = [];
        stmts.push(env.DB.prepare(
          "INSERT INTO settings (key, tenant_id, value) VALUES ('delivery', ?1, ?2) ON CONFLICT(tenant_id, key) DO UPDATE SET value = ?2"
        ).bind(tenantId, JSON.stringify(next)));
        if (hasShop) {
          stmts.push(env.DB.prepare(
            "INSERT INTO settings (key, tenant_id, value) VALUES ('shop', ?1, ?2) ON CONFLICT(tenant_id, key) DO UPDATE SET value = ?2"
          ).bind(tenantId, JSON.stringify(shop)));
        }
        stmts.push(env.DB.prepare(
          "INSERT INTO settings (key, tenant_id, value) VALUES ('menu', ?1, ?2) ON CONFLICT(tenant_id, key) DO UPDATE SET value = ?2"
        ).bind(tenantId, JSON.stringify(m.menu)));
        stmts.push(env.DB.prepare("DELETE FROM menu_images WHERE tenant_id = ?1").bind(tenantId));
        for (const id of currentItemIds) {
          if (!validImages.has(id)) continue;
          const img = validImages.get(id);
          stmts.push(env.DB.prepare(
            "INSERT INTO menu_images (tenant_id, id, mime, data, updated_at) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(tenant_id, id) DO UPDATE SET mime = ?3, data = ?4, updated_at = ?5"
          ).bind(tenantId, id, img.mime, img.data, now));
          stored++;
        }
        stmts.push(env.DB.prepare(
          "INSERT INTO settings (key, tenant_id, value) VALUES ('pos', ?1, ?2) ON CONFLICT(tenant_id, key) DO UPDATE SET value = ?2"
        ).bind(tenantId, JSON.stringify(meta)));
        await env.DB.batch(stmts);
        return json({ ok: true, published: meta, shop, menu: m.menu, images: { stored, skipped } });
      }

      // 后台页面的门锁：只验口令对不对，不动任何数据
      // （不能用 /api/agent/pending 来验 —— 它会把订单标成"已取"）
      if (p === "/api/report/verify") return json({ ok: true, at: nowISO(), who: "店员" });

      if (p === "/api/report/settings" && request.method === "POST") {
        const b = await request.json().catch(() => ({}));
        const cfg = await getSettings(env, tenantId);
        const next = { ...cfg, ...b };
        next.restaurant_addr = String(next.restaurant_addr || "").slice(0, 200);
        next.min_order = Number(next.min_order ?? cfg.min_order);
        next.max_miles = Number(next.max_miles ?? cfg.max_miles);
        next.free_miles = Number(next.free_miles ?? cfg.free_miles);
        next.per_mile_beyond = Number(next.per_mile_beyond ?? cfg.per_mile_beyond);
        next.tax_rate = Number(next.tax_rate ?? cfg.tax_rate);
        if (Array.isArray(next.tiers)) next.tiers = next.tiers.map((t) => ({ max: Number(t.max), fee: Number(t.fee) }));
        // 店址改了就把坐标重新解析一遍，不然里程全错
        if (b.restaurant_addr && b.restaurant_addr !== cfg.restaurant_addr) {
          const g = await D.geocode(next.restaurant_addr, env.GOOGLE_MAPS_API_KEY);
          if (g.ok) next.restaurant = { lat: g.lat, lon: g.lon };
          else return json({ ok: false, error: "店址解析失败：" + g.error }, 400);
        }
        await saveSettings(env, tenantId, next);
        // 店名/电话/菜单也能从这里改（菜单编辑页用同一把口令）
        let shop = await getShop(env, tenantId), menu = await getMenu(env, tenantId);
        if (b.shop && typeof b.shop === "object") {
          shop = await saveRow(env, tenantId, "shop", C.readShop({ ...shop, ...b.shop }));
        }
        if (b.menu != null) {
          const m = C.buildMenu(b.menu);
          // 坏菜单要报错，不能把店里的菜单悄悄换成一半
          if (!m.ok) return json({ ok: false, error: m.error }, 400);
          menu = await saveRow(env, tenantId, "menu", m.menu);
        }
        return json({ ok: true, config: next, shop, menu });
      }

      // ---- 远程控制通道（云端驱动店里设备）与状态快照 ----
      if (p === "/api/pos/command" && request.method === "POST") {
        const b = await request.json().catch(() => ({}));
        const allow = ["set_setting", "publish_menu", "ping", "log_tail"];
        if (!allow.includes(b.cmd))
          return json({ ok: false, error: "不认识的命令" }, 400);
        const args = typeof b.args === "object" && b.args !== null ? JSON.stringify(b.args)
          : (typeof b.args === "string" && b.args.trim() ? b.args : "{}");
        let id = "";
        let cmdOk = false;
        for (let t = 0; t < 3; t++) {
          id = orderNo();
          try {
            await env.DB.prepare(
              "INSERT INTO commands (id, tenant_id, created_at, cmd, args, status) VALUES (?1, ?2, ?3, ?4, ?5, 'queued')"
            ).bind(id, tenantId, nowISO(), b.cmd, args).run();
            cmdOk = true;
            break;
          } catch (_) {}
        }
        if (!cmdOk) return json({ ok: false, error: "命令入队繁忙，请重试" }, 500);
        return json({ ok: true, id });
      }

      if (p === "/api/pos/command") {
        const lim = Math.max(1, Math.min(Number(url.searchParams.get("limit") || 20) || 20, 100));
        const rs = await env.DB.prepare(
          "SELECT * FROM commands WHERE tenant_id = ?1 ORDER BY created_at DESC, id DESC LIMIT ?2"
        ).bind(tenantId, lim).all();
        const commands = (rs.results || []).map((r) => {
          let args = {};
          try {
            const v = JSON.parse(r.args || "{}");
            if (typeof v === "object" && v !== null) args = v;
          } catch {}
          return { ...r, args };
        });
        return json({ ok: true, commands });
      }

      if (p === "/api/agent/command" && request.method === "POST") {
        const b = await request.json().catch(() => ({}));
        if (b.status !== "done" && b.status !== "failed")
          return json({ ok: false, error: "status 必须是 done 或 failed" }, 400);
        const resStr = b.result != null ? (typeof b.result === "object" ? JSON.stringify(b.result) : String(b.result)) : null;
        await env.DB.prepare(
          "UPDATE commands SET status = ?1, result = ?2, updated_at = ?3 WHERE id = ?4 AND tenant_id = ?5"
        ).bind(b.status, resStr, nowISO(), String(b.id || ""), tenantId).run();
        return json({ ok: true });
      }

      if (p === "/api/agent/command") {
        const row = await env.DB.prepare(
          "UPDATE commands SET status='sent', updated_at=?1 WHERE id=(SELECT id FROM commands WHERE tenant_id=?2 AND status='queued' ORDER BY created_at LIMIT 1) AND tenant_id=?2 RETURNING *"
        ).bind(nowISO(), tenantId).first();
        if (!row) return json({ ok: true, command: null });
        let args = {};
        try {
          const v = JSON.parse(row.args || "{}");
          if (typeof v === "object" && v !== null) args = v;
        } catch {}
        return json({ ok: true, command: { id: row.id, cmd: row.cmd, args } });
      }

      if (p === "/api/agent/state" && request.method === "POST") {
        const b = await request.json().catch(() => ({}));
        await saveRow(env, tenantId, "agent_state", b);
        return json({ ok: true });
      }

      if (p === "/api/pos/state") {
        let state = null;
        try { state = await getRow(env, tenantId, "agent_state"); } catch {}
        if (typeof state !== "object" || state === null) state = null;
        return json({ ok: true, state });
      }

      return json({ ok: false, error: "没有这个接口：" + p }, 404);
    } catch (e) {
      return json({ ok: false, error: `${e.name}: ${e.message}` }, 500);
    }
  },
};
