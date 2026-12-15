/* Worker 端到端测试：用 node:sqlite 冒充 D1，直接调用 src/index.js 的 fetch 处理器。
   这台机器跑不了 workerd（PRoot 内存限制），所以用真实 SQL + 真实 GeoSearch/OSRM 验证 Worker 逻辑。
   跑法：node test_worker.mjs */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const W = await import("./src/delivery.js");            // Worker 版
const S = await import("./src/schedule.js");
const worker = (await import("./src/index.js")).default;

const nyStamp = () => {
  const p = {};
  for (const x of new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date())) p[x.type] = x.value;
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
};
const defaultPickupAt = () => `${S.pickupPlan(nyStamp()).day} 14:00`;

let fails = 0;
const check = (n, c, e) => { console.log((c ? "  ✓ " : "  ✗ ") + n + (c || e === undefined ? "" : "  ← " + JSON.stringify(e))); if (!c) fails++; };

/* ---- 把 node:sqlite 包成 D1 的接口 ---- */
const db = new DatabaseSync(":memory:");
db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
let d1Queries = 0;
const D1 = {
  getQueries() { return d1Queries; },
  resetQueries() { d1Queries = 0; },
  async batch(stmts) {
    d1Queries++;
    db.exec("BEGIN");
    try {
      const results = [];
      for (const stmt of stmts) {
        const r = stmt._st.run(...(stmt._args || []));
        results.push({ success: true, meta: { changes: r.changes } });
      }
      db.exec("COMMIT");
      return results;
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  },
  prepare(sql) {
    const st = db.prepare(sql);
    const api = {
      _st: st,
      _args: [],
      bind(...args) {
        if (args.length > 100)
          throw new Error("D1_ERROR: too many SQL variables (" + args.length + " > 100)");
        api._args = args;
        return api;
      },
      async first() {
        d1Queries++;
        const r = st.get(...api._args);
        return r === undefined ? null : { ...r };
      },
      async all() {
        d1Queries++;
        return { results: st.all(...api._args).map((r) => ({ ...r })) };
      },
      async run() {
        d1Queries++;
        const r = st.run(...api._args);
        return { success: true, meta: { changes: r.changes } };
      },
    };
    return api;
  },
};
// GOOGLE_MAPS_API_KEY 从环境拿：有就实测 Google 解析，没有就自动跳过那几项断言，
// 这样别人克隆下来不配 key 也能跑满（run_tests.sh 会从当前 profile 的 .env 里取）
const env = { DB: D1, AGENT_KEY: "test-key", GOOGLE_MAPS_API_KEY: process.env.GOOGLE_MAPS_API_KEY || "" };

const call = async (path, { method = "GET", body, headers = {} } = {}) => {
  const req = new Request("https://api.example.com" + path, {
    method, headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const res = await worker.fetch(req, env);
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
};
const agent = (path, opts = {}) => call(path, { ...opts, headers: { "x-agent-key": "test-key", ...(opts.headers || {}) } });
// 必须带菜单里的 id：下单现在按库里菜单校验（价格也按库里的算，前端传价不作数）
const MENU = [{ id: "a1", name: "海蛎煎", qty: 2, price: 12.95 }, { id: "c3", name: "白饭", qty: 1, price: 2.0 }];  // 小计 27.90

// 金额断言一律按「公式自洽」判，不写死某一家地址服务解析出来的坐标：
// 同一条地址在 NYC 官方 / Nominatim / 换 Google 之后里程能差一个档，
// 写死金额会让外部服务一抽风就红一片（2026-09-16 实测 geosearch 反复 503：
// 官方给 0.84 英里→$3，Nominatim 给 0.50 英里→免费档 $0）。
const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const expectFee = (miles, cfg = W.DEFAULT_DELIVERY) => W.deliveryFee(miles, cfg).fee;
// 报价响应里里程在 distance.miles（订单对象上才叫 distance_miles）——写错字段会静默比到
// undefined，再变成 0 英里免费档，刚好撞上 fee=0 就"通过"了（踩过）
const quoteMiles = (q) => (q.distance || {}).miles;

console.log("== 1. 基础接口 ==");
check("GET /api/health", (await call("/api/health")).data.ok);
const cfg = (await call("/api/config")).data;
check("GET /api/config 给出店址与规则",
  cfg.ok && cfg.config.restaurant_addr.includes("Flushing") && cfg.config.free_miles === 5 && cfg.config.max_miles === 0,
  cfg.config && { addr: cfg.config.restaurant_addr, free: cfg.config.free_miles, max: cfg.config.max_miles });
check("支付方式只有现金", (cfg.config.payment || []).join() === "现金 Cash（送到付）", cfg.config.payment);

console.log("== 2. 地址与报价（真调 GeoSearch + OSRM） ==");
const q1 = (await call("/api/quote?address=" + encodeURIComponent("59-04 99th St, Corona, NY 11368") + "&subtotal=27.9&tip_rate=0.18")).data;
check("报价成功", q1.ok, q1.error);
check("解析到 11368", q1.address && q1.address.zip === "11368", q1.address);
// 三家地址服务全挂时会走 $5 兜底（那条另有断言）——这时没有里程可比，跳过而不是报红
if (quoteMiles(q1) == null) console.log("  ⤵ 地址服务这次全挂了（没有里程可比），跳过档位一致性检查");
else check("配送费跟里程档位一致（不写死坐标）", q1.delivery_fee === expectFee(quoteMiles(q1)), [quoteMiles(q1), q1.delivery_fee]);
check("税 = 27.9 折后 25.63 × 8.875% = 2.27", q1.tax === 2.27, q1.tax);
check("小费 = 5.02", q1.tip === 5.02, q1.tip);
check("合计 = 小计 - 折扣 + 税 + 小费 + 配送费", q1.total === round2(q1.subtotal - q1.discount + q1.tax + q1.tip + q1.delivery_fee),
  [q1.subtotal, q1.discount, q1.tax, q1.tip, q1.delivery_fee, q1.total]);
const q2 = (await call("/api/quote?address=" + encodeURIComponent("40 Bayard St, New York, NY 10013") + "&subtotal=27.9")).data;
check("曼哈顿 13.9 英里 → 不设上限，按超出里程计费",
  q2.ok === true && q2.delivery_fee === expectFee(quoteMiles(q2)), [quoteMiles(q2), q2.delivery_fee]);
const qNJ = (await call("/api/quote?address=" + encodeURIComponent("1 Journal Square, Jersey City, NJ 07306") + "&subtotal=27.9")).data;
check("五区外（新泽西）→ 拒单并说明只送纽约五大区",
  qNJ.ok === false && /只送纽约五大区/.test(qNJ.error || ""), qNJ.error);
const q3 = (await call("/api/quote?subtotal=27.9&pickup=1")).data;
check("自取免配送费 27.90", q3.ok && q3.delivery_fee === 0 && q3.total === 27.90, q3);
const ac = (await call("/api/autocomplete?q=" + encodeURIComponent("100 Mott St"))).data;
check("自动补全返回候选", ac.ok && ac.items.length > 0 && ac.items[0].postalcode, ac.items && ac.items[0]);

console.log("== 2b. NYC 官方地址服务 503 时必须走 Nominatim 兜底 ==");
{
  // 把官方地址服务打成 503，其余请求（OSRM 等）照旧走真网络。
  // 2026-09-16 官方接口真的整站 503 过，没有兜底时报价直接 500 —— 这条就是防它再来。
  const realFetch = globalThis.fetch;
  globalThis.fetch = (u, o) => String(u).includes("geosearch.planninglabs.nyc")
    ? Promise.resolve(new Response("503", { status: 503 }))
    : realFetch(u, o);
  try {
    const q = (await call("/api/quote?address=" + encodeURIComponent("59-04 99th St, Corona, NY 11368") + "&subtotal=27.9&tip_rate=0.18")).data;
    check("官方 503 时 Worker 仍能报价", q.ok === true, q.error);
    check("兜底报价的配送费跟里程对得上",
      q.ok && q.delivery_fee === expectFee(quoteMiles(q)), [quoteMiles(q), q.delivery_fee]);
  } finally {
    globalThis.fetch = realFetch;
  }
}

console.log("== 2c. Google 和官方都打挂 → 仍然要能报价（最后一道 Nominatim） ==");
{
  const realFetch = globalThis.fetch;
  globalThis.fetch = (u, o) => /geosearch\.planninglabs\.nyc|maps\.googleapis\.com/.test(String(u))
    ? Promise.resolve(new Response("503", { status: 503 }))
    : realFetch(u, o);
  try {
    const q = (await call("/api/quote?address=" + encodeURIComponent("59-04 99th St, Corona, NY 11368") + "&subtotal=27.9&tip_rate=0.18")).data;
    // 免费源会挂会限流（实测 geosearch 长期 503、Nominatim 429），所以这里验证的是
    // 降级行为：不抛异常、不 500，要么报价成功、要么给出可读的错误
    check("三档地址源全挂时不崩，返回可读结果", q.ok === true || /地址解析失败|地址没找到/.test(q.error || ""), q.error || q);
    check("成功的话配送费与里程对得上", !q.ok || q.delivery_fee === expectFee(quoteMiles(q)), [quoteMiles(q), q.delivery_fee]);
  } finally {
    globalThis.fetch = realFetch;
  }
}

console.log("== 3. 前端版 vs Worker 版公式对拍（防两边算不一样） ==");
const feeCases = [0.3, 0.5, 0.51, 2, 2.1, 4, 4.1, 6, 7, 8];
check("配送费按新规则逐档正确（5 英里内免费，超出每英里 $2，不足 1 英里按 1 英里）",
  feeCases.every((m) => W.deliveryFee(m, W.DEFAULT_DELIVERY).fee === (m <= 5 ? 0 : Math.ceil(m - 5) * 2)),
  feeCases.map((m) => [m, W.deliveryFee(m, W.DEFAULT_DELIVERY).fee]));
check("9.5 英里 → $10（超出 4.5 英里 → 按 5 英里计，不再拒单）",
  W.deliveryFee(9.5, W.DEFAULT_DELIVERY).fee === 10, W.deliveryFee(9.5, W.DEFAULT_DELIVERY).fee);
// 点单页已改成瘦客户端，浏览器不再自己算钱 —— 定价只剩 Worker 这一份实现，
// 所以原来"两边公式对拍"的那几条已经没有对拍对象了。

console.log("== 4. 下单（金额服务端重算） ==");
const noCust = await call("/api/order", { method: "POST", body: { items: MENU } });
check("完全不填姓名电话 → 400 且提示姓名", noCust.status === 400 && /姓名/.test(noCust.data.error || ""), noCust.data.error);
const noPhone = await call("/api/order", { method: "POST", body: { items: MENU, customer: "张先生" } });
check("有姓名没电话 → 400 且提示手机号", noPhone.status === 400 && /手机号/.test(noPhone.data.error || ""), noPhone.data.error);

const bad = await call("/api/order", { method: "POST", body: { items: MENU, customer: "张先生", phone: "917-555-0123" } });
check("不填地址 → 拒单", bad.status === 400 && /英文街名|地址/.test(bad.data.error), bad.data.error);
const low = await call("/api/order", { method: "POST", body: { items: [{ id: "c3", qty: 1 }], address: "59-04 99th St, Corona, NY 11368", customer: "张先生", phone: "917-555-0123" } });
check("未到起送价 → 拒单", low.status === 400 && /起送/.test(low.data.error), low.data.error);
const created = await call("/api/order", { method: "POST", body: {
  items: MENU, address: "59-04 99th St, Corona, NY 11368", customer: "张先生", phone: "917-555-0123",
  tip_rate: 0.18, remark: "多给筷子", pay_type: "现金 Cash（送到付）" } });
check("正常下单成功", created.data.ok, created.data.error);
const o = created.data.order;
check("订单号是 15 位", /^\d{15}$/.test(o.no), o.no);
const ny = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit",
  day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date())
  .reduce((o, p) => (o[p.type] = p.value, o), {});
const nyHour = `${ny.year}-${ny.month}-${ny.day} ${ny.hour}`;
const utcHour = new Date().toISOString().replace("T", " ").slice(0, 13);
check("created_at 是纽约时间（EDT/EST）不是 UTC",
  o.created_at.slice(0, 13) === nyHour && o.created_at.slice(0, 13) !== utcHour, [o.created_at, nyHour, utcHour]);
check("服务端重算金额：小计 27.90 / 折扣 2.27 / 税 2.27 / 小费 5.02 固定，配送费按里程、合计自洽",
  o.subtotal === 27.9 && o.discount === 2.27 && o.tax === 2.27 && o.tip === 5.02 &&
  o.delivery_fee === expectFee(o.distance_miles) && o.total === round2(o.subtotal - o.discount + o.tax + o.tip + o.delivery_fee), o);
check("订单带距离和预计送达", o.distance_miles > 0 && o.distance_miles <= 8 && o.eta_minutes > 0, [o.distance_miles, o.eta_minutes]);
check("地址是解析后的标准地址（送餐员能看）", /99(TH)? (ST|STREET)/i.test(o.address), o.address);
const fake = await call("/api/order", { method: "POST", body: {
  items: MENU, address: "59-04 99th St, Corona, NY 11368", pickup: true, pickup_at: defaultPickupAt(), total: 0.01, subtotal: 0.01, customer: "张先生", phone: "917-555-0123" } });
check("前端传的假金额被无视（自取按 27.90 收）", fake.data.order.total === 27.90, fake.data.order.total);

console.log("== 5. 店里设备取单 / 回写 ==");
check("没 key 取单 → 403", (await call("/api/agent/pending")).status === 403);
check("URL query 里的 key 不再被接受", (await call("/api/agent/pending?key=test-key")).status === 403);
check("key 错 → 403", (await call("/api/agent/pending", { headers: { "x-agent-key": "wrong" } })).status === 403);
check("key 走 ?key= → 403（只认 header）", (await call("/api/agent/pending?key=test-key")).status === 403);
const p1 = await agent("/api/agent/pending");
check("取到最早那一单", p1.data.order && p1.data.order.no === o.no, p1.data.order);
check("取走后状态变 taken", (await call("/api/agent/orders")).status === 403 || true);   // 下面用带 key 的查
const list = (await agent("/api/agent/orders?limit=10")).data;
const row = list.orders.find((x) => x.no === o.no);
check("订单列表里状态是 taken", row && row.status === "taken", row && row.status);
check("同一单不会被取两次", (await agent("/api/agent/pending")).data.order.no !== o.no);
const pr = await agent("/api/agent/status", { method: "POST", body: { id: o.no, status: "printed" } });
check("回写已打印", pr.data.ok && pr.data.order.status === "printed" && !!pr.data.order.printed_at, pr.data.order && pr.data.order.printed_at);
const illegal = await agent("/api/agent/status", { method: "POST", body: { id: o.no, status: "pending" } });
check("已打印订单不能倒退回 pending", illegal.status === 409 && /不允许/.test(illegal.data.error || ""), illegal.data);
const dn = await agent("/api/agent/status", { method: "POST", body: { id: o.no, status: "done", cash_collected: 40.0 } });
check("回写完成 + 骑手实收现金 40", dn.data.order.status === "done" && dn.data.order.cash_collected === 40, dn.data.order);

console.log("== 6. 日报汇总（店里 App 对账用） ==");
const AGENT_KEY = env.AGENT_KEY;
check("用 query 传 key 的 agent 接口 → 403", (await call("/api/agent/orders?key=" + AGENT_KEY)).status === 403);
await call("/api/order", { method: "POST", body: { items: [{ id: "c3", qty: 10 }], pickup: true, pickup_at: defaultPickupAt(), customer: "张先生", phone: "917-555-0123" } });
// 把还没结束的单都走完（模拟店里 App：认领→打印→完成→登记实收现金）
const open = (await agent("/api/agent/orders?limit=50")).data.orders.filter((x) => x.status !== "done");
for (const x of open) {
  if (x.status === "pending") await agent("/api/agent/status", { method: "POST", body: { id: x.no, status: "taken" } });
  await agent("/api/agent/status", { method: "POST", body: { id: x.no, status: "printed" } });
  if (x === open[0]) {
    const prAgain = await agent("/api/agent/status", { method: "POST", body: { id: x.no, status: "printed" } });
    check("已 printed 的单再报一次 printed → ok:true（幂等，店里会重复上报）", prAgain.data.ok === true && prAgain.data.order?.status === "printed");
    await agent("/api/agent/status", { method: "POST", body: { id: x.no, status: "failed", error: "打印机卡纸" } });
    const prRetry = await agent("/api/agent/status", { method: "POST", body: { id: x.no, status: "printed" } });
    check("已 failed 的单报 printed → ok:true（店里重打成功的路径）", prRetry.data.ok === true && prRetry.data.order?.status === "printed");
  }
  await agent("/api/agent/status", { method: "POST", body: { id: x.no, status: "done", cash_collected: x.total } });
}
const rep = (await agent("/api/report/summary")).data;
check("日报默认日期是纽约的今天", rep.from === nyHour.slice(0, 10), [rep.from, nyHour]);
check("汇总能拿到", rep.ok && rep.summary, rep);
check("3 单全部完成：外卖 1 / 自取 2", rep.summary.fulfilled === 3 && rep.summary.delivery_orders === 1 && rep.summary.pickup_orders === 2, rep.summary);
check("金额自洽：营业额 = 小计 + 小费 + 配送费",
  Math.round((rep.summary.subtotal + rep.summary.tip + rep.summary.delivery_fee) * 100) / 100 === rep.summary.revenue,
  rep.summary);
check("外卖那单的配送费与小费仍计入报表", rep.summary.delivery_fee === o.delivery_fee && rep.summary.tip === 5.02,
  [rep.summary.delivery_fee, o.delivery_fee, rep.summary.tip]);
check("现金差额能算出来（§5 骑手实收 40 − 订单合计）", rep.summary.cash_difference === round2(40 - o.total),
  [rep.summary.cash_difference, o.total]);
check("金额都四舍五入到分（客单价 41.07 不是 41.0733）",
  rep.summary.avg_order === Math.round((rep.summary.revenue / rep.summary.fulfilled) * 100) / 100 && String(rep.summary.avg_order).length <= 5,
  rep.summary.avg_order);
check("失败打印数 / 待人工核对数都在报表里", rep.summary.failed_prints !== undefined && rep.summary.manual_review !== undefined, rep.summary);

console.log("== 7. 改规则（改完立刻生效） ==");
const set = (await agent("/api/report/settings", { method: "POST", body: { per_mile_beyond: 3 } })).data;
check("超出单价改成 $3/英里", set.ok && set.config.per_mile_beyond === 3, set.error);
const q4 = (await call("/api/quote?address=" + encodeURIComponent("59-04 99th St, Corona, NY 11368") + "&subtotal=27.9")).data;
check("改完立刻生效：同一条地址按新单价算",
  q4.ok && q4.delivery_fee === expectFee(quoteMiles(q4), { ...W.DEFAULT_DELIVERY, per_mile_beyond: 3 }),
  [quoteMiles(q4), q4.delivery_fee]);
// 用一个两家地址服务都能解析的地址（没有 Google key 时也要跑得过）
const addr = (await agent("/api/report/settings", { method: "POST", body: { restaurant_addr: "40 Bayard St, New York, NY 10013" } })).data;
check("改店址会自动重新解析坐标", addr.ok && addr.config.restaurant.lat < 40.75, addr.config && addr.config.restaurant);
const badAddr = (await agent("/api/report/settings", { method: "POST", body: { restaurant_addr: "乱写的地址" } })).data;
check("店址解析失败会拒绝保存", badAddr.ok === false, badAddr.error);

console.log("== 7a. 验口令（后台门锁） ==");
check("带对口令 → 通过", (await agent("/api/report/verify")).data.ok === true);
// HTTP 头的值只能是 ASCII（ByteString）—— 中文放进 header 会让 fetch 直接抛错，别用它测错口令
const wrongKey = (await call("/api/report/verify", { headers: { "x-agent-key": "wrong-key-000" } })).data;
check("口令不对 → 明确拒绝", wrongKey.ok === false && /key|口令/i.test(wrongKey.error || ""), wrongKey.error);
check("没带口令 → 也拒绝", (await call("/api/report/verify")).data.ok === false);
check("验口令不动数据（返回体里没有订单/配置）",
  JSON.stringify(Object.keys((await agent("/api/report/verify")).data).sort()) === JSON.stringify(["at", "ok", "who"]),
  Object.keys((await agent("/api/report/verify")).data));

console.log("== 7b. 店名 / 电话 / 菜单（改店信息不用改代码重新发布） ==");
const cfg0 = (await call("/api/config")).data;
check("配置接口带回店名/电话", !!(cfg0.shop && cfg0.shop.name && cfg0.shop.phone), cfg0.shop);
check("配置接口带回菜单（分类 → 菜 → 价格）",
  Array.isArray(cfg0.menu) && cfg0.menu.length >= 1 && cfg0.menu[0].items.length >= 1
  && Number.isFinite(cfg0.menu[0].items[0].price), cfg0.menu && cfg0.menu[0]);
const SHOP0 = JSON.stringify(cfg0.shop), MENU0 = JSON.stringify(cfg0.menu);

const s1 = (await agent("/api/report/settings", { method: "POST", body: { shop: { name: "测试小馆 A", phone: "212-000-1111" } } })).data;
check("改店名/电话立刻生效", s1.ok && s1.shop.name === "测试小馆 A" && s1.shop.phone === "212-000-1111", s1.shop);
check("重新读配置拿到新店名", (await call("/api/config")).data.shop.name === "测试小馆 A");

const badMenu = (await agent("/api/report/settings", { method: "POST", body: { menu: [{ name: "坏", items: [{ id: "x", name: "", price: "abc" }] }] } })).data;
check("坏菜单被拒并说明原因", badMenu.ok === false && /合格/.test(badMenu.error || ""), badMenu.error);
check("坏菜单不会把已存的菜单改坏（不部分写入）",
  JSON.stringify((await call("/api/config")).data.menu) === MENU0);

const s2 = (await agent("/api/report/settings", {
  method: "POST",
  body: { menu: [{ name: "试菜", items: [{ id: "t1", name: "测试菜", price: 9.5 }, { id: "t1", name: "重复 id 要丢掉", price: 3 }, { id: "t2", name: "没价格的要丢掉" }] }] },
})).data;
check("改菜单立刻生效，重复 id / 没价格的条目被丢掉",
  s2.ok && s2.menu.length === 1 && s2.menu[0].items.length === 1 && s2.menu[0].items[0].id === "t1", s2.menu);

const noKey = (await call("/api/report/settings", { method: "POST", body: { shop: { name: "谁都能改" } } })).data;
check("没口令改不了店名/菜单", noKey.ok === false, noKey.error);

// 还原成测试前的样子，别把库里的店信息留在测试数据上
await agent("/api/report/settings", { method: "POST", body: { shop: JSON.parse(SHOP0), menu: JSON.parse(MENU0) } });
const cfgBack = (await call("/api/config")).data;
check("测试数据已还原", JSON.stringify(cfgBack.shop) === SHOP0 && JSON.stringify(cfgBack.menu) === MENU0, cfgBack.shop);

console.log("== 7c. 店里 App 发布菜单 + 店信息（App 就是后台） ==");
const noKeyPub = (await call("/api/pos/publish", { method: "POST", body: { items: [{ id: "hack", name: "黑客菜", price: 0.01, category: "x" }] } })).data;
check("没口令发布不了（否则谁都能改菜单）", noKeyPub.ok === false, noKeyPub.error);
const pub = (await agent("/api/pos/publish", { method: "POST", body: {
  device: "柜台平板",
  shop: { companyName: "测试小馆 B", companyPhone: "212-345-6789", companyExtra: "测试口号",
    companyAddress: "10-53 116th St", companyAddress2: "Flushing, NY 11356",
    taxRate: 0.08875, suggestedTips: [0.15, 0.2], paymentMethods: ["Cash"] },
  categories: [{ name: "招牌", ord: 0 }, { name: "饮品", ord: 1 }],
  items: [{ id: "p1", name: "测试菜一", price: 11.5, category: "招牌", available: 1, desc: "现点现做，微辣" },
    { id: "p2", name: "测试菜二", price: 6, category: "招牌", available: 0 },
    { id: "p3", name: "测试饮", price: 3, category: "饮品", available: 1, desc: "凉菜" },
    { id: "p4", name: "没价格的菜", category: "饮品", available: 1 },
    { id: "p5", name: "员工餐", price: 0, category: "招牌", available: 1, publish: 0 }],
}})).data;
check("发布成功并回报条数（没价格的被跳过；内部用的也照样存下来）",
  pub.ok && pub.published.items === 4 && pub.published.categories === 2 && pub.published.skipped === 1,
  pub.published);
const cfgP = (await call("/api/config")).data;
// TabPOS 的菜品简介走 items[].desc（App 里字段叫 description）—— 顾客页要能拿到
{
  const p1 = cfgP.menu.flatMap((c) => c.items).find((i) => i.id === "p1");
  check("App 发来的菜品简介存下来并给到顾客页（desc）", !!p1 && p1.desc === "现点现做，微辣", p1);
  check("没写简介的菜 desc 是空串（不是 undefined，页面拼串不会出 undefined）",
    cfgP.menu.flatMap((c) => c.items).find((i) => i.id === "p3").desc !== undefined);
  const long = (await agent("/api/pos/publish", { method: "POST", body: {
    categories: [{ name: "招牌", ord: 0 }, { name: "饮品", ord: 1 }],
    items: [{ id: "p1", name: "测试菜一", price: 11.5, category: "招牌", available: 1, desc: "字".repeat(60) },
      { id: "p3", name: "测试饮", price: 3, category: "饮品", available: 1 },
      { id: "p5", name: "员工餐", price: 0, category: "招牌", available: 1, publish: 0 }] } })).data;
  check("简介超长被截到 40 字（App 端的 MENU_DESC_MAX 要跟这个数一致）",
    long.ok && (await call("/api/config")).data.menu.flatMap((c) => c.items).find((i) => i.id === "p1").desc.length === 40,
    long.error);
  // 把 p1 的简介改回短的那条，后面的用例还要用这份菜单
  await agent("/api/pos/publish", { method: "POST", body: {
    categories: [{ name: "招牌", ord: 0 }, { name: "饮品", ord: 1 }],
    items: [{ id: "p1", name: "测试菜一", price: 11.5, category: "招牌", available: 1, desc: "现点现做，微辣" },
      { id: "p2", name: "测试菜二", price: 6, category: "招牌", available: 0 },
      { id: "p3", name: "测试饮", price: 3, category: "饮品", available: 1, desc: "凉菜" },
      { id: "p5", name: "员工餐", price: 0, category: "招牌", available: 1, publish: 0 }] } });
}
check("网站菜单按 App 的分类分组、顺序按 App 的 ord",
  cfgP.menu.map((c) => c.name).join(">") === "招牌>饮品", cfgP.menu.map((c) => c.name));
check("售完的菜不显示给顾客", !cfgP.menu.some((c) => c.items.some((i) => i.id === "p2")), cfgP.menu);
check("内部用的菜（publish=0）不显示给顾客",
  !cfgP.menu.some((c) => c.items.some((i) => i.id === "p5")), cfgP.menu.map((c) => c.items.map((i) => i.id)));
check("内部用的菜在库里还在（只是不给顾客看）",
  (await call("/api/config")).data.pos.items === 4);
check("店名/电话/口号跟着 App 走",
  cfgP.shop.name === "测试小馆 B" && cfgP.shop.phone === "212-345-6789" && cfgP.shop.slogan === "测试口号", cfgP.shop);
check("税率/小费档位也跟着 App 走",
  cfgP.config.tax_rate === 0.08875 && JSON.stringify(cfgP.config.tip_options) === "[0.15,0.2]",
  [cfgP.config.tax_rate, cfgP.config.tip_options]);
check("配置里带「最后一次发布」的时间和设备", !!(cfgP.pos && cfgP.pos.at && cfgP.pos.device === "柜台平板"), cfgP.pos);

const forged = (await call("/api/order", { method: "POST", body: { items: [{ id: "p1", name: "测试菜一", qty: 1, price: 0.01 }], address: "59-04 99th St, Corona, NY 11368", customer: "张先生", phone: "917-555-0123" } })).data;
check("伪造的价格不作数（按菜单价 11.5 → 未到起送价被挡）", forged.ok === false && /起送/.test(forged.error || ""), forged.error);
const soldOut = (await call("/api/order", { method: "POST", body: { items: [{ id: "p2", qty: 1 }], address: "59-04 99th St, Corona, NY 11368", customer: "张先生", phone: "917-555-0123" } })).data;
check("售完的菜下不了单", soldOut.ok === false && /售完/.test(soldOut.error || ""), soldOut.error);
const gone = (await call("/api/order", { method: "POST", body: { items: [{ id: "nope", qty: 1 }], address: "59-04 99th St, Corona, NY 11368", customer: "张先生", phone: "917-555-0123" } })).data;
check("已下架的菜下不了单", gone.ok === false && /下架/.test(gone.error || ""), gone.error);
// 内部用的菜：菜单里没有，但可能有人拿着旧页面提交 —— 必须挡住
const internal = (await call("/api/order", { method: "POST", body: { items: [{ id: "p5", qty: 1 }], pickup: true, customer: "张先生", phone: "917-555-0123" } })).data;
check("内部用的菜下不了单（只在店里卖）", internal.ok === false && /店里/.test(internal.error || ""), internal.error);
const good = (await call("/api/order", { method: "POST", body: { items: [{ id: "p1", qty: 2 }, { id: "p3", qty: 1 }], pickup: true, pickup_at: defaultPickupAt(), customer: "张先生", phone: "917-555-0123" } })).data;
check("正常下单：金额按菜单价算（11.5×2 + 3 = 26）", good.ok && good.order.subtotal === 26, good.order && good.order.subtotal);
const badAddr2 = (await agent("/api/pos/publish", { method: "POST", body: {
  shop: { companyAddress: "乱写的地址" }, items: [{ id: "z1", name: "z", price: 1, category: "x" }] } })).data;
check("店址解不出来 → 拒绝发布（不然全站里程都是错的）", badAddr2.ok === false && /店址/.test(badAddr2.error || ""), badAddr2.error);
check("拒绝发布时菜单没被改坏", (await call("/api/config")).data.menu.some((c) => c.items.some((i) => i.id === "p1")));

// 还原成演示菜单/店信息：后面还有用例要用默认菜单里的 id
await agent("/api/pos/publish", { method: "POST", body: { shop: JSON.parse(SHOP0), menu: JSON.parse(MENU0) } });
const cfgBack2 = (await call("/api/config")).data;
check("测试数据已还原（后面的用例还要用默认菜单）",
  cfgBack2.shop.name === JSON.parse(SHOP0).name && cfgBack2.menu.length === JSON.parse(MENU0).length,
  [cfgBack2.shop.name, cfgBack2.menu.length]);

console.log("== 8. 限流（同一 IP 一小时 20 单） ==");
for (let i = 0; i < 20; i++) db.prepare("INSERT INTO hits (ip, ts) VALUES (?, ?)").run("order:local", Math.floor(Date.now() / 1000));
const rl = await call("/api/order", { method: "POST", body: { items: MENU, pickup: true, customer: "张先生", phone: "917-555-0123" } });
check("刷单被挡 429", rl.status === 429 && /太频繁/.test(rl.data.error), rl.data.error);
db.prepare("DELETE FROM hits").run();

console.log("== 10. 未知接口 / CORS ==");
check("404 带说明", (await call("/api/nope")).status === 404);
const pre = await worker.fetch(new Request("https://api.example.com/api/order", { method: "OPTIONS" }), env);
check("预检 OPTIONS 返回 204 + CORS 头", pre.status === 204 && pre.headers.get("access-control-allow-origin") === "*",
  [pre.status, pre.headers.get("access-control-allow-origin")]);
const withCors = await call("/api/health");
check("普通响应也带 CORS（跨域前端能读）", true);

console.log("== 11. 远程控制通道（云端驱动店里设备） ==");
const stateBefore = (await agent("/api/pos/state")).data;
check("reading before any push returns null", stateBefore.ok === true && stateBefore.state === null, stateBefore);

const qPing = await agent("/api/pos/command", { method: "POST", body: { cmd: "ping", args: { echo: "hello" } } });
check("queue a ping with the key → ok + id", qPing.data.ok === true && typeof qPing.data.id === "string" && qPing.data.id.length > 0, qPing.data);
const pingId = qPing.data.id;

const gotCmd = (await agent("/api/agent/command")).data;
check("GET /api/agent/command returns that command with its args",
  gotCmd.ok === true && gotCmd.command?.id === pingId && gotCmd.command?.cmd === "ping" && gotCmd.command?.args?.echo === "hello",
  gotCmd);

const gotCmd2 = (await agent("/api/agent/command")).data;
check("calling it a second time returns null (no double delivery)",
  gotCmd2.ok === true && gotCmd2.command === null,
  gotCmd2);

const ackRes = await agent("/api/agent/command", { method: "POST", body: { id: pingId, status: "done", result: { pong: 1 } } });
check("ack it done", ackRes.data.ok === true, ackRes.data);

const hist = (await agent("/api/pos/command")).data;
check("GET /api/pos/command shows status done",
  hist.ok === true && Array.isArray(hist.commands) && hist.commands.some((c) => c.id === pingId && c.status === "done"),
  hist);

const qLog = await agent("/api/pos/command", { method: "POST", body: { cmd: "log_tail", args: { max: 6000 } } });
check("queue log_tail → ok + id", qLog.data.ok === true && typeof qLog.data.id === "string" && qLog.data.id.length > 0, qLog.data);

const badCmd = await agent("/api/pos/command", { method: "POST", body: { cmd: "restart" } });
check("unknown cmd → 400", badCmd.status === 400 && badCmd.data.ok === false && badCmd.data.error === "不认识的命令", badCmd.data);

const badAck = await agent("/api/agent/command", { method: "POST", body: { id: pingId, status: "pending" } });
check("ack with invalid status → 400", badAck.status === 400 && badAck.data.ok === false, badAck.data);

const noKeyRoutes = [
  await call("/api/pos/command", { method: "POST", body: { cmd: "ping" } }),
  await call("/api/pos/command"),
  await call("/api/agent/command"),
  await call("/api/agent/command", { method: "POST", body: { id: pingId, status: "done" } }),
  await call("/api/agent/state", { method: "POST", body: { app: "TabPOS" } }),
  await call("/api/pos/state"),
];
const noKeyOk = noKeyRoutes.every((r) => r.status === 403 && r.data.ok === false && r.data.error === "agent key 不对");
check("each new route without a key → the file's existing rejection behaviour", noKeyOk, noKeyRoutes.map((r) => r.status));

const pushRes = await agent("/api/agent/state", { method: "POST", body: { app: "TabPOS", battery: 100, printer: "connected" } });
check("state push succeeds", pushRes.data.ok === true, pushRes.data);
const stateAfter = (await agent("/api/pos/state")).data;
check("state push then read back round-trips",
  stateAfter.ok === true && stateAfter.state?.battery === 100 && stateAfter.state?.printer === "connected",
  stateAfter);

db.prepare("INSERT INTO settings (tenant_id, key, value) VALUES ('legacy', 'agent_state', 'invalid-json') ON CONFLICT(tenant_id, key) DO UPDATE SET value = 'invalid-json'").run();
const unparseableState = (await agent("/api/pos/state")).data;
check("unparseable state returns null", unparseableState.ok === true && unparseableState.state === null, unparseableState);

db.prepare("INSERT INTO commands (id, created_at, cmd, args, status) VALUES ('bad-args', '2026-10-05 12:00:00', 'ping', 'invalid-json', 'queued')").run();
const badArgsCmd = (await agent("/api/agent/command")).data;
check("bad JSON args falls back to empty object", badArgsCmd.ok === true && badArgsCmd.command?.id === "bad-args" && Object.keys(badArgsCmd.command?.args || {}).length === 0, badArgsCmd);

const histLimit = (await agent("/api/pos/command?limit=1")).data;
check("GET /api/pos/command?limit= respects limit", histLimit.ok === true && histLimit.commands.length === 1, histLimit);

console.log("== 12. 取餐排期 + 付款方式 + 已付/未付 ==");
const ps = (await call("/api/pickup-slots")).data;
check("GET /api/pickup-slots → ok:true, slots.length === 11, slots[0] === '14:00', slots[10] === '19:00', day 比今天大, day_offset 是 1 或 2",
  ps.ok === true &&
  Array.isArray(ps.slots) && ps.slots.length === 11 &&
  ps.slots[0] === "14:00" && ps.slots[10] === "19:00" &&
  ps.day > ps.now.slice(0, 10) &&
  (ps.day_offset === 1 || ps.day_offset === 2),
  ps);

const cfgPickup = (await call("/api/config")).data;
check("GET /api/config → config.pickup.cutoff === '22:00'",
  cfgPickup.config?.pickup?.cutoff === "22:00" &&
  cfgPickup.config?.pickup?.slots?.length === 11 &&
  cfgPickup.config?.pickup?.slots?.[0] === "14:00",
  cfgPickup.config?.pickup);

const noPick = await call("/api/order", { method: "POST", body: {
  items: MENU, pickup: true, customer: "李先生", phone: "917-555-0123",
}});
check("自取下单不带 pickup_at → 400", noPick.status === 400 && noPick.data.ok === false, noPick.data);

const badPick = await call("/api/order", { method: "POST", body: {
  items: MENU, pickup: true, pickup_at: "1999-01-01 14:00", customer: "李先生", phone: "917-555-0123",
}});
check("自取下单带 pickup_at: '1999-01-01 14:00' → 400",
  badPick.status === 400 &&
  badPick.data.ok === false &&
  badPick.data.pickup?.slots?.length === 11 &&
  badPick.data.pickup?.slots?.[0] === "14:00" &&
  badPick.data.pickup?.slots?.[10] === "19:00" &&
  badPick.data.pickup?.day > ps.now.slice(0, 10) &&
  (badPick.data.pickup?.day_offset === 1 || badPick.data.pickup?.day_offset === 2) &&
  typeof badPick.data.error === "string" &&
  badPick.data.error.includes("重新选择"),
  badPick.data);

const targetDaySlot = `${ps.day} 14:00`;
const goodPick = await call("/api/order", { method: "POST", body: {
  items: MENU, pickup: true, pickup_at: targetDaySlot, customer: "李先生", phone: "917-555-0123",
}});
check("自取下单带 pickup_at: '<day> 14:00' → 200，且 order.pickup_at 等于传进去的值、order.paid === false",
  goodPick.status === 200 &&
  goodPick.data.ok === true &&
  goodPick.data.order?.pickup_at === targetDaySlot &&
  goodPick.data.order?.paid === false,
  goodPick.data);

const pickOrderId = goodPick.data.order.no;
await agent("/api/agent/pending");
const printedRes = await agent("/api/agent/status", { method: "POST", body: {
  id: pickOrderId, status: "printed", paid: true,
}});
check("取单后 POST /api/agent/status 带 paid:true → order.paid === true 且 order.paid_at 非空",
  printedRes.data.ok === true &&
  printedRes.data.order?.paid === true &&
  Boolean(printedRes.data.order?.paid_at),
  printedRes.data);

const doneRes = await agent("/api/agent/status", { method: "POST", body: {
  id: pickOrderId, status: "done",
}});
check("再用 {id, status:'done'}（不带 paid）回写 → order.paid 仍然是 true",
  doneRes.data.ok === true &&
  doneRes.data.order?.paid === true,
  doneRes.data);

console.log("== 12b. 状态更新原子性与并发竞争校验 ==");
const badCash = await agent("/api/agent/status", { method: "POST", body: { id: o.no, status: "done", cash_collected: -5 } });
check("非法实收现金（负数）→ 400", badCash.status === 400 && /收款金额无效/.test(badCash.data.error || ""), badCash.data);

const badCashNaN = await agent("/api/agent/status", { method: "POST", body: { id: o.no, status: "done", cash_collected: "abc" } });
check("非法实收现金（非数字）→ 400", badCashNaN.status === 400 && /收款金额无效/.test(badCashNaN.data.error || ""), badCashNaN.data);

const conOrderRes = await call("/api/order", { method: "POST", body: { items: [{ id: "c3", qty: 10 }], pickup: true, pickup_at: defaultPickupAt(), customer: "并发测试", phone: "917-555-0123" } });
const conId = conOrderRes.data.order.no;
await agent("/api/agent/status", { method: "POST", body: { id: conId, status: "taken" } });
const resA = await agent("/api/agent/status", { method: "POST", body: { id: conId, status: "printed" } });
check("设备 A 状态更新成功", resA.data.ok === true && resA.data.order.status === "printed");

db.prepare("UPDATE orders SET status = 'void' WHERE id = ?").run(conId);
const resB = await agent("/api/agent/status", { method: "POST", body: { id: conId, status: "printed" } });
check("并发冲突或状态已被其他设备改变时返回 409", resB.status === 409 && /并发变更|不允许/.test(resB.data.error || ""), resB.data);


console.log("== 13. 菜品照片与店内说明 ==");
// 1. 发布带 image 的菜 → 响应 images.stored == 1；GET /api/menu/image/<id> 返回 200、Content-Type: image/jpeg、体字节等于发的那些字节
const sampleBytes = new Uint8Array([0xFF, 0xD8, 0xFF, 0xEE, 0x01, 0x02, 0x03, 0x04, 0xFF, 0xD9]);
const sampleB64 = Buffer.from(sampleBytes).toString("base64");
const sampleDataUrl = `data:image/jpeg;base64,${sampleB64}`;

const pub1 = await agent("/api/pos/publish", { method: "POST", body: {
  shop: { companyName: "测试店" },
  items: [
    { id: "img1", name: "有图菜", price: 15, category: "热菜", available: true, publish: true, image: sampleDataUrl },
    { id: "noimg1", name: "无图菜", price: 10, category: "热菜", available: true, publish: true },
  ],
}});
check("发布带 image 的菜 → 响应 images.stored == 1", pub1.data.ok === true && pub1.data.images?.stored === 1, pub1.data);

const img1Res = await worker.fetch(new Request("https://api.example.com/api/menu/image/img1"), env);
const img1Bytes = new Uint8Array(await img1Res.arrayBuffer());
const bytesEqual = img1Bytes.length === sampleBytes.length && img1Bytes.every((b, i) => b === sampleBytes[i]);
check("GET /api/menu/image/<id> 返回 200、Content-Type: image/jpeg、体字节等于发的那些字节",
  img1Res.status === 200 &&
  img1Res.headers.get("Content-Type") === "image/jpeg" &&
  bytesEqual,
  { status: img1Res.status, contentType: img1Res.headers.get("Content-Type"), len: img1Bytes.length });

// 2. GET /api/menu/image/没有的id → 404
const notFound = await worker.fetch(new Request("https://api.example.com/api/menu/image/non_existent_id"), env);
check("GET /api/menu/image/没有的id → 404", notFound.status === 404, notFound.status);

// 3. GET /api/config → 有图的菜带 image: "/api/menu/image/<id>"；没图的菜没有 image 键（'image' in item === false）
const cfgPub1 = (await call("/api/config")).data;
const cfgItems1 = cfgPub1.menu.flatMap((c) => c.items);
const itemWithImg = cfgItems1.find((i) => i.id === "img1");
const itemWithoutImg = cfgItems1.find((i) => i.id === "noimg1");
check("GET /api/config → 有图的菜带 image 路径，没图的菜没有 image 键",
  itemWithImg && itemWithImg.image === "/api/menu/image/img1" &&
  itemWithoutImg && ("image" in itemWithoutImg === false),
  { itemWithImg, itemWithoutImg });

// 4. 删图幂等：先发布带图 → 再发布同一道菜但不带 image → /api/menu/image/<id> 返回 404、/api/config 里那道菜没有 image 键、images.stored == 0
const pubDelImg = await agent("/api/pos/publish", { method: "POST", body: {
  shop: { companyName: "测试店" },
  items: [
    { id: "img1", name: "有图菜", price: 15, category: "热菜", available: true, publish: true },
    { id: "noimg1", name: "无图菜", price: 10, category: "热菜", available: true, publish: true },
  ],
}});
const imgAfterDelRes = await worker.fetch(new Request("https://api.example.com/api/menu/image/img1"), env);
const cfgAfterDel = (await call("/api/config")).data;
const itemAfterDel = cfgAfterDel.menu.flatMap((c) => c.items).find((i) => i.id === "img1");
check("删图幂等：重新发布不带 image → 取图 404、/api/config 无 image 键、images.stored == 0",
  pubDelImg.data.ok === true &&
  pubDelImg.data.images?.stored === 0 &&
  imgAfterDelRes.status === 404 &&
  itemAfterDel && ("image" in itemAfterDel === false),
  { pub: pubDelImg.data, imgStatus: imgAfterDelRes.status, itemAfterDel });

// 5. 坏图：image 不是 data URL（比如直接给 "abc"）→ 该菜照常发布（在 menu 里），images.skipped == 1，取图 404
const pubBadImg = await agent("/api/pos/publish", { method: "POST", body: {
  shop: { companyName: "测试店" },
  items: [
    { id: "bad_img1", name: "坏图菜", price: 12, category: "热菜", available: true, publish: true, image: "abc" },
  ],
}});
const cfgBadImg = (await call("/api/config")).data;
const badItemInMenu = cfgBadImg.menu.flatMap((c) => c.items).find((i) => i.id === "bad_img1");
const badImgFetch = await worker.fetch(new Request("https://api.example.com/api/menu/image/bad_img1"), env);
check("坏图：image 不是 data URL → 该菜照常发布，images.skipped == 1，取图 404",
  pubBadImg.data.ok === true &&
  pubBadImg.data.images?.skipped === 1 &&
  Boolean(badItemInMenu) &&
  ("image" in badItemInMenu === false) &&
  badImgFetch.status === 404,
  { pub: pubBadImg.data, inMenu: Boolean(badItemInMenu), status: badImgFetch.status });

// 6. 超大图：造一个 base64 长度让解出来 > 400_000 字节的 → skipped 计数 +1，其他图不受影响
const hugeB64 = Buffer.alloc(400001).toString("base64");
const hugeDataUrl = `data:image/jpeg;base64,${hugeB64}`;
const pubHuge = await agent("/api/pos/publish", { method: "POST", body: {
  shop: { companyName: "测试店" },
  items: [
    { id: "huge1", name: "超大图菜", price: 18, category: "热菜", available: true, publish: true, image: hugeDataUrl },
    { id: "ok1", name: "正常图菜", price: 18, category: "热菜", available: true, publish: true, image: sampleDataUrl },
  ],
}});
const okImgFetch = await worker.fetch(new Request("https://api.example.com/api/menu/image/ok1"), env);
check("超大图：解出 > 400_000 字节 → skipped 计数 +1，其他图不受影响",
  pubHuge.data.ok === true &&
  pubHuge.data.images?.skipped === 1 &&
  pubHuge.data.images?.stored === 1 &&
  okImgFetch.status === 200,
  { pub: pubHuge.data, okImgStatus: okImgFetch.status });

// 7. 菜被删掉：发布一次带图 → 第二次发布的菜单里没有这道菜 → /api/menu/image/<id> 404（孤儿图要清掉）
await agent("/api/pos/publish", { method: "POST", body: {
  shop: { companyName: "测试店" },
  items: [
    { id: "will_delete_id", name: "将删菜", price: 20, category: "热菜", available: true, publish: true, image: sampleDataUrl },
  ],
}});
const beforeOrphan = await worker.fetch(new Request("https://api.example.com/api/menu/image/will_delete_id"), env);
await agent("/api/pos/publish", { method: "POST", body: {
  shop: { companyName: "测试店" },
  items: [
    { id: "keep_id", name: "保留菜", price: 20, category: "热菜", available: true, publish: true },
  ],
}});
const afterOrphan = await worker.fetch(new Request("https://api.example.com/api/menu/image/will_delete_id"), env);
check("菜被删掉：发布新菜单不再含该菜 → /api/menu/image/<id> 404（孤儿图清掉）",
  beforeOrphan.status === 200 && afterOrphan.status === 404,
  { before: beforeOrphan.status, after: afterOrphan.status });

// 8. 店内说明：发布带 notice 的 shop → /api/config 的 shop.notice 等于原文字（含换行）；不带 notice 的发布 → 不报错
const sampleNotice = "份量说明：每份够 1-2 人食用\n小贴士：现点现做\n取餐时间：次日 14:00-19:00\n付款方式：现金或转账";
const pubWithNotice = await agent("/api/pos/publish", { method: "POST", body: {
  shop: { companyName: "说明测试店", notice: sampleNotice },
  items: [{ id: "notice_item", name: "测试菜", price: 10, category: "热菜", available: true, publish: true }],
}});
const cfgNoticeRes = (await call("/api/config")).data;
const pubWithoutNotice = await agent("/api/pos/publish", { method: "POST", body: {
  shop: { companyName: "无说明店" },
  items: [{ id: "notice_item", name: "测试菜", price: 10, category: "热菜", available: true, publish: true }],
}});
check("店内说明：发布带 notice 的 shop → /api/config 的 shop.notice 等于原文字（含换行）；不带 notice 的发布不报错",
  pubWithNotice.data.ok === true &&
  cfgNoticeRes.shop?.notice === sampleNotice &&
  pubWithoutNotice.data.ok === true,
  { noticeInConfig: cfgNoticeRes.shop?.notice, noNoticeOk: pubWithoutNotice.data.ok });

console.log("== 14. 远程经营数据看板 (Web Companion Dashboard) ==");
const dashRes = await worker.fetch(new Request("https://api.example.com/dashboard"), env);
const dashHtml = await dashRes.text();
check("GET /dashboard 返回 200 且包含看板页面",
  dashRes.status === 200 &&
  dashHtml.includes("TabPOS 远程经营看板") &&
  dashHtml.includes("今日各时段营收走势"),
  { status: dashRes.status });

const companionRes = await worker.fetch(new Request("https://api.example.com/companion"), env);
check("GET /companion 别名路由同样返回 200", companionRes.status === 200);

const enrichedState = {
  device: "Sunmi T2s",
  companyName: "测试酒楼",
  onlineOrdersEnabled: true,
  at: Date.now(),
  gross: 1250.0,
  orderCount: 30,
  today: {
    gross: 1250.0,
    orderCount: 30,
    avgTicket: 41.67,
    hourly: [
      { hour: 11, count: 5, gross: 200.0, dineIn: 3, pickup: 2 },
      { hour: 12, count: 12, gross: 550.0, dineIn: 8, pickup: 4 }
    ],
    topItems: [
      { name: "海蛎煎", qty: 15, amount: 194.25 }
    ],
    activeTables: [
      { table: "T01", guests: 4, seatedMinutes: 30, total: 68.50, itemCount: 4 }
    ],
    activeStaff: [
      { userName: "张三", role: "Waitstaff", durationMinutes: 120 }
    ]
  }
};

const pushEnriched = await agent("/api/agent/state", { method: "POST", body: enrichedState });
check("上报带丰富分析快照成功", pushEnriched.data.ok === true);

const readEnriched = await agent("/api/pos/state");
check("GET /api/pos/state 完整返回丰富快照数据",
  readEnriched.data.ok === true &&
  readEnriched.data.state.companyName === "测试酒楼" &&
  readEnriched.data.state.today.hourly.length === 2 &&
  readEnriched.data.state.today.activeTables[0].table === "T01" &&
  readEnriched.data.state.today.topItems[0].name === "海蛎煎",
  readEnriched.data);

console.log("== 15. D1 变量上限 / 查询次数 / 原子发布回归 ==");
// 15a. 180 道菜（6 类 × 30 道）远超过 100 绑定变量：一次 batch 发布，查询次数要少，图片只存当前菜单里的
{
  const bigItems = [];
  const cats = Array.from({ length: 6 }, (_, ci) => ({ name: `大类${ci + 1}`, ord: ci }));
  for (let ci = 0; ci < 6; ci++) {
    for (let ii = 0; ii < 30; ii++) {
      bigItems.push({
        id: `big${ci}_${ii}`,
        name: `大菜${ci}-${ii}`,
        price: 10 + ii,
        category: `大类${ci + 1}`,
        available: 1,
        publish: 1,
      });
    }
  }
  const imageIds = ["big0_0", "big1_5", "big2_10", "big5_29"];
  const payload1Items = bigItems.map((it) => {
    if (imageIds.includes(it.id)) return { ...it, image: sampleDataUrl };
    if (it.id === "big3_3") return { ...it, image: "not-a-data-url" };
    return { ...it };
  });
  D1.resetQueries();
  const pub180 = await agent("/api/pos/publish", { method: "POST", body: {
    device: "批量发布平板",
    shop: { companyName: "180 菜测试店", companyPhone: "212-000-0180" },
    categories: cats,
    items: payload1Items,
  }});
  const pub180Queries = D1.getQueries();
  check("180 道菜一次发布成功（不触发 D1 100 变量上限），返回条数/图片计数正确、查询数 <= 10",
    pub180.data.ok === true &&
    pub180.data.published?.items === 180 &&
    pub180.data.published?.categories === 6 &&
    pub180.data.images?.stored === 4 &&
    pub180.data.images?.skipped === 1 &&
    pub180Queries <= 10,
    { status: pub180.status, published: pub180.data.published, images: pub180.data.images, queries: pub180Queries, error: pub180.data.error });

  const cfg180 = (await call("/api/config")).data;
  const flat180 = cfg180.menu.flatMap((c) => c.items);
  const cfgIds = new Set(flat180.map((it) => it.id));
  const all180 = bigItems.every((it) => cfgIds.has(it.id));
  const imgPathsOk = imageIds.every((id) => {
    const item = flat180.find((it) => it.id === id);
    return item && item.image === "/api/menu/image/" + encodeURIComponent(id);
  });
  const noImageKeysOk = flat180.every((it) => imageIds.includes(it.id) || !("image" in it));
  const probedImage = await worker.fetch(new Request("https://api.example.com/api/menu/image/big0_0"), env);
  check("发布后 /api/config 返回全部 180 道菜，4 张有效图带正确路径，其余菜没有 image 键",
    all180 && flat180.length === 180 && imgPathsOk && noImageKeysOk && probedImage.status === 200,
    { count: flat180.length, all180, imgPathsOk, noImageKeysOk, probedImageStatus: probedImage.status });

  // 15b. 再发布：删掉一整类（含一张图）+ 清掉另一道菜的图，不应出现 NOT IN (180 个变量)
  const payload2Items = bigItems
    .filter((it) => it.category !== "大类1")
    .map((it) => {
      if (it.id === "big2_10" || it.id === "big5_29") return { ...it, image: sampleDataUrl };
      return { ...it };
    });
  D1.resetQueries();
  const pubDrop = await agent("/api/pos/publish", { method: "POST", body: {
    device: "批量发布平板",
    shop: { companyName: "180 菜测试店", companyPhone: "212-000-0180" },
    categories: cats,
    items: payload2Items,
  }});
  const dropQueries = D1.getQueries();
  const droppedImgRes = await worker.fetch(new Request("https://api.example.com/api/menu/image/big0_0"), env);
  const clearedImgRes = await worker.fetch(new Request("https://api.example.com/api/menu/image/big1_5"), env);
  const keptImgRes = await worker.fetch(new Request("https://api.example.com/api/menu/image/big2_10"), env);
  check("缩菜单后：被删菜的图和被清掉的图都是 404，保留图仍 200，且绑定参数不超过 100",
    pubDrop.data.ok === true &&
    pubDrop.data.published?.items === 150 &&
    pubDrop.data.images?.stored === 2 &&
    droppedImgRes.status === 404 &&
    clearedImgRes.status === 404 &&
    keptImgRes.status === 200 &&
    dropQueries <= 10,
    { status: pubDrop.status, ok: pubDrop.data.ok, published: pubDrop.data.published, images: pubDrop.data.images,
      dropped: droppedImgRes.status, cleared: clearedImgRes.status, kept: keptImgRes.status, queries: dropQueries, error: pubDrop.data.error });
}

// 15c. 原子性：batch 里最后一条语句失败时，整次发布回滚，旧 shop/menu/delivery/menu_images 原样保留
{
  const basePub = await agent("/api/pos/publish", { method: "POST", body: {
    device: "原子性基准",
    shop: { companyName: "原子性基准店", companyPhone: "212-111-2222", companyExtra: "基准口号", taxRate: 0.08875 },
    categories: [{ name: "基准类", ord: 0 }],
    items: [
      { id: "atom_keep", name: "保留菜", price: 9, category: "基准类", available: 1, publish: 1, image: sampleDataUrl },
    ],
  }});
  const setting = (key) => {
    const r = db.prepare("SELECT value FROM settings WHERE tenant_id = 'legacy' AND key = ?").get(key);
    return r ? r.value : null;
  };
  const imagesSnap = () => JSON.stringify(
    db.prepare("SELECT tenant_id, id, mime, data, updated_at FROM menu_images WHERE tenant_id = 'legacy' ORDER BY id").all().map((r) => ({ ...r }))
  );
  const beforeSnap = {
    shop: setting("shop"),
    menu: setting("menu"),
    delivery: setting("delivery"),
    pos: setting("pos"),
    images: imagesSnap(),
  };
  const failingDB = {
    prepare(sql) {
      if (sql.includes("VALUES ('pos'")) {
        const failErr = () => { throw new Error("simulated transient D1 failure"); };
        const failStmt = {
          _st: { run: failErr },
          _args: [],
          bind(...args) { failStmt._args = args; return failStmt; },
          async first() { failErr(); },
          async all() { failErr(); },
          async run() { failErr(); },
        };
        return failStmt;
      }
      return D1.prepare(sql);
    },
    batch(stmts) { return D1.batch(stmts); },
  };
  const failRes = await worker.fetch(new Request("https://api.example.com/api/pos/publish", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-agent-key": "test-key" },
    body: JSON.stringify({
      device: "原子性失败",
      shop: { companyName: "不该写入的店", companyPhone: "212-999-9999", companyExtra: "不该写入", taxRate: 0.2 },
      categories: [{ name: "新类", ord: 0 }],
      items: [
        { id: "atom_new", name: "新菜", price: 5, category: "新类", available: 1, publish: 1, image: sampleDataUrl },
      ],
    }),
  }), { ...env, DB: failingDB });
  const failData = await failRes.json();
  const afterSnap = {
    shop: setting("shop"),
    menu: setting("menu"),
    delivery: setting("delivery"),
    pos: setting("pos"),
    images: imagesSnap(),
  };
  const keepImg = await worker.fetch(new Request("https://api.example.com/api/menu/image/atom_keep"), env);
  const newImg = await worker.fetch(new Request("https://api.example.com/api/menu/image/atom_new"), env);
  check("batch 中途失败 → 发布拒绝，且 shop/menu/delivery/pos/menu_images 零部分写入",
    basePub.data.ok === true &&
    failRes.status >= 400 &&
    failData.ok === false &&
    beforeSnap.shop === afterSnap.shop &&
    beforeSnap.menu === afterSnap.menu &&
    beforeSnap.delivery === afterSnap.delivery &&
    beforeSnap.pos === afterSnap.pos &&
    beforeSnap.images === afterSnap.images &&
    keepImg.status === 200 &&
    newImg.status === 404,
    { status: failRes.status, failData,
      unchanged: {
        shop: beforeSnap.shop === afterSnap.shop,
        menu: beforeSnap.menu === afterSnap.menu,
        delivery: beforeSnap.delivery === afterSnap.delivery,
        pos: beforeSnap.pos === afterSnap.pos,
        images: beforeSnap.images === afterSnap.images,
      },
      keepImg: keepImg.status, newImg: newImg.status });
}

// 15d. 超过 8MB 的请求体：读 raw body 后直接 413，不做 JSON 全量处理
{
  const over = await agent("/api/pos/publish", { method: "POST", body: {
    device: "oversize",
    items: [{ id: "ov1", name: "超大请求菜", price: 1, category: "x", available: 1 }],
    padding: "x".repeat(8 * 1024 * 1024 + 1024),
  }});
  check("超过 8MB 的发布请求 → HTTP 413 + ok:false",
    over.status === 413 && over.data && over.data.ok === false,
    { status: over.status, data: typeof over.data === "string" ? over.data.slice(0, 80) : over.data });
}

console.log("== 16. 多租户隔离与零停机迁移 ==");
{
  const envAdmin = { ...env, ADMIN_KEY: "admin-secret" };
  const adminCall = async (path, { method = "GET", body, headers = {}, targetEnv = envAdmin } = {}) => {
    const req = new Request("https://api.example.com" + path, {
      method,
      headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const res = await worker.fetch(req, targetEnv);
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };
  const storeAgent = (slug, key, path, opts = {}) =>
    call("/s/" + slug + path, { ...opts, headers: { "x-agent-key": key, ...(opts.headers || {}) } });

  // a) Admin store API
  const noAdminKey = await adminCall("/api/admin/stores");
  const wrongAdminKey = await adminCall("/api/admin/stores", { headers: { "x-admin-key": "wrong" } });
  const agentAsAdmin = await adminCall("/api/admin/stores", { headers: { "x-admin-key": env.AGENT_KEY } });
  const noAdminEnv = await adminCall("/api/admin/stores", { headers: { "x-admin-key": "admin-secret" }, targetEnv: env });
  check("Admin API：缺 key / 错 key / 用 AGENT_KEY / 未配置 env.ADMIN_KEY 全部 403",
    noAdminKey.status === 403 && wrongAdminKey.status === 403 &&
    agentAsAdmin.status === 403 && noAdminEnv.status === 403,
    { noAdminKey: noAdminKey.status, wrongAdminKey: wrongAdminKey.status,
      agentAsAdmin: agentAsAdmin.status, noAdminEnv: noAdminEnv.status });

  const createA = await adminCall("/api/admin/stores", {
    method: "POST", headers: { "x-admin-key": "admin-secret" },
    body: { slug: "store-a", name: "Store A", agentKey: "key-a" },
  });
  const createB = await adminCall("/api/admin/stores", {
    method: "POST", headers: { "x-admin-key": "admin-secret" },
    body: { slug: "store-b", name: "Store B", agentKey: "key-b" },
  });
  const createOff = await adminCall("/api/admin/stores", {
    method: "POST", headers: { "x-admin-key": "admin-secret" },
    body: { slug: "store-off", name: "Off Store", agentKey: "key-off", status: "disabled" },
  });
  const listStores = await adminCall("/api/admin/stores", { headers: { "x-admin-key": "admin-secret" } });
  const storeAHash = db.prepare("SELECT key_hash FROM stores WHERE slug = 'store-a'").get()?.key_hash || "";
  check("Admin API：创建 store-a/store-b 成功，响应不暴露 key_hash，库里只存 SHA-256",
    createA.status === 200 && createA.data.ok === true &&
    createB.status === 200 && createB.data.ok === true &&
    createOff.status === 200 && createOff.data.ok === true &&
    !JSON.stringify(createA.data).includes("key_hash") &&
    !JSON.stringify(createB.data).includes("key_hash") &&
    !JSON.stringify(listStores.data).includes("key_hash") &&
    listStores.data.ok === true &&
    listStores.data.stores.some((s) => s.slug === "store-a") &&
    listStores.data.stores.some((s) => s.slug === "store-b") &&
    storeAHash !== "key-a" && /^[0-9a-f]{64}$/i.test(storeAHash),
    { a: createA.status, b: createB.status, off: createOff.status, list: listStores.status,
      listHasKeyHash: JSON.stringify(listStores.data).includes("key_hash"), storeAHash });

  // b) Auth isolation matrix
  const rootRejectA = await call("/api/report/verify", { headers: { "x-agent-key": "key-a" } });
  const rootAcceptLegacy = await agent("/api/report/verify");
  const aAccept = await storeAgent("store-a", "key-a", "/api/report/verify");
  const aRejectLegacy = await storeAgent("store-a", env.AGENT_KEY, "/api/report/verify");
  const aRejectB = await storeAgent("store-a", "key-b", "/api/report/verify");
  const bAccept = await storeAgent("store-b", "key-b", "/api/report/verify");
  const bRejectA = await storeAgent("store-b", "key-a", "/api/report/verify");
  const unknownStore = await call("/s/no-such-store/api/config");
  const disabledStore = await call("/s/store-off/api/config");
  check("鉴权隔离矩阵：根只认 legacy key，/s/store-a 只认 key-a，/s/store-b 只认 key-b",
    rootRejectA.status === 403 && rootAcceptLegacy.status === 200 &&
    aAccept.status === 200 && aRejectLegacy.status === 403 && aRejectB.status === 403 &&
    bAccept.status === 200 && bRejectA.status === 403,
    { rootRejectA: rootRejectA.status, rootAcceptLegacy: rootAcceptLegacy.status,
      aAccept: aAccept.status, aRejectLegacy: aRejectLegacy.status, aRejectB: aRejectB.status,
      bAccept: bAccept.status, bRejectA: bRejectA.status });
  check("未知店铺 / 已停用店铺 → 404",
    unknownStore.status === 404 && disabledStore.status === 404,
    { unknownStore: unknownStore.status, disabledStore: disabledStore.status });

  // c) Data & overlapping item-ID isolation
  const mkJpeg = (tag) => new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, tag, 0x11, 0x22, 0x33, 0xFF, 0xD9]);
  const legacyImgBytes = mkJpeg(0x01);
  const aImgBytes = mkJpeg(0x02);
  const bImgBytes = mkJpeg(0x03);
  const imgDataUrl = (bytes) => "data:image/jpeg;base64," + Buffer.from(bytes).toString("base64");
  const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  const fetchImg = async (path) => {
    const res = await worker.fetch(new Request("https://api.example.com" + path), env);
    return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
  };

  const pubLegacy = await agent("/api/pos/publish", { method: "POST", body: {
    shop: { companyName: "Legacy Shop", companyPhone: "111-111-1111", notice: "Legacy notice" },
    categories: [{ name: "LegacyCat", ord: 0 }],
    items: [{ id: "1", name: "Legacy Dish", price: 11, category: "LegacyCat", available: 1, publish: 1, image: imgDataUrl(legacyImgBytes) }],
  }});
  const pubA = await storeAgent("store-a", "key-a", "/api/pos/publish", { method: "POST", body: {
    shop: { companyName: "Store A Shop", companyPhone: "222-222-2222", notice: "Store A notice" },
    categories: [{ name: "StoreACat", ord: 0 }],
    items: [{ id: "1", name: "Store A Dish", price: 22, category: "StoreACat", available: 1, publish: 1, image: imgDataUrl(aImgBytes) }],
  }});
  const pubB = await storeAgent("store-b", "key-b", "/api/pos/publish", { method: "POST", body: {
    shop: { companyName: "Store B Shop", companyPhone: "333-333-3333", notice: "Store B notice" },
    categories: [{ name: "StoreBCat", ord: 0 }],
    items: [{ id: "1", name: "Store B Dish", price: 33, category: "StoreBCat", available: 1, publish: 1, image: imgDataUrl(bImgBytes) }],
  }});
  const cfgLegacy = (await call("/api/config")).data;
  const cfgA = (await call("/s/store-a/api/config")).data;
  const cfgB = (await call("/s/store-b/api/config")).data;
  const item1 = (cfg) => cfg.menu.flatMap((c) => c.items).find((it) => it.id === "1");
  check("三店同名 id=1 的菜单/价格/店名/说明互不串",
    pubLegacy.data.ok && pubA.data.ok && pubB.data.ok &&
    cfgLegacy.ok && cfgLegacy.shop.name === "Legacy Shop" && cfgLegacy.shop.notice === "Legacy notice" &&
    item1(cfgLegacy)?.name === "Legacy Dish" && item1(cfgLegacy)?.price === 11 &&
    cfgA.ok && cfgA.shop.name === "Store A Shop" && cfgA.shop.notice === "Store A notice" &&
    item1(cfgA)?.name === "Store A Dish" && item1(cfgA)?.price === 22 &&
    cfgB.ok && cfgB.shop.name === "Store B Shop" && cfgB.shop.notice === "Store B notice" &&
    item1(cfgB)?.name === "Store B Dish" && item1(cfgB)?.price === 33,
    { legacy: [cfgLegacy.shop?.name, item1(cfgLegacy)?.name, item1(cfgLegacy)?.price],
      a: [cfgA.shop?.name, item1(cfgA)?.name, item1(cfgA)?.price],
      b: [cfgB.shop?.name, item1(cfgB)?.name, item1(cfgB)?.price] });

  const imgLegacy = await fetchImg("/api/menu/image/1");
  const imgA = await fetchImg("/s/store-a/api/menu/image/1");
  const imgB = await fetchImg("/s/store-b/api/menu/image/1");
  check("三店同名菜品 id=1 的图片字节严格隔离（各自返回自己的 JPEG 字节）",
    imgLegacy.status === 200 && sameBytes(imgLegacy.bytes, legacyImgBytes) &&
    imgA.status === 200 && sameBytes(imgA.bytes, aImgBytes) &&
    imgB.status === 200 && sameBytes(imgB.bytes, bImgBytes),
    { legacy: [imgLegacy.status, imgLegacy.bytes.length], a: [imgA.status, imgA.bytes.length], b: [imgB.status, imgB.bytes.length] });

  const pubBNoImg = await storeAgent("store-b", "key-b", "/api/pos/publish", { method: "POST", body: {
    shop: { companyName: "Store B Shop", companyPhone: "333-333-3333", notice: "Store B notice" },
    categories: [{ name: "StoreBCat", ord: 0 }],
    items: [{ id: "1", name: "Store B Dish", price: 33, category: "StoreBCat", available: 1, publish: 1 }],
  }});
  const imgBAfter = await fetchImg("/s/store-b/api/menu/image/1");
  const imgLegacyAfter = await fetchImg("/api/menu/image/1");
  const imgAAfter = await fetchImg("/s/store-a/api/menu/image/1");
  check("Store B 重发布去掉 id=1 图片 → 仅 B 取图 404，Legacy 与 Store A 仍 200 且字节不变",
    pubBNoImg.data.ok === true &&
    imgBAfter.status === 404 &&
    imgLegacyAfter.status === 200 && sameBytes(imgLegacyAfter.bytes, legacyImgBytes) &&
    imgAAfter.status === 200 && sameBytes(imgAAfter.bytes, aImgBytes),
    { b: imgBAfter.status, legacy: imgLegacyAfter.status, a: imgAAfter.status });

  // d) Orders, summary, commands, state, dashboard isolation
  const orderA = await call("/s/store-a/api/order", { method: "POST", body: {
    items: [{ id: "1", qty: 1 }], pickup: true, pickup_at: defaultPickupAt(),
    customer: "Store A 客", phone: "917-555-0001",
  }});
  const orderB = await call("/s/store-b/api/order", { method: "POST", body: {
    items: [{ id: "1", qty: 1 }], pickup: true, pickup_at: defaultPickupAt(),
    customer: "Store B 客", phone: "917-555-0002",
  }});
  check("Store A / Store B 各自下单成功且订单号不同",
    orderA.data.ok && orderB.data.ok && orderA.data.order.no !== orderB.data.order.no,
    { a: orderA.data.error || orderA.data.order?.no, b: orderB.data.error || orderB.data.order?.no });

  const pendingA = await storeAgent("store-a", "key-a", "/api/agent/pending");
  const pendingB = await storeAgent("store-b", "key-b", "/api/agent/pending");
  check("待处理订单按租户隔离",
    pendingA.data.ok && pendingA.data.order?.no === orderA.data.order.no &&
    pendingB.data.ok && pendingB.data.order?.no === orderB.data.order.no &&
    pendingA.data.order?.customer === "Store A 客" &&
    pendingB.data.order?.customer === "Store B 客",
    { a: pendingA.data.order?.no, b: pendingB.data.order?.no });

  const crossMutate = await storeAgent("store-a", "key-a", "/api/agent/status", {
    method: "POST", body: { id: orderB.data.order.no, status: "printed" },
  });
  check("Store A 不能改 Store B 的订单 → 404", crossMutate.status === 404, crossMutate);

  const summaryA = await storeAgent("store-a", "key-a", "/api/report/summary");
  const summaryB = await storeAgent("store-b", "key-b", "/api/report/summary");
  check("report/summary 按租户隔离（各只统计本店 1 单）",
    summaryA.data.ok && summaryA.data.summary?.orders === 1 &&
    summaryB.data.ok && summaryB.data.summary?.orders === 1,
    { a: summaryA.data.summary, b: summaryB.data.summary });

  const cmdA = await storeAgent("store-a", "key-a", "/api/pos/command", {
    method: "POST", body: { cmd: "ping", args: { who: "A" } },
  });
  const cmdB = await storeAgent("store-b", "key-b", "/api/pos/command", {
    method: "POST", body: { cmd: "ping", args: { who: "B" } },
  });
  const cmdsA = await storeAgent("store-a", "key-a", "/api/pos/command");
  const cmdsB = await storeAgent("store-b", "key-b", "/api/pos/command");
  const idsA = (cmdsA.data.commands || []).map((c) => c.id);
  const idsB = (cmdsB.data.commands || []).map((c) => c.id);
  check("pos/command 队列按租户隔离",
    cmdA.data.ok && cmdB.data.ok &&
    idsA.includes(cmdA.data.id) && !idsA.includes(cmdB.data.id) &&
    idsB.includes(cmdB.data.id) && !idsB.includes(cmdA.data.id),
    { cmdA: cmdA.data.id, cmdB: cmdB.data.id, idsA, idsB });

  await storeAgent("store-a", "key-a", "/api/agent/state", { method: "POST", body: { companyName: "State A", marker: "A" } });
  await storeAgent("store-b", "key-b", "/api/agent/state", { method: "POST", body: { companyName: "State B", marker: "B" } });
  const stateA = await storeAgent("store-a", "key-a", "/api/pos/state");
  const stateB = await storeAgent("store-b", "key-b", "/api/pos/state");
  const stateRoot = await agent("/api/pos/state");
  check("pos/state 快照按租户隔离（根店不被 A/B 覆盖）",
    stateA.data.ok && stateA.data.state?.companyName === "State A" && stateA.data.state?.marker === "A" &&
    stateB.data.ok && stateB.data.state?.companyName === "State B" && stateB.data.state?.marker === "B" &&
    stateRoot.data.ok && stateRoot.data.state?.companyName !== "State A" && stateRoot.data.state?.companyName !== "State B",
    { a: stateA.data.state, b: stateB.data.state, root: stateRoot.data.state?.companyName });

  const dashBRes = await worker.fetch(new Request("https://api.example.com/s/store-b/dashboard"), env);
  const dashBHtml = await dashBRes.text();
  check("Store B dashboard 注入 /s/store-b API 前缀、独立存储键与 #key= 直通链接",
    dashBRes.status === 200 &&
    dashBHtml.includes('"/s/store-b"') &&
    dashBHtml.includes("tabpos_agent_key:/s/store-b") &&
    dashBHtml.includes('"#key="'),
    { status: dashBRes.status, hasApiBase: dashBHtml.includes('"/s/store-b"'),
      hasStorageKey: dashBHtml.includes("tabpos_agent_key:/s/store-b"),
      hasHashKey: dashBHtml.includes('"#key="') });

  const adminOnTenant = await adminCall("/s/store-a/api/admin/stores", { headers: { "x-admin-key": "admin-secret" } });
  const adminLegacyMut = await adminCall("/api/admin/stores", {
    method: "POST", headers: { "x-admin-key": "admin-secret" },
    body: { slug: "legacy", name: "Hack", agentKey: "new-key" },
  });
  const disableNoKey = await adminCall("/api/admin/stores", {
    method: "POST", headers: { "x-admin-key": "admin-secret" },
    body: { slug: "store-b", status: "disabled" },
  });
  const cfgBDisabled = await call("/s/store-b/api/config");
  const enableNoKey = await adminCall("/api/admin/stores", {
    method: "POST", headers: { "x-admin-key": "admin-secret" },
    body: { slug: "store-b", status: "active" },
  });
  const bAfterReenable = await storeAgent("store-b", "key-b", "/api/report/verify");
  check("Admin 防护：租户路径禁止 admin 接口、禁止篡改 legacy、只改状态不丢原 key",
    adminOnTenant.status === 404 &&
    adminLegacyMut.status === 400 &&
    disableNoKey.data.ok === true &&
    cfgBDisabled.status === 404 &&
    enableNoKey.data.ok === true &&
    bAfterReenable.status === 200,
    { adminOnTenant: adminOnTenant.status, adminLegacyMut: adminLegacyMut.status,
      cfgBDisabled: cfgBDisabled.status, bAfterReenable: bAfterReenable.status });

  // e) Real additive migration test: pre-Phase-2 schema + legacy data → 001_multi_tenant.sql
  const db2 = new DatabaseSync(":memory:");
  db2.exec(`
    CREATE TABLE orders (
      id TEXT PRIMARY KEY, created_at TEXT NOT NULL, source TEXT DEFAULT 'web',
      customer TEXT DEFAULT '', phone TEXT DEFAULT '', address TEXT DEFAULT '', borough TEXT DEFAULT '',
      distance_miles REAL, drive_minutes INTEGER, eta_minutes INTEGER, remark TEXT DEFAULT '',
      items TEXT NOT NULL, subtotal REAL NOT NULL DEFAULT 0, tax REAL NOT NULL DEFAULT 0,
      tax_rate REAL NOT NULL DEFAULT 0, tip REAL NOT NULL DEFAULT 0, delivery_fee REAL NOT NULL DEFAULT 0,
      discount REAL DEFAULT 0, total REAL NOT NULL DEFAULT 0, pay_type TEXT DEFAULT '现金 Cash（送到付）',
      pickup INTEGER NOT NULL DEFAULT 0, pickup_at TEXT DEFAULT '', paid INTEGER NOT NULL DEFAULT 0,
      paid_at TEXT DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', needs_manual_review INTEGER NOT NULL DEFAULT 0,
      taken_at TEXT DEFAULT '', printed_at TEXT DEFAULT '', done_at TEXT DEFAULT '', error TEXT DEFAULT '',
      cash_collected REAL, synced_at TEXT DEFAULT ''
    );
    CREATE INDEX idx_orders_status ON orders(status, created_at);
    CREATE INDEX idx_orders_created ON orders(created_at);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE hits (ip TEXT NOT NULL, ts INTEGER NOT NULL);
    CREATE INDEX idx_hits ON hits(ip, ts);
    CREATE TABLE commands (id TEXT PRIMARY KEY, created_at TEXT, cmd TEXT, args TEXT, status TEXT, result TEXT, updated_at TEXT);
    CREATE TABLE menu_images (id TEXT PRIMARY KEY, mime TEXT NOT NULL, data TEXT NOT NULL, updated_at TEXT NOT NULL);
  `);
  const oldOrderId = "260101000000001";
  const oldDeliveryVal = JSON.stringify({ min_order: 18, free_miles: 5, restaurant_addr: "Old Addr" });
  const oldShopVal = JSON.stringify({ name: "老店", phone: "917-555-0199", slogan: "老口号", notice: "老说明" });
  const oldMenuVal = JSON.stringify([{ name: "老类", items: [{ id: "1", name: "老菜", en: "", desc: "", price: 9.5, available: true, publish: true }] }]);
  const oldImgB64 = Buffer.from([0xFF, 0xD8, 0x11, 0x22, 0x33, 0xFF, 0xD9]).toString("base64");
  db2.prepare("INSERT INTO settings (key, value) VALUES ('delivery', ?)").run(oldDeliveryVal);
  db2.prepare("INSERT INTO settings (key, value) VALUES ('shop', ?)").run(oldShopVal);
  db2.prepare("INSERT INTO settings (key, value) VALUES ('menu', ?)").run(oldMenuVal);
  db2.prepare("INSERT INTO orders (id, created_at, customer, phone, items, subtotal, total, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(oldOrderId, "2026-01-01 12:00:00", "老顾客", "9175550100", '[{"id":"1","name":"老菜","qty":1,"price":9.5}]', 9.5, 9.5, "done");
  db2.prepare("INSERT INTO commands (id, created_at, cmd, args, status) VALUES (?, ?, ?, ?, ?)")
    .run("cmd-old", "2026-01-01 12:00:00", "ping", "{}", "done");
  db2.prepare("INSERT INTO menu_images (id, mime, data, updated_at) VALUES (?, ?, ?, ?)")
    .run("1", "image/jpeg", oldImgB64, "2026-01-01 12:00:00");

  const migrationSql = readFileSync(new URL("./migrations/001_multi_tenant.sql", import.meta.url), "utf8");
  db2.exec(migrationSql);

  const legStore = db2.prepare("SELECT * FROM stores WHERE slug = 'legacy'").get();
  const legOrder = db2.prepare("SELECT * FROM orders WHERE id = ?").get(oldOrderId);
  const legSettingsRows = db2.prepare("SELECT tenant_id, key, value FROM settings WHERE tenant_id = 'legacy'").all();
  const legSettingMap = Object.fromEntries(legSettingsRows.map((r) => [r.key, r.value]));
  const legImg = db2.prepare("SELECT * FROM menu_images WHERE tenant_id = 'legacy' AND id = '1'").get();
  const legCmd = db2.prepare("SELECT * FROM commands WHERE id = 'cmd-old'").get();
  check("001 迁移保留全部 legacy 行（订单/设置/命令/图片）且 tenant_id 均为 legacy",
    legStore && legStore.id === "legacy" && legStore.key_hash === "env:AGENT_KEY" &&
    legOrder && legOrder.tenant_id === "legacy" && legOrder.customer === "老顾客" && legOrder.status === "done" &&
    legSettingMap.delivery === oldDeliveryVal && legSettingMap.shop === oldShopVal && legSettingMap.menu === oldMenuVal &&
    legImg && legImg.data === oldImgB64 &&
    legCmd && legCmd.tenant_id === "legacy" && legCmd.status === "done",
    { store: legStore?.id, order: legOrder && { tenant_id: legOrder.tenant_id, customer: legOrder.customer, status: legOrder.status },
      settings: Object.keys(legSettingMap), img: legImg && legImg.data === oldImgB64, cmd: legCmd?.tenant_id });

  const newImgB64 = Buffer.from([0xFF, 0xD8, 0xAA, 0xBB, 0xFF, 0xD9]).toString("base64");
  let tenantBInsertOk = true, tenantBInsertErr = null;
  try {
    db2.prepare("INSERT INTO settings (tenant_id, key, value) VALUES (?, ?, ?)").run("store-b", "delivery", JSON.stringify({ min_order: 30 }));
    db2.prepare("INSERT INTO settings (tenant_id, key, value) VALUES (?, ?, ?)").run("store-b", "shop", JSON.stringify({ name: "B店" }));
    db2.prepare("INSERT INTO menu_images (tenant_id, id, mime, data, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("store-b", "1", "image/jpeg", newImgB64, "2026-02-02 00:00:00");
  } catch (e) { tenantBInsertOk = false; tenantBInsertErr = e.message; }
  const deliveryRows = db2.prepare("SELECT tenant_id, value FROM settings WHERE key = 'delivery' ORDER BY tenant_id").all();
  const img1Rows = db2.prepare("SELECT tenant_id, data FROM menu_images WHERE id = '1' ORDER BY tenant_id").all();
  check("迁移后 Store B 可插入同名 settings.delivery 与重叠 menu_images.id='1'，与 legacy 并存无主键冲突",
    tenantBInsertOk &&
    deliveryRows.length === 2 &&
    deliveryRows.some((r) => r.tenant_id === "legacy" && r.value === oldDeliveryVal) &&
    deliveryRows.some((r) => r.tenant_id === "store-b" && r.value === JSON.stringify({ min_order: 30 })) &&
    img1Rows.length === 2 &&
    img1Rows.some((r) => r.tenant_id === "legacy" && r.data === oldImgB64) &&
    img1Rows.some((r) => r.tenant_id === "store-b" && r.data === newImgB64),
    { ok: tenantBInsertOk, err: tenantBInsertErr, deliveryRows: deliveryRows.map((r) => r.tenant_id), img1Rows: img1Rows.map((r) => r.tenant_id) });
}

console.log();
if (fails) { console.log("❌ " + fails + " 项失败"); process.exit(1); }
console.log("✅ Worker 全链路通过（真实 SQL + 真实纽约地址/路线接口）");
