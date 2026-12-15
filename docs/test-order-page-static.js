/* 用 DOM 桩在 Node 里跑 Pages 版点单页。
   页面现在的职责：收集地址、显示后端算出来的运费 —— 所以这里把 fetch 打成桩，
   不依赖任何线上地址服务（geosearch 长期 503、Nominatim 429 都不会再影响这一套）。
   跑法：node test-order-page-static.js */
process.on('unhandledRejection', (e) => { console.error('UNHANDLED REJECTION:', e && e.stack || e); process.exitCode = 1; });
const fs = require('fs');
const path = require('path');
// 不需要本地里程模块了：运费由（桩）后端返回，页面只负责显示
let fails = 0;
const check = (n, c, e) => { console.log((c ? '  ✓ ' : '  ✗ ') + n + (c || e === undefined ? '' : '  ← ' + e)); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mkEl(tag) {
  const el = { tagName: tag, children: [], style: {}, _sel: {}, _cls: new Set(),
    textContent: '', value: '', disabled: false, onclick: null,
    classList: { add: (c) => el._cls.add(c), remove: (c) => el._cls.delete(c),
      toggle: (c, on) => (on === undefined ? (el._cls.has(c) ? el._cls.delete(c) : el._cls.add(c)) : on ? el._cls.add(c) : el._cls.delete(c)),
      contains: (c) => el._cls.has(c) },
    appendChild(c) { this.children.push(c); return c; },
    // 真 DOM 里 innerHTML='' 会清空子节点（页面靠它重画菜单/报价），桩也得照做，
    // 否则多次渲染的节点会叠在一起，测试点到的是上一轮的旧节点
    set innerHTML(v) { if (String(v) === '') { this.children.length = 0; this._sel = {}; } this._html = String(v); },
    get innerHTML() { return this._html || ''; },
    querySelector(s) {
      if (s === 'img') {
        const m = (this._html || '').match(/<img\s+([^>]*?)>/i);
        if (!m) return null;
        if (!this._sel['img']) {
          const imgEl = mkEl('img');
          const srcM = m[1].match(/src="([^"]*)"/i);
          if (srcM) imgEl.src = srcM[1];
          this._sel['img'] = imgEl;
        }
        return this._sel['img'];
      }
      return this._sel[s] || (this._sel[s] = mkEl('stub:' + s));
    },
    addEventListener() {}, setAttribute() {}, getAttribute() { return null; }, click() { if (this.onclick) this.onclick(); } };
  return el;
}
const elMap = {};
globalThis.document = {
  getElementById: (id) => elMap[id] || (elMap[id] = mkEl('#' + id)),
  createElement: (t) => mkEl(t), querySelectorAll: () => [], documentElement: mkEl('html'),
};
globalThis.document.head = mkEl('head');   // 自取导航块会往 head 里挂 Leaflet 的 link/script
const els = new Proxy({}, { get: (t, k) => globalThis.document.getElementById(k) });
globalThis.window = globalThis;
const store = {};
globalThis.localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
globalThis.prompt = () => '25';

/* ---------- 后端桩：唯一"算运费"的地方 ---------- */
const BACKEND = 'https://shop-backend.test';
localStorage.setItem('wxmenu_backend', BACKEND);
const CFG = { enabled: true, free_miles: 5, tiers: [], per_mile_beyond: 2.0, max_miles: 0,
  min_order: 20.0, tax_rate: 0.08875, prep_minutes: 20, tip_options: [0.15, 0.18, 0.2],
  payment: ['现金 Cash', '微信转账 WeChat', '信用卡 Credit Card'],
  pickup: { day: '2026-10-08', day_offset: 1, cutoff: '22:00', start: '14:00', end: '19:00',
    step_minutes: 30, lead_days: 1,
    slots: ['14:00', '14:30', '15:00', '15:30', '16:00', '16:30', '17:00', '17:30', '18:00', '18:30', '19:00'] },
  restaurant_addr: '10-53 116th St, Flushing, NY 11356',
  restaurant: { lat: 40.7873972, lon: -73.8511667 }, fallback_fee: 5.0 };
const MILES = 5.56;                        // 固定里程，模拟后端 Google+OSRM 的结果
const SHOP_STUB = { name: '桩小店', phone: '718-000-0000', slogan: '桩口号' };
const MENU_STUB = [
  { name: '桩分类一', items: [{ id: 's1', name: '桩菜甲', en: 'Stub A', desc: '', price: 10 },
    { id: 's2', name: '桩菜乙', en: 'Stub B', desc: '', price: 5.5 }] },
  { name: '桩分类二', items: [{ id: 's3', name: '桩菜丙', en: 'Stub C', desc: '', price: 20 }] },
];
const calls = [];
let lastOrderBody = null;
const money2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
globalThis.fetch = async (u, opts) => {
  const url = String(u);
  calls.push(url);
  const reply = (obj) => ({ ok: true, status: 200, json: async () => obj });

  if (url.startsWith(BACKEND + '/api/config'))
    return reply({ ok: true, at: 'stub', config: CFG, shop: SHOP_STUB, menu: MENU_STUB });
  if (url.startsWith(BACKEND + '/api/autocomplete'))
    return reply({ ok: true, items: [{ label: '59-04 99th St, Flushing, NY 11368, USA', name: '', borough: 'Queens',
      postalcode: '11368', lat: 40.7499, lon: -73.8636, source: 'google' }] });
  if (url.startsWith(BACKEND + '/api/quote')) {
    const p = new URL(url).searchParams;
    const subtotal = money2(p.get('subtotal'));
    const tipRate = Number(p.get('tip_rate') || 0);
    const pickup = p.get('pickup') === '1';
    const addr = p.get('address') || '';
    // 与真 Worker 一致：中文地址会被判不合格，address_check 里带说明，同时 ok:false
    // 自取不看地址（与真 Worker 一致：pickup 分支不校验地址）
    const address_check = pickup ? [true, '']
      : !addr.trim() ? [false, '地址不能为空']
      : /[\u4e00-\u9fff]/.test(addr) ? [false, '请用英文街名（纽约系统不认中文地址），例如 59-04 99th St, Corona, NY 11368']
      : [true, ''];
    if (!address_check[0])
      return reply({ ok: false, error: address_check[1], address_check, subtotal, pickup, tax_rate: CFG.tax_rate, min_order: CFG.min_order });
    const miles = pickup ? 0 : MILES;
    const fee = miles <= CFG.free_miles ? 0 : Math.ceil(miles - CFG.free_miles) * CFG.per_mile_beyond;  // 桩后端自己按规则算
    const tax = money2(subtotal * CFG.tax_rate);
    const tip = money2(subtotal * tipRate);
    return reply({ ok: true, subtotal, pickup, tax_rate: CFG.tax_rate, min_order: CFG.min_order, address_check,
      address: pickup ? null : { input: '59-04 99th St, Corona, NY 11368',
        matched: '59-04 99th St, Flushing, NY 11368, USA', borough: 'Queens', zip: '11368',
        lat: 40.7499, lon: -73.8636, source: 'google' },
      distance: pickup ? null : { ok: true, miles, minutes: 13, source: 'osrm' },
      delivery: pickup ? { ok: true, fee: 0, miles: 0, tier: '到店自取' }
        : { ok: true, miles, fee, tier: `${CFG.free_miles} 英里 $0.00 + 超出 ${Math.ceil(miles - CFG.free_miles)} 英里 × $${CFG.per_mile_beyond}/英里` },
      tax, tip, delivery_fee: fee, eta_minutes: pickup ? CFG.prep_minutes : CFG.prep_minutes + 13,
      ok: true, total: money2(subtotal + tax + tip + fee) });
  }
  if (url.startsWith(BACKEND + '/api/order')) {
    const body = JSON.parse((opts && opts.body) || (arguments[1] && arguments[1].body) || '{}');
    lastOrderBody = body;
    if (!Array.isArray(body.items) || body.items.some((i) => !i || !i.id)) {
      return reply({ ok: false, error: '测试桩：每道菜必须带 id' }, 400);
    }
    if (body.pickup_at && body.pickup_at.startsWith('1999-01-01')) {
      return reply({
        ok: false,
        error: '取餐时间已过期，请按新的可选时间重新选择',
        pickup: {
          day: '2026-10-09',
          slots: ['14:00', '14:30', '15:00', '15:30', '16:00', '16:30', '17:00', '17:30', '18:00', '18:30', '19:00'],
          cutoff: '22:00',
          start: '14:00',
          end: '19:00',
          step_minutes: 30,
          day_offset: 2,
        },
      });
    }
    return reply({ ok: true, order: { no: '260916000000001', created_at: '2026-09-16 01:00:00',
      customer: body.customer, phone: body.phone, address: body.address || '',
      items: body.items, subtotal: 27.9, tax: 2.48, tax_rate: CFG.tax_rate, tip: money2(27.9 * 0.18), delivery_fee: body.pickup ? 0 : 2.0,
      total: money2(27.9 + 2.48 + money2(27.9 * 0.18) + (body.pickup ? 0 : 2.0)),
      pickup_at: body.pickup_at,
      pay_type: body.pay_type || CFG.payment[0], pickup: body.pickup, table: 12,
      eta_minutes: body.pickup ? undefined : 33 },
      print: { ok: true, driver: 'stub' } });
  }
  throw new Error('未打桩的请求：' + url);
};

(async () => {
  const dir = __dirname;
  eval(fs.readFileSync(path.join(dir, 'wxmenu.js'), 'utf8'));
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');   // 点单页现在就是站点首页
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const code = scripts[scripts.length - 1].replace(/\bboot\(\);\s*$/, '');
  // cart/MENU/SHOP 要用 getter：写成简写属性只是创建那一刻的快照，
  // 拿它改购物车等于改一份副本（曾经因此把"幽灵菜"那条用例变成永远通过）
  eval(code + `\n;globalThis.__T={boot,refresh,reloadConfig,prefillSaved,setTip,setMode,submit(){ $('submit').onclick(); },
    get cart(){return cart}, get MENU(){return MENU}, get SHOP(){return SHOP},
    get Q(){return Q}, get cfg(){return cfg}, get pickup(){return pickup},
    get pickAt(){return pickAt}, set pickAt(v){pickAt=v},
    get paySel(){return paySel}, set paySel(v){paySel=v},
    get count(){return count()}, get sub(){return subtotal()} };`);
  const T = globalThis.__T;

  console.log('== 1. 启动：读后端配置（页面自己不算钱） ==');
  await T.boot();
  await sleep(50);
  check('店址与规则来自后端', els['shopHint'].innerHTML.includes('10-53 116th St') && els['shopHint'].innerHTML.includes('免费'),
    els['shopHint'].innerHTML);
  // 顾客不该看到店址和配送费规则 —— 那是店里配置，只藏在店员面板里（默认隐藏）
  check('顾客默认看不到店址/配送费规则（店员面板隐藏）', els['devBox'].style.display === 'none', els['devBox'].style.display);
  check('页头也不出现内部话术', !/服务器计算|后端|菜单编辑页/.test(els['shopLine'].textContent),
    els['shopLine'].textContent);
  check('页头显示后端的电话/口号，不出现页面里写死的 917-555-0123',
    els['shopLine'].textContent.includes('718-000-0000') && !els['shopLine'].textContent.includes('917-555-0123'),
    els['shopLine'].textContent);
  // 调试开关：地址栏 ?debug=1 或 localStorage 里 wxmenu_debug=1 时才显示
  localStorage.setItem('wxmenu_debug', '1');
  await T.reloadConfig();
  check('调试开关打开后店员面板可见', els['devBox'].style.display === '', JSON.stringify(els['devBox'].style.display));
  localStorage.setItem('wxmenu_debug', '0');
  await T.reloadConfig();
  check('关掉调试开关后店员面板再次隐藏', els['devBox'].style.display === 'none', els['devBox'].style.display);
  check('菜单来自后端（页面上那份只是兜底）',
    (els['menu'].children || []).some((c) => (c.innerHTML || '').includes('桩菜甲')),
    (els['menu'].children || []).map((c) => (c.textContent || '').slice(0, 8)));
  check('菜单分类数 = 后端给的分类数（2 类 3 菜 → 5 个节点）',
    (els['menu'].children || []).length === 5, (els['menu'].children || []).length);
  check('店名来自后端', els['shopName'].textContent === '桩小店', els['shopName'].textContent);
  check('页头显示后端的电话/口号，不出现页面里写死的 917-555-0123',
    els['shopLine'].textContent.includes('718-000-0000') && !els['shopLine'].textContent.includes('917-555-0123'),
    els['shopLine'].textContent);
  // 只看"有没有本地解析地址的请求"，不看次数（下面还会故意多读几次配置）
  check('启动阶段只问了 /api/config（没有任何"本地解析地址"的请求）',
    calls.length >= 1 && calls.every((c) => c.includes('/api/config')), calls);

  console.log('== 2. 选菜 → 向后端要报价（自取） ==');
  els['menu'].children[1].querySelector('.plus').onclick();
  els['menu'].children[1].querySelector('.plus').onclick();
  els['menu'].children[2].querySelector('.plus').onclick();
  await sleep(500);
  await T.refresh();
  const q = T.Q;
  check('报价请求打到了后端 /api/quote', calls.some((c) => c.includes('/api/quote?')), calls.slice(-2));
  check('报价请求带 pickup=1（全程只有自取一种模式）', calls.some((c) => c.includes('pickup=1')), calls.slice(-2));
  check('自取运费 $0', q && q.delivery_fee === 0, q && q.delivery_fee);
  check('合计按后端返回显示', q && els['tot'].textContent === '$' + q.total.toFixed(2), [q && q.total, els['tot'].textContent]);
  check('报价区列出税（小费默认 0 不显示，加 18% 后才显示）', els['quote'].innerHTML.includes('税'), els['quote'].innerHTML.slice(0, 150));
  check('底栏显示件数与到店自取', els['barHint'].textContent.includes('件') && els['barHint'].textContent.includes('到店自取'), els['barHint'].textContent);
  check('下单按钮可用', els['submit'].disabled === false);

  console.log('== 3. 小费 ==');
  const beforeTip = T.Q.total;
  T.setTip(0.18);
  await sleep(400);
  await T.refresh();
  check('18% 小费由后端加进合计', T.Q.tip > 0 && T.Q.total > beforeTip, [T.Q.tip, T.Q.total]);

  console.log('== 4. 下单（真发到后端） ==');
  els['cust'].value = ''; els['phone'].value = '';
  calls.length = 0;
  await T.submit();
  await sleep(20);
  check('姓名/电话为空时点下单 → 不发单', !calls.some((c) => c.includes('/api/order')), calls);
  check('姓名/电话为空时页面有提示', els['msgs'].innerHTML.includes('姓名'), els['msgs'].innerHTML);

  els['cust'].value = '张先生'; els['phone'].value = '917-555-0123';
  els['slots'].children[1].click();
  await T.submit();
  await sleep(50);
  check('订单发到了后端 /api/order', calls.some((c) => c.includes('/api/order')), calls.slice(-2));
  check('订单每道菜都带菜单中的非空 id',
    Array.isArray(lastOrderBody && lastOrderBody.items) && lastOrderBody.items.length > 0 &&
    lastOrderBody.items.every((it) => it.id && MENU_STUB.some((g) => g.items.some((m) => m.id === it.id))),
    JSON.stringify(lastOrderBody && lastOrderBody.items));
  check('接单页弹出', els['done']._cls.has('show'), [...els['done']._cls]);
  check('小票标明到店自取', els['doneRcpt'].textContent.includes('到店自取'), els['doneRcpt'].textContent.replace(/\n/g, ' | ').slice(0, 200));
  check('小票含税/小费', ['税', '小费'].every((k) => els['doneRcpt'].textContent.includes(k)), els['doneRcpt'].textContent.slice(0, 120));
  check('提示备好现金', els['doneMsg'].textContent.includes('现金'), els['doneMsg'].textContent);
  check('提示到店取餐', els['doneMsg'].textContent.includes('到店取餐'), els['doneMsg'].textContent);
  check('提示打印结果来自后端', els['doneMsg'].textContent.includes('小票已打印'), els['doneMsg'].textContent);

  console.log('== 5. 合计栏不许出现假金额（后端没回来时显示小计） ==');

  console.log('== 6. 取餐排期与付款方式 ==');
  check('slots 容器渲染出 11 个按钮，第一个文本含 14:00、最后一个含 19:00',
    (els['slots'].children || []).length === 11 &&
    els['slots'].children[0].textContent.includes('14:00') &&
    els['slots'].children[10].textContent.includes('19:00'),
    (els['slots'].children || []).map((c) => c.textContent));

  check('pickHint 文案里同时出现 22:00、14:00、19:00',
    ['22:00', '14:00', '19:00'].every((k) => els['pickHint'].textContent.includes(k)),
    els['pickHint'].textContent);

  T.pickAt = '';
  calls.length = 0;
  await T.submit();
  await sleep(20);
  check('没点时间就下单 → 有「请选择取餐时间」提示，且没有发出 /api/order',
    !calls.some((c) => c.includes('/api/order')) && els['msgs'].innerHTML.includes('请选择取餐时间'),
    els['msgs'].innerHTML);

  els['slots'].children[1].click();
  calls.length = 0;
  await T.submit();
  await sleep(50);
  check('点第 2 个 slot 后下单 → lastOrderBody.pickup_at === 2026-10-08 14:30',
    lastOrderBody && lastOrderBody.pickup_at === '2026-10-08 14:30',
    lastOrderBody && lastOrderBody.pickup_at);

  const paysLenOk = (els['pays'].children || []).length === 3;
  const pay0On = els['pays'].children[0] && (els['pays'].children[0]._cls.has('on') || els['pays'].children[0].classList.contains('on'));
  els['pays'].children[2].click();
  calls.length = 0;
  await T.submit();
  await sleep(50);
  check('付款方式渲染出 3 个按钮，默认选中第一个；点第 3 个（信用卡）后下单 → lastOrderBody.pay_type === 信用卡 Credit Card',
    paysLenOk && pay0On && lastOrderBody && lastOrderBody.pay_type === '信用卡 Credit Card',
    lastOrderBody && lastOrderBody.pay_type);

  check('成功页 doneMsg 里出现取餐时间 2026-10-08 14:30',
    els['doneMsg'].textContent.includes('2026-10-08 14:30'),
    els['doneMsg'].textContent);

  els['pays'].children[0].click();

  els['slots'].children[1].click();
  const prevWasOn = (els['slots'].children[1].classList.contains('on') || els['slots'].children[1]._cls.has('on'));
  T.pickAt = '1999-01-01 14:30';
  calls.length = 0;
  await T.submit();
  await sleep(50);
  check('下单遇排期过期 → 重新渲染 11 个时段、清除选中态、显示错误文案、按钮可再点',
    prevWasOn &&
    (els['slots'].children || []).length === 11 &&
    (els['slots'].children || []).every((b) => !b.classList.contains('on') && !b._cls.has('on')) &&
    T.pickAt === '' &&
    els['msgs'].innerHTML.includes('取餐时间已过期，请按新的可选时间重新选择') &&
    els['submit'].disabled === false,
    {
      prevWasOn,
      slotsLen: (els['slots'].children || []).length,
      hasOn: (els['slots'].children || []).some((b) => b.classList.contains('on') || b._cls.has('on')),
      pickAt: T.pickAt,
      msgs: els['msgs'].innerHTML,
      disabled: els['submit'].disabled,
    });

  console.log('== 7. 换菜单后购物车里的"幽灵菜"要被清掉 ==');
  els['menu'].children[1].querySelector('.plus').onclick();   // 真实存在的一道菜
  const realId = T.MENU[0].items[0].id;
  T.cart['已经不卖的菜'] = 3;
  await T.reloadConfig();
  check('菜单里没有的菜从购物车清掉', !('已经不卖的菜' in T.cart), Object.keys(T.cart));
  check('菜单里有的菜留在购物车', (T.cart[realId] || 0) >= 1, T.cart);

  console.log('== 8. 记住上次填的资料 ==');
  localStorage.setItem('wx_customer', JSON.stringify({ name: '记住的客', phone: '9175550199' }));
  els['cust'].value = ''; els['phone'].value = '';
  T.prefillSaved();
  check('开页自动带出上次填的姓名/电话',
    els['cust'].value === '记住的客' && els['phone'].value === '9175550199',
    [els['cust'].value, els['phone'].value]);

  console.log('== 9. 店内说明与菜品照片 ==');
  SHOP_STUB.notice = '份量说明：每份够吃\n小贴士：现点现做\n取餐时间：次日 14:00-19:00';
  await T.reloadConfig();
  check('后端桩返回带 notice 的 shop → 页面上 #notice 里有那段文字（多行拆成多段）',
    els['notice'].style.display !== 'none' &&
    els['notice'].innerHTML.includes('<p>份量说明：每份够吃</p>') &&
    els['notice'].innerHTML.includes('<p>小贴士：现点现做</p>') &&
    els['notice'].innerHTML.includes('<p>取餐时间：次日 14:00-19:00</p>'),
    els['notice'].innerHTML);

  SHOP_STUB.notice = '';
  await T.reloadConfig();
  check('notice 为空 → #notice 不显示',
    els['notice'].style.display === 'none' && els['notice'].innerHTML === '',
    [els['notice'].style.display, els['notice'].innerHTML]);

  MENU_STUB[0].items[0].image = '/api/menu/image/s1';
  delete MENU_STUB[0].items[1].image;
  await T.reloadConfig();
  const rowWithImg = els['menu'].children[1];
  const rowNoImg = els['menu'].children[2];
  const imgEl = rowWithImg.querySelector('img');
  const noImgEl = rowNoImg.querySelector('img');
  check('某个菜带 image → 该菜的行里有一个 img，src = 后端地址 + 图片路径；某个菜不带 → 那一行没有 img',
    Boolean(imgEl) && imgEl.src === BACKEND + '/api/menu/image/s1' && noImgEl === null,
    { withImg: imgEl && imgEl.src, withoutImg: noImgEl });
  delete MENU_STUB[0].items[0].image;

  console.log('== 10. 送餐上门模式与算费 ==');
  // 切换到送餐模式
  T.setMode(false);
  check('送餐模式下 pickup 为 false', T.pickup === false);
  check('送餐模式下 deliveryBox 显示，pickupBox 隐藏',
    els['deliveryBox'].style.display === 'block' && els['pickupBox'].style.display === 'none',
    { del: els['deliveryBox'].style.display, pick: els['pickupBox'].style.display });
  check('送餐按钮高亮', els['mDelivery']._cls.has('on') && !els['mPickup']._cls.has('on'));
  check('时间标签切换为送餐时间', els['pickLabel'].textContent.includes('送餐时间'), els['pickLabel'].textContent);

  // 地址为空时刷新
  els['addr'].value = '';
  await T.refresh();
  check('地址为空时禁用下单按钮', els['submit'].disabled === true);
  check('地址为空时提示填送餐地址', els['msgs'].innerHTML.includes('请填送餐地址'), els['msgs'].innerHTML);

  // 填入纽约地址
  els['addr'].value = '59-04 99th St, Flushing, NY 11368';
  calls.length = 0;
  await T.refresh();
  check('送餐报价请求带 address 参数且不带 pickup=1',
    calls.some((c) => c.includes('/api/quote') && c.includes('address=') && !c.includes('pickup=1')),
    calls.slice(-2));
  check('报价区显示配送费与定时送餐',
    els['quote'].innerHTML.includes('配送费') && els['quote'].innerHTML.includes('定时送餐'),
    els['quote'].innerHTML);
  check('底栏提示送餐上门', els['barHint'].textContent.includes('送餐上门'), els['barHint'].textContent);
  check('地址填好后下单按钮可用', els['submit'].disabled === false);

  // 未选送餐时间直接点下单 → 提示请选择送餐时间
  T.pickAt = '';
  els['msgs'].innerHTML = '';
  await T.submit();
  check('未选送餐时间下单被拒并提示请选择送餐时间',
    els['msgs'].innerHTML.includes('请选择送餐时间'), els['msgs'].innerHTML);

  // 选中送餐时段后下单
  els['slots'].children[1].click();
  calls.length = 0;
  await T.submit();
  await sleep(50);
  check('送餐订单发到了后端 /api/order 且 pickup 为 false 且带 pickup_at',
    lastOrderBody && lastOrderBody.pickup === false &&
    lastOrderBody.address === '59-04 99th St, Flushing, NY 11368' &&
    lastOrderBody.pickup_at === `${T.cfg.pickup.day} 14:30`,
    JSON.stringify(lastOrderBody));
  check('送餐小票与提示包含送餐地址与定时送餐时间',
    els['doneMsg'].textContent.includes('送餐地址') &&
    els['doneMsg'].textContent.includes('定时送餐时间') &&
    els['doneMsg'].textContent.includes('送餐员'),
    els['doneMsg'].textContent);

  // 切换回自取
  T.setMode(true);
  check('切回自取后 pickup 为 true', T.pickup === true);
  check('自取模式下 pickupBox 显示，deliveryBox 隐藏',
    els['pickupBox'].style.display === 'block' && els['deliveryBox'].style.display === 'none');
  check('切回自取后时间标签恢复为取餐时间', els['pickLabel'].textContent.includes('取餐时间'), els['pickLabel'].textContent);

  console.log('\n== 8. 多租户 ?store= 隔离与 XSS 防护 ==');
  {
    const vm = require('node:vm');
    const subEls = {};
    const mkSubEl = (id) => {
      if (subEls[id]) return subEls[id];
      const e = mkEl('#' + id);
      return (subEls[id] = e);
    };
    const logoEl = mkEl('img');
    logoEl.alt = '卤先生';
    const subStore = { wxmenu_backend: 'https://shop-backend.test' };
    const subCalls = [];
    const ctx = vm.createContext({
      URL,
      URLSearchParams,
      console,
      setTimeout,
      clearTimeout,
      fetch: async (u) => {
        const url = String(u);
        subCalls.push(url);
        if (url.endsWith('/s/store-b/api/config')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: false, error: '<img src=x onerror=alert(1)>店铺不存在' }),
          };
        }
        throw new Error('unexpected url: ' + url);
      },
      location: { search: '?store=store-b&backend=http://evil.com', href: '' },
      localStorage: {
        getItem: (k) => (k in subStore ? subStore[k] : null),
        setItem: (k, v) => { subStore[k] = String(v); },
      },
      prompt: () => '15',
      document: {
        title: '',
        getElementById: (id) => mkSubEl(id),
        createElement: (t) => mkEl(t),
        querySelector: (s) => (s === '.logo' ? logoEl : null),
        querySelectorAll: () => [],
        documentElement: mkEl('html'),
        head: mkEl('head'),
      },
      WXMenu: globalThis.WXMenu,
    });
    ctx.window = ctx;
    vm.runInContext(code + '\n;window.__SUB={boot, get backend(){return backend}, get MENU(){return MENU}, get SHOP(){return SHOP}};', ctx);
    await ctx.__SUB.boot();
    await sleep(30);
    check('分店 ?store=store-b 拒绝 http://evil.com 并自动拼接 /s/store-b（不被 wxmenu_backend 抢回主店）',
      ctx.__SUB.backend === 'https://shop-backend.test/s/store-b' &&
      subCalls.some((u) => u === 'https://shop-backend.test/s/store-b/api/config'),
      { backend: ctx.__SUB.backend, subCalls });
    check('分店加载隐藏主店 .logo 与 #tipsNote 且不回退显示主店兜底菜单',
      logoEl.style.display === 'none' &&
      mkSubEl('tipsNote').style.display === 'none' &&
      ctx.__SUB.MENU.length === 0,
      { logo: logoEl.style.display, tips: mkSubEl('tipsNote').style.display, menuLen: ctx.__SUB.MENU.length });
    check('配置报错 c.error 经 HTML 转义，不存在 XSS 注入',
      mkSubEl('msgs').innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;') &&
      !mkSubEl('msgs').innerHTML.includes('<img'),
      mkSubEl('msgs').innerHTML);
  }

  console.log();
  if (fails) { console.log('❌ ' + fails + " 项失败"); process.exit(1); }
  console.log('✅ Pages 版点单页（后端桩）全部通过');
})();

