/**
 * 数据层：SQLite（Node 内置 node:sqlite，零第三方依赖）
 *
 * 设计要点
 *  - products 表是商品的【唯一数据源】，由现有 products.js 播种；
 *    直播商品通过 live_room_products.product_id 外键关联，不另建商品库。
 *  - customers 表由 customers.js 播种，供后续订单/直播观看归属使用。
 *  - orders 表带 room_id，用于实现「直播商品 → 商品 → 订单 → 库存」闭环。
 *  - 所有时间戳统一存 TEXT（ISO8601），便于直接读出给前端。
 */
'use strict';
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = path.join(__dirname, '..', '..', 'data');
const DB_FILE = process.env.YYT_DB || path.join(DATA_DIR, 'yyt.db');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS admins (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  pwd_hash      TEXT NOT NULL,
  salt          TEXT NOT NULL,
  name          TEXT NOT NULL DEFAULT '',
  role          TEXT NOT NULL DEFAULT 'operator',   -- admin 超管 / anchor 主播 / operator 运营
  status        TEXT NOT NULL DEFAULT 'active',     -- active / disabled
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  token         TEXT PRIMARY KEY,
  admin_id      INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  expires_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_admin ON sessions(admin_id);

/* ===== 商品：唯一数据源（由 products.js 播种） ===== */
CREATE TABLE IF NOT EXISTS products (
  id            TEXT PRIMARY KEY,                  -- 原产品列表的产品ID
  name          TEXT NOT NULL,
  price         REAL NOT NULL DEFAULT 0,
  market_price  REAL NOT NULL DEFAULT 0,
  cat           TEXT NOT NULL DEFAULT '',
  specs         TEXT NOT NULL DEFAULT '',
  stock         INTEGER NOT NULL DEFAULT 0,
  sold          INTEGER NOT NULL DEFAULT 0,
  on_sale       INTEGER NOT NULL DEFAULT 1,
  updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

/* ===== 会员：由 customers.js 播种（含完整资料字段） ===== */
CREATE TABLE IF NOT EXISTS customers (
  phone         TEXT PRIMARY KEY,
  card_no       TEXT NOT NULL DEFAULT '',
  name          TEXT NOT NULL DEFAULT '',
  level         TEXT NOT NULL DEFAULT '',
  gender        TEXT NOT NULL DEFAULT '',       -- 男 / 女
  birthday      TEXT NOT NULL DEFAULT '',       -- YYYY-MM-DD（原始资料多为空）
  address       TEXT NOT NULL DEFAULT '',
  tags          TEXT NOT NULL DEFAULT '',       -- 会员标签（逗号分隔）
  wechat        TEXT NOT NULL DEFAULT '',       -- 是否微信
  note          TEXT NOT NULL DEFAULT '',       -- 备注
  balance       REAL NOT NULL DEFAULT 0,
  principal     REAL NOT NULL DEFAULT 0,        -- 本金
  gift          REAL NOT NULL DEFAULT 0,        -- 赠额
  points        INTEGER NOT NULL DEFAULT 0,     -- 可用积分
  card_count    INTEGER NOT NULL DEFAULT 0,     -- 卡项数量
  join_time     TEXT NOT NULL DEFAULT '',       -- 注册/加入时间
  last_visit    TEXT NOT NULL DEFAULT '',       -- 最近到店
  card_stats    TEXT NOT NULL DEFAULT '',       -- JSON：{cardStats, cards} 卡项明细
  updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

/* ===== 直播间 ===== */
CREATE TABLE IF NOT EXISTS live_rooms (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  title         TEXT NOT NULL,
  cover         TEXT NOT NULL DEFAULT '',
  intro         TEXT NOT NULL DEFAULT '',
  anchor_name   TEXT NOT NULL DEFAULT '',
  /* 流标识：在服务商侧唯一；同一 stream_name 不允许同时属于两个未结束的直播间 */
  stream_name   TEXT NOT NULL UNIQUE,
  app_name      TEXT NOT NULL DEFAULT 'live',
  scheduled_at  TEXT,                              -- 计划开播时间
  status        TEXT NOT NULL DEFAULT 'idle',      -- idle 未开播 / live 直播中 / ended 已结束
  provider      TEXT NOT NULL DEFAULT 'tencent_css',
  started_at    TEXT,
  ended_at      TEXT,
  real_started_at TEXT,                            -- 服务商侧真实推流时间（由查询回填）
  cover_confirmed INTEGER NOT NULL DEFAULT 0,      -- 1=服务商确已推流
  created_by    INTEGER REFERENCES admins(id),
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_rooms_status ON live_rooms(status);

/* ===== 直播商品：关联 products，不复制价格/库存 ===== */
CREATE TABLE IF NOT EXISTS live_room_products (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id       INTEGER NOT NULL REFERENCES live_rooms(id) ON DELETE CASCADE,
  product_id    TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  recommended   INTEGER NOT NULL DEFAULT 0,        -- 0 普通 / 1 推荐
  on_sale       INTEGER NOT NULL DEFAULT 1,        -- 直播间内上下架
  added_at      TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE(room_id, product_id)
);
CREATE INDEX IF NOT EXISTS idx_lrp_room ON live_room_products(room_id);

/* ===== 订单（含直播归属） ===== */
CREATE TABLE IF NOT EXISTS orders (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  order_no      TEXT NOT NULL UNIQUE,
  customer_phone TEXT REFERENCES customers(phone),
  product_id    TEXT NOT NULL REFERENCES products(id),
  qty           INTEGER NOT NULL DEFAULT 1,
  amount        REAL NOT NULL,
  room_id       INTEGER REFERENCES live_rooms(id), -- 直播来源；非直播下单为空
  status        TEXT NOT NULL DEFAULT 'pending',   -- pending/paid/shipped/done/canceled
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_orders_room ON orders(room_id);

/* ===== 直播统计快照：只存服务商【真实返回】的数值 ===== */
CREATE TABLE IF NOT EXISTS live_stats_snapshots (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id       INTEGER NOT NULL REFERENCES live_rooms(id) ON DELETE CASCADE,
  ts            TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  metric        TEXT NOT NULL,                     -- concurrent_viewers / cumulative_viewers / duration_sec ...
  value         REAL,
  source        TEXT NOT NULL DEFAULT 'provider',  -- provider=服务商真实数据
  raw           TEXT                               -- 服务商原始响应片段，便于追溯
);
CREATE INDEX IF NOT EXISTS idx_stats_room ON live_stats_snapshots(room_id);

/* ===== 审计日志 ===== */
CREATE TABLE IF NOT EXISTS audit_logs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id      INTEGER,
  actor_name    TEXT NOT NULL DEFAULT '',
  action        TEXT NOT NULL,                     -- room.create / room.start / product.link ...
  target_type   TEXT NOT NULL DEFAULT '',
  target_id     TEXT NOT NULL DEFAULT '',
  detail        TEXT NOT NULL DEFAULT '',
  ip            TEXT NOT NULL DEFAULT '',
  result        TEXT NOT NULL DEFAULT 'ok',        -- ok / denied / error
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);

/* ===== 卡项（会员卡/疗程卡，后台可新增） ===== */
CREATE TABLE IF NOT EXISTS card_items (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  type          TEXT NOT NULL DEFAULT '',      -- 次卡/时卡/通卡/疗程卡
  price         REAL NOT NULL DEFAULT 0,
  total_times   INTEGER NOT NULL DEFAULT 0,    -- 总次数（0=不限）
  valid_days    INTEGER NOT NULL DEFAULT 0,    -- 有效天数（0=永久）
  note          TEXT NOT NULL DEFAULT '',
  on_sale       INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

/* ===== 预约（前端提交，后台可见） ===== */
CREATE TABLE IF NOT EXISTS bookings (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  member_phone  TEXT NOT NULL DEFAULT '',
  member_name   TEXT NOT NULL DEFAULT '',
  service       TEXT NOT NULL,                 -- 预约项目/服务
  date          TEXT NOT NULL,                 -- YYYY-MM-DD
  time          TEXT NOT NULL DEFAULT '',      -- HH:mm 或时段
  note          TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'pending', -- pending待确认/confirmed已确认/done已完成/canceled已取消
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_bookings_date ON bookings(date);

/* ===== 会员持有的卡（开卡记录 + 扣次依据） ===== */
CREATE TABLE IF NOT EXISTS member_cards (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  member_phone  TEXT NOT NULL,
  member_name   TEXT NOT NULL DEFAULT '',
  card_name     TEXT NOT NULL,
  card_type     TEXT NOT NULL DEFAULT '次卡',   -- 次卡/储值卡/疗程卡/时卡
  card_item_id  INTEGER NOT NULL DEFAULT 0,     -- 关联 card_items（可选）
  rights        TEXT NOT NULL DEFAULT '[]',     -- JSON [{name,total,remain}]
  total_times   INTEGER NOT NULL DEFAULT 0,
  remain_times  INTEGER NOT NULL DEFAULT 0,
  start_date    TEXT NOT NULL DEFAULT '',
  expire_date   TEXT NOT NULL DEFAULT '',
  price         REAL NOT NULL DEFAULT 0,        -- 卡面价
  paid          REAL NOT NULL DEFAULT 0,        -- 实收
  pay_type      TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'active', -- active/expired/used/void
  note          TEXT NOT NULL DEFAULT '',
  created_by    TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_mcard_phone ON member_cards(member_phone);
CREATE INDEX IF NOT EXISTS idx_mcard_status ON member_cards(status);

/* ===== 优惠券模板 ===== */
CREATE TABLE IF NOT EXISTS coupons (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  type          TEXT NOT NULL DEFAULT 'cash',   -- cash满减/discount折扣/gift赠品
  amount        REAL NOT NULL DEFAULT 0,        -- 满减金额，或折扣（8.5=85折）
  threshold     REAL NOT NULL DEFAULT 0,        -- 使用门槛（满多少可用）
  valid_days    INTEGER NOT NULL DEFAULT 30,    -- 发放后有效天数
  scope         TEXT NOT NULL DEFAULT '',       -- 适用范围，空=全场
  note          TEXT NOT NULL DEFAULT '',
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

/* ===== 发放到会员的券 ===== */
CREATE TABLE IF NOT EXISTS member_coupons (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  member_phone  TEXT NOT NULL,
  member_name   TEXT NOT NULL DEFAULT '',
  coupon_id     INTEGER NOT NULL DEFAULT 0,
  name          TEXT NOT NULL,
  type          TEXT NOT NULL DEFAULT 'cash',
  amount        REAL NOT NULL DEFAULT 0,
  threshold     REAL NOT NULL DEFAULT 0,
  start_date    TEXT NOT NULL DEFAULT '',
  expire_date   TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'unused', -- unused/used/expired
  batch_no      TEXT NOT NULL DEFAULT '',
  used_at       TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_mcpn_phone ON member_coupons(member_phone);
CREATE INDEX IF NOT EXISTS idx_mcpn_batch ON member_coupons(batch_no);

/* ===== 开单员工（用于记录开单人 + 后续绩效统计） ===== */
CREATE TABLE IF NOT EXISTS staff (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL UNIQUE,
  role          TEXT NOT NULL DEFAULT 'consultant',  -- consultant开单/store店员/pharmacy药房
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

/* ===== 处方（大夫开方 → 药房抓药 → 发运 → 完成） ===== */
CREATE TABLE IF NOT EXISTS prescriptions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  rx_no         TEXT NOT NULL UNIQUE,             -- 处方号 RX20261031-0001
  member_phone  TEXT NOT NULL DEFAULT '',
  member_name   TEXT NOT NULL DEFAULT '',
  doctor        TEXT NOT NULL DEFAULT '',         -- 问诊大夫
  diagnosis     TEXT NOT NULL DEFAULT '',         -- 症状/诊断
  items         TEXT NOT NULL DEFAULT '[]',       -- JSON [{name,spec,qty,price}]
  amount        REAL NOT NULL DEFAULT 0,          -- 应收
  paid_amount   REAL NOT NULL DEFAULT 0,          -- 实收
  pay_type      TEXT NOT NULL DEFAULT '',         -- cash/wechat/balance/card
  card_id       TEXT NOT NULL DEFAULT '',         -- 扣卡：卡项/卡号
  deduct_note   TEXT NOT NULL DEFAULT '',         -- 扣卡说明，如「扣 1 次」
  deduct_times  INTEGER NOT NULL DEFAULT 0,       -- 扣卡次数
  status        TEXT NOT NULL DEFAULT 'new',      -- new待抓药/dispensing抓药中/dispensed已配药/shipped已发运/done已完成/canceled已取消
  rx_images     TEXT NOT NULL DEFAULT '[]',       -- 方子照片（相对路径 JSON）
  warehouse_id  INTEGER NOT NULL DEFAULT 0,       -- 出药仓（药房）
  delivery      TEXT NOT NULL DEFAULT 'pickup',   -- pickup自提/express快递
  note          TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  dispensed_at  TEXT,
  shipped_at    TEXT,
  updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_rx_status ON prescriptions(status);
CREATE INDEX IF NOT EXISTS idx_rx_phone ON prescriptions(member_phone);

/* ===== 物流单（处方/订单通用，会员端可查） ===== */
CREATE TABLE IF NOT EXISTS shipments (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ref_type      TEXT NOT NULL DEFAULT 'prescription',  -- prescription/order
  ref_id        INTEGER NOT NULL,
  company       TEXT NOT NULL DEFAULT '',              -- 顺丰/京东/EMS/同城/自提
  tracking_no   TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'created',       -- created/shipped/transit/signed/returned
  last_info     TEXT NOT NULL DEFAULT '',              -- 最新物流描述
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_ship_ref ON shipments(ref_type, ref_id);
CREATE INDEX IF NOT EXISTS idx_ship_no ON shipments(tracking_no);

/* ===== 仓库：药房仓 + 各门店仓 ===== */
CREATE TABLE IF NOT EXISTS warehouses (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  type          TEXT NOT NULL DEFAULT 'store',   -- pharmacy药房/store门店
  address       TEXT NOT NULL DEFAULT '',
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

/* ===== 仓位库存（按仓 + 商品） ===== */
CREATE TABLE IF NOT EXISTS stock (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  warehouse_id  INTEGER NOT NULL,
  product_id    TEXT NOT NULL,
  qty           REAL NOT NULL DEFAULT 0,
  updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE(warehouse_id, product_id)
);
CREATE INDEX IF NOT EXISTS idx_stock_wh ON stock(warehouse_id);

/* ===== 库存流水：入库 / 出库 / 调拨 / 盘点 ===== */
CREATE TABLE IF NOT EXISTS stock_moves (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  type          TEXT NOT NULL,                  -- in入库/out出库/transfer调拨/adjust盘点
  product_id    TEXT NOT NULL,
  qty           REAL NOT NULL DEFAULT 0,
  from_wh       INTEGER NOT NULL DEFAULT 0,     -- 0=外部（入库来源）
  to_wh         INTEGER NOT NULL DEFAULT 0,     -- 0=消耗（出库去向）
  ref_no        TEXT NOT NULL DEFAULT '',
  note          TEXT NOT NULL DEFAULT '',
  operator      TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_move_prod ON stock_moves(product_id, created_at);
`);

/* ---------- 向后兼容：为已存在的库补充新列 ---------- */
(function migrateCustomers() {
  try {
    const have = db.prepare('PRAGMA table_info(customers)').all().map((r) => r.name);
    const need = {
      gender: 'TEXT NOT NULL DEFAULT \'\'',
      birthday: 'TEXT NOT NULL DEFAULT \'\'',
      address: 'TEXT NOT NULL DEFAULT \'\'',
      tags: 'TEXT NOT NULL DEFAULT \'\'',
      wechat: 'TEXT NOT NULL DEFAULT \'\'',
      note: 'TEXT NOT NULL DEFAULT \'\'',
      card_count: 'INTEGER NOT NULL DEFAULT 0',
      join_time: 'TEXT NOT NULL DEFAULT \'\'',
      last_visit: 'TEXT NOT NULL DEFAULT \'\'',
      card_stats: 'TEXT NOT NULL DEFAULT \'\'',
    };
    for (const col of Object.keys(need)) {
      if (!have.includes(col)) db.exec(`ALTER TABLE customers ADD COLUMN ${col} ${need[col]}`);
    }
  } catch (e) {
    console.warn('[migrate] customers 迁移跳过:', e.message);
  }
})();

/* ---------- 向后兼容：订单新增「原价 / 优惠 / 用券」字段 ---------- */
(function migrateOrders() {
  try {
    const have = db.prepare('PRAGMA table_info(orders)').all().map((r) => r.name);
    const need = {
      original_amount: 'REAL NOT NULL DEFAULT 0',
      discount: 'REAL NOT NULL DEFAULT 0',
      coupon_id: 'INTEGER NOT NULL DEFAULT 0',
      coupon_name: "TEXT NOT NULL DEFAULT ''",
    };
    for (const col of Object.keys(need)) {
      if (!have.includes(col)) {
        db.exec(`ALTER TABLE orders ADD COLUMN ${col} ${need[col]}`);
        console.log('[migrate] orders 新增 ' + col + ' 列');
      }
    }
    // 历史订单原价 = 实付（没有优惠信息）
    db.exec('UPDATE orders SET original_amount=amount WHERE original_amount=0');
  } catch (e) {
    console.warn('[migrate] orders 迁移跳过:', e.message);
  }
})();

/* ---------- 商品图片：新增 image 列并从 products.js 回填（供小程序端展示） ---------- */
(function migrateProductImage() {
  try {
    const have = db.prepare('PRAGMA table_info(products)').all().map((r) => r.name);
    if (!have.includes('image')) {
      db.exec("ALTER TABLE products ADD COLUMN image TEXT NOT NULL DEFAULT ''");
      console.log('[migrate] products 新增 image 列');
    }
    const miss = db.prepare("SELECT COUNT(*) n FROM products WHERE IFNULL(image,'')=''").get();
    if (Number(miss.n) === 0) return;
    const file = path.join(__dirname, '..', '..', 'products.js');
    if (!fs.existsSync(file)) { console.log('[seed] 未找到 products.js，跳过商品图片回填'); return; }
    const sandbox = {};
    new Function('window', fs.readFileSync(file, 'utf8'))(sandbox);
    const list = sandbox.PRODUCTS || [];
    const upd = db.prepare("UPDATE products SET image=? WHERE id=? AND IFNULL(image,'')=''");
    let cnt = 0;
    for (const p of list) {
      if (!p.image) continue;
      try { cnt += upd.run(String(p.image), String(p.id)).changes; } catch (e) { /* 单条失败不影响整体 */ }
    }
    console.log('[init] 已回填商品图片 ' + cnt + ' 条（来源 products.js）');
  } catch (e) {
    console.warn('[migrate] products.image 跳过:', e.message);
  }
})();

/* ---------- 向后兼容：直播间新增「小程序拉流地址」 ---------- */
(function migrateLivePlayUrl() {
  try {
    const have = db.prepare('PRAGMA table_info(live_rooms)').all().map((r) => r.name);
    if (!have.includes('play_url_flv')) {
      db.exec("ALTER TABLE live_rooms ADD COLUMN play_url_flv TEXT NOT NULL DEFAULT ''");
      console.log('[migrate] live_rooms 新增 play_url_flv（小程序 live-player 拉流地址）');
    }
  } catch (e) {
    console.warn('[migrate] live_rooms 拉流地址迁移跳过:', e.message);
  }
})();

/* ---------- 向后兼容：订单退款 + 支付方式（Phase 1 财务闭环） ---------- */
(function migrateRefund() {
  try {
    const have = db.prepare('PRAGMA table_info(orders)').all().map((r) => r.name);
    const need = {
      pay_type: "TEXT NOT NULL DEFAULT 'wechat'",          // cash/wechat/balance
      refund_status: "TEXT NOT NULL DEFAULT 'none'",       // none/applied/approved/rejected
      refund_amount: 'REAL NOT NULL DEFAULT 0',
      refund_reason: "TEXT NOT NULL DEFAULT ''",
      refund_note: "TEXT NOT NULL DEFAULT ''",
      refund_time: "TEXT NOT NULL DEFAULT ''",
      refund_by: "TEXT NOT NULL DEFAULT ''",
    };
    for (const col of Object.keys(need)) {
      if (!have.includes(col)) {
        db.exec(`ALTER TABLE orders ADD COLUMN ${col} ${need[col]}`);
        console.log('[migrate] orders 新增 ' + col + ' 列');
      }
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_orders_refund ON orders(refund_status)');
  } catch (e) {
    console.warn('[migrate] orders 退款字段迁移跳过:', e.message);
  }
})();

/* ---------- 通用：幂等加列（表不存在则跳过） ---------- */
function localAugment(table, cols) {
  try {
    const have = db.prepare('PRAGMA table_info(' + table + ')').all().map((r) => r.name);
    if (!have.length) return;
    Object.keys(cols).forEach((col) => {
      if (!have.includes(col)) {
        db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + col + ' ' + cols[col]);
        console.log('[migrate] ' + table + ' 新增 ' + col + ' 列');
      }
    });
  } catch (e) {
    console.warn('[migrate] ' + table + ' 支付字段迁移跳过:', e.message);
  }
}

/* ---------- 向后兼容：支付流水字段（微信支付 / Mock 共用） ---------- */
(function migratePayColumns() {
  localAugment('orders', {
    paid_at: "TEXT NOT NULL DEFAULT ''",          // 支付成功时间
    transaction_id: "TEXT NOT NULL DEFAULT ''",   // 微信支付交易号（Mock 为 MOCK 前缀）
    prepay_id: "TEXT NOT NULL DEFAULT ''",        // 微信预支付会话标识
    pay_channel: "TEXT NOT NULL DEFAULT ''",      // wechat / mock / cash / balance
  });
  localAugment('prescriptions', {
    paid_at: "TEXT NOT NULL DEFAULT ''",
    transaction_id: "TEXT NOT NULL DEFAULT ''",
    prepay_id: "TEXT NOT NULL DEFAULT ''",
    pay_channel: "TEXT NOT NULL DEFAULT ''",
  });
})();

/* ==================================================================
 * 阶段一：员工登录与鉴权（幂等迁移）
 *  - staff 表升级为「员工账号表」：工种 job、登录名 login_name、口令哈希、角色映射
 *  - admins 表新增 staff_id / job：员工登录时自动建一条「影子系统账号」承接会话，
 *    这样 sessions 表的外键约束、resolveAdmin、RBAC 全部无需改动（零破坏）
 *  - 所有新列都有默认值；重复执行安全
 * 回滚脚本：server/migrations/20261101_employee_auth.down.sql
 * ================================================================== */
(function migrateEmployeeAuth() {
  localAugment('staff', {
    job: "TEXT NOT NULL DEFAULT 'doctor'",              // admin管理员 / doctor大夫 / pharmacy药房
    title: "TEXT NOT NULL DEFAULT ''",                   // 职务标签：开单 · 理疗师 / 正骨大夫 / 药房 …
    role_key: "TEXT NOT NULL DEFAULT 'admin'",           // 角色：boss/finance/doctor/nurse/cashier/therapist/pharmacist/supervisor/admin
    login_name: "TEXT NOT NULL DEFAULT ''",              // 登录名（工号），留空则用姓名
    pwd_hash: "TEXT NOT NULL DEFAULT ''",
    salt: "TEXT NOT NULL DEFAULT ''",
    admin_role: "TEXT NOT NULL DEFAULT 'operator'",      // 映射到 RBAC：admin/operator/pharmacy
    phone: "TEXT NOT NULL DEFAULT ''",
    enabled: "INTEGER NOT NULL DEFAULT 1",
    last_login_at: "TEXT NOT NULL DEFAULT ''",
  });
  localAugment('admins', {
    staff_id: "INTEGER NOT NULL DEFAULT 0",              // >0 表示这是员工影子账号
    job: "TEXT NOT NULL DEFAULT ''",
  });
  try {
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_login ON staff(login_name) WHERE login_name <> ''");
  } catch (e) { /* 索引已存在 */ }

  /* 给没有口令的老员工补上测试口令 123456（可用 ADMIN_DEFAULT_PASSWORD 覆盖） */
  try {
    const DEF_PWD = String(process.env.ADMIN_DEFAULT_PASSWORD || '123456');
    const crypto = require('node:crypto');
    const rows = db.prepare("SELECT id,name,COALESCE(role,'') AS old_role,job,login_name,pwd_hash FROM staff").all();
    for (const r of rows) {
      if (r.pwd_hash) continue;
      const job = r.job && r.job !== '' ? r.job : (r.old_role === 'pharmacy' ? 'pharmacy' : (r.old_role === 'admin' ? 'admin' : 'doctor'));
      const role = job === 'admin' ? 'admin' : (job === 'pharmacy' ? 'pharmacy' : 'operator');
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = crypto.scryptSync(DEF_PWD, salt, 64).toString('hex');
      const loginName = r.login_name || r.name;
      db.prepare("UPDATE staff SET job=?, admin_role=?, login_name=?, pwd_hash=?, salt=?, enabled=1 WHERE id=?")
        .run(job, role, loginName, hash, salt, r.id);
      console.log('[migrate] 员工「' + r.name + '」已设置登录名 ' + loginName + '（工种 ' + job + '）');
    }
    /* 保证三个工种都有可用账号（测试阶段） */
    const ensure = (name, job, loginName) => {
      const hit = db.prepare('SELECT id FROM staff WHERE name=?').get(name);
      if (hit) return;
      const role = job === 'admin' ? 'admin' : (job === 'pharmacy' ? 'pharmacy' : 'operator');
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = crypto.scryptSync(DEF_PWD, salt, 64).toString('hex');
      db.prepare('INSERT INTO staff (name,job,admin_role,login_name,pwd_hash,salt,enabled) VALUES (?,?,?,?,?,?,1)')
        .run(name, job, role, loginName, hash, salt);
      console.log('[init] 已创建员工账号：' + name + '（' + job + ' / ' + loginName + '）');
    };
    ensure('系统管理员', 'admin', 'admin');
    ensure('药房前台', 'pharmacy', 'yaofang');
  } catch (e) {
    console.warn('[migrate] 员工账号迁移跳过:', e.message);
  }
})();

/* ==================================================================
 * 阶段二：钱包流水（本金 / 赠额 / 余额变动全部留痕）
 *  - 只新增表，不动 customers 现有字段（balance 仍是总额，兼容旧代码）
 *  - 回滚：DROP TABLE wallet_txns（见 migrations/20261101_wallet.down.sql）
 * ================================================================== */
(function migrateWallet() {
  try {
    db.exec(`
CREATE TABLE IF NOT EXISTS wallet_txns (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  phone            TEXT NOT NULL DEFAULT '',
  type             TEXT NOT NULL DEFAULT 'consume',  -- recharge充值/consume消费/refund退款/adjust调整/migrate迁移校正
  amount           REAL NOT NULL DEFAULT 0,          -- 本次变动金额（正=入账，负=支出，adjust 为差额）
  principal_delta  REAL NOT NULL DEFAULT 0,          -- 本金变动（负数=扣减）
  gift_delta       REAL NOT NULL DEFAULT 0,          -- 赠额变动
  balance_after    REAL NOT NULL DEFAULT 0,          -- 变动后余额
  principal_after  REAL NOT NULL DEFAULT 0,
  gift_after       REAL NOT NULL DEFAULT 0,
  ref_type         TEXT NOT NULL DEFAULT '',         -- rx/card/order/manual
  ref_id           TEXT NOT NULL DEFAULT '',
  note             TEXT NOT NULL DEFAULT '',
  operator_id      INTEGER,                          -- 操作员工（null=系统）
  operator_name    TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_wallet_phone ON wallet_txns(phone, id);
CREATE INDEX IF NOT EXISTS idx_wallet_ref ON wallet_txns(ref_type, ref_id);
CREATE INDEX IF NOT EXISTS idx_wallet_created ON wallet_txns(created_at);
`);
    console.log('[migrate] wallet_txns 就绪（钱包流水）');
  } catch (e) {
    console.warn('[migrate] wallet_txns 创建失败:', e.message);
  }
})();

/* ---------- 向后兼容：处方新增「开单员工」+ 预置员工 ---------- */
(function migrateStaff() {
  try {
    const have = db.prepare('PRAGMA table_info(prescriptions)').all().map((r) => r.name);
    if (!have.includes('staff')) {
      db.prepare("ALTER TABLE prescriptions ADD COLUMN staff TEXT NOT NULL DEFAULT ''").run();
      console.log('[migrate] prescriptions 新增 staff（开单员工）列');
    }
    const cnt = db.prepare('SELECT COUNT(*) AS n FROM staff').get();
    if (!cnt || Number(cnt.n) === 0) {
      const names = ['刘佳', '高军', '王溦', '宋东华'];
      for (const nm of names) db.prepare('INSERT OR IGNORE INTO staff (name) VALUES (?)').run(nm);
      console.log('[init] 已预置开单员工：' + names.join('、'));
    }
  } catch (e) {
    console.warn('[migrate] staff 迁移跳过:', e.message);
  }
})();

/* ---------- 初始化仓库与库存 ---------- */
(function initWarehouses() {
  try {
    const n = db.prepare('SELECT COUNT(*) AS n FROM warehouses').get();
    if (!n || Number(n.n) === 0) {
      db.prepare("INSERT INTO warehouses (name,type,address) VALUES ('药房','pharmacy','中央药房')").run();
      db.prepare("INSERT INTO warehouses (name,type,address) VALUES ('总店','store','盈熠堂总店')").run();
      console.log('[init] 已创建默认仓库：药房 / 总店');
    }
    // 首次把商品库现有库存落到「总店」仓，之后以 stock 表为准
    const s = db.prepare('SELECT COUNT(*) AS n FROM stock').get();
    if (!s || Number(s.n) === 0) {
      const store = db.prepare("SELECT id FROM warehouses WHERE type='store' ORDER BY id LIMIT 1").get();
      if (store) {
        const info = db.prepare('INSERT INTO stock (warehouse_id,product_id,qty) SELECT ?, id, stock FROM products WHERE stock>0').run(store.id);
        console.log('[init] 已将商品现有库存(' + Number(info.changes || 0) + ' 条) 落库到总店仓');
      }
    }
  } catch (e) {
    console.warn('[init] 仓库/库存初始化跳过:', e.message);
  }
})();

/* ---------- 门店：按实际三家调整 ---------- */
(function migrateShops() {
  try {
    // 仅在名字还是默认值时改名，避免覆盖用户已自定义的名称
    db.prepare("UPDATE warehouses SET name='唐冶门诊', type='pharmacy' WHERE name='药房'").run();
    db.prepare("UPDATE warehouses SET name='汉峪光年理疗馆' WHERE name='总店'").run();
    const shops = [
      ['唐冶门诊', 'pharmacy', '唐冶门诊（药房）'],
      ['汉峪光年理疗馆', 'store', '汉峪光年'],
      ['欧亚大观理疗馆', 'store', '欧亚大观'],
    ];
    for (const s of shops) {
      const hit = db.prepare('SELECT id FROM warehouses WHERE name=?').get(s[0]);
      if (!hit) {
        db.prepare('INSERT INTO warehouses (name,type,address) VALUES (?,?,?)').run(s[0], s[1], s[2]);
        console.log('[init] 新增门店：' + s[0]);
      }
    }
    // 兜底：库里若既没有药房也没有门店，至少保证有一家可入库
    const n = db.prepare('SELECT COUNT(*) AS n FROM warehouses WHERE enabled=1').get();
    if (!n || Number(n.n) === 0) {
      db.prepare("INSERT INTO warehouses (name,type,address) VALUES ('唐冶门诊','pharmacy','唐冶门诊（药房）')").run();
    }
  } catch (e) {
    console.warn('[migrate] 门店调整跳过:', e.message);
  }
})();

/* ---------- 把 customers.js 里的会员卡导入 member_cards（仅首次，用于开卡/扣次） ---------- */
(function seedMemberCards() {
  try {
    const n = db.prepare('SELECT COUNT(*) AS n FROM member_cards').get();
    if (Number(n.n) > 0) return;
    const file = path.join(__dirname, '..', '..', 'customers.js');
    if (!fs.existsSync(file)) { console.log('[seed] 未找到 customers.js，跳过会员卡导入'); return; }
    const sandbox = {};
    new Function('window', fs.readFileSync(file, 'utf8'))(sandbox);
    const list = sandbox.CUSTOMERS || [];
    const ins = db.prepare(`INSERT INTO member_cards
      (member_phone,member_name,card_name,card_type,rights,total_times,remain_times,start_date,expire_date,status,note,created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
    let cnt = 0;
    for (const c of list) {
      for (const card of (c.cards || [])) {
        const exp = String(card.expire || '');
        const m = exp.match(/(\d{4}-\d{2}-\d{2})\D+(\d{4}-\d{2}-\d{2})/);
        const start = m ? m[1] : '';
        const end = m ? m[2] : '';
        const rights = (card.rights || []).map((r) => ({
          name: r.name || '', total: r.total != null ? Number(r.total) : Number(r.remain) || 0, remain: Number(r.remain) || 0
        }));
        const total = card.total != null ? Number(card.total)
          : (card.remain != null ? Number(card.remain) : rights.reduce((s, r) => s + (Number(r.total) || 0), 0));
        const remain = card.remain != null ? Number(card.remain)
          : rights.reduce((s, r) => s + (Number(r.remain) || 0), 0);
        const status = (end && new Date(end + 'T23:59:59') < new Date()) ? 'expired' : 'active';
        ins.run(String(c.phone || ''), c.name || '', card.name || '会员卡', card.type || '次卡',
          JSON.stringify(rights), total, remain, start, end, status, '由会员数据导入', 'import');
        cnt += 1;
      }
    }
    console.log('[init] 已导入会员卡 ' + cnt + ' 张（来源 customers.js）');
  } catch (e) {
    console.warn('[seed] 会员卡导入跳过:', e.message);
  }
})();

/* ==================================================================
 * 阶段四：服务日志（诊疗记录）—— 幂等迁移，可回滚
 *
 * 设计要点（不破坏任何旧表/旧接口）：
 *  - 旧 service_logs 是「服务日志模板」提交通道（模板+描述），保留原样不动；
 *    新的诊疗日志写进 service_records，两者互不影响。
 *  - 五个字段固定：主诉 / 现病史 / 既往病史 / 诊断 / 处方
 *  - 四大类固定：药茶 / 汤药 / 理疗 / 正骨
 *  - 自动记录登录员工（staff_id / staff_name / staff_job / admin_id），前端不可伪造
 *  - 上传后可改：每次修改把「修改前快照」写进 service_record_revisions，主表 version+1
 *  - 删除为软删除（deleted=1），医疗记录不留物理删除口子
 *  - customers.address2：第二地址，日志与下单可直接复用（仅加列，默认空）
 * 回滚：server/migrations/20261101_service_records.down.sql
 * ================================================================== */
(function migrateServiceRecords() {
  try {
    localAugment('customers', {
      address2: "TEXT NOT NULL DEFAULT ''",                 // 第二地址（可空）
    });
    db.exec(`CREATE TABLE IF NOT EXISTS service_records (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      record_no       TEXT NOT NULL DEFAULT '',
      member_phone    TEXT NOT NULL DEFAULT '',
      member_name     TEXT NOT NULL DEFAULT '',
      category        TEXT NOT NULL DEFAULT '汤药',   -- 药茶/汤药/理疗/正骨
      chief_complaint TEXT NOT NULL DEFAULT '',       -- 主诉
      present_illness TEXT NOT NULL DEFAULT '',       -- 现病史
      past_history    TEXT NOT NULL DEFAULT '',       -- 既往病史
      diagnosis       TEXT NOT NULL DEFAULT '',       -- 诊断
      prescription    TEXT NOT NULL DEFAULT '',       -- 处方
      note            TEXT NOT NULL DEFAULT '',       -- 备注
      address         TEXT NOT NULL DEFAULT '',       -- 地址一（选自会员档案或手填）
      address2        TEXT NOT NULL DEFAULT '',       -- 地址二（可空）
      images          TEXT NOT NULL DEFAULT '[]',     -- 图片（URL 数组 JSON）
      rx_id           INTEGER NOT NULL DEFAULT 0,     -- 关联处方（可空）
      staff_id        INTEGER NOT NULL DEFAULT 0,     -- 登录员工（staff.id）
      staff_name      TEXT NOT NULL DEFAULT '',
      staff_job       TEXT NOT NULL DEFAULT '',       -- doctor/pharmacy/admin
      admin_id        INTEGER NOT NULL DEFAULT 0,     -- 会话所属系统账号
      version         INTEGER NOT NULL DEFAULT 1,
      deleted         INTEGER NOT NULL DEFAULT 0,
      created_at      TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      updated_at      TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      updated_by_id   INTEGER NOT NULL DEFAULT 0,
      updated_by_name TEXT NOT NULL DEFAULT ''
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS service_record_revisions (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id   INTEGER NOT NULL,
      version     INTEGER NOT NULL DEFAULT 1,
      action      TEXT NOT NULL DEFAULT 'update',      -- update / delete / restore
      snapshot    TEXT NOT NULL DEFAULT '{}',          -- 修改前完整内容
      changed_by_id   INTEGER NOT NULL DEFAULT 0,
      changed_by_name TEXT NOT NULL DEFAULT '',
      created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    )`);
    db.exec('CREATE INDEX IF NOT EXISTS idx_sr_phone ON service_records(member_phone)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sr_staff ON service_records(staff_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sr_cat ON service_records(category)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sr_created ON service_records(created_at)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_srr_record ON service_record_revisions(record_id)');
  } catch (e) {
    console.warn('[migrate] 服务日志迁移跳过:', e.message);
  }
})();

/* ==================================================================
 * 阶段五：门店收银与档案管理（2026-11-02）
 *
 *  - customers：软删除（deleted）、年龄（age）、省市区（province/city/district）
 *  - prescriptions：副数（packs）、用券信息（coupon_id/coupon_name）、积分抵扣（points_used）
 *  - orders：单据类型（order_type）、销售/技师（sale_staff/tech_staff）、会员名、备注、积分
 *  - 新表 order_items：一张单可以挂多个项目（产品/服务/卡项/处方）
 *  - 新表 card_txns：卡项流水（开卡/扣次/改次数/改有效期/作废），每次变动留痕
 * 全部加列都有默认值，重复执行安全。
 * 回滚：server/migrations/20261102_shop_v2.down.sql
 * ================================================================== */
(function migrateShopV2() {
  try {
    localAugment('sessions', {
      role: "TEXT NOT NULL DEFAULT ''",               // 本次登录时选择的角色（空则回退员工档案角色）
    });
    localAugment('customers', {
      deleted: "INTEGER NOT NULL DEFAULT 0",          // 软删除：1 表示已删除（保留历史记录可追溯）
      age: "INTEGER NOT NULL DEFAULT 0",
      province: "TEXT NOT NULL DEFAULT ''",
      city: "TEXT NOT NULL DEFAULT ''",
      district: "TEXT NOT NULL DEFAULT ''",
    });
    localAugment('prescriptions', {
      order_store_id: "INTEGER NOT NULL DEFAULT 0",   // 下单门店（收银门店）
      order_store_name: "TEXT NOT NULL DEFAULT ''",
      packs: "INTEGER NOT NULL DEFAULT 1",            // 副数（剂数）
      coupon_id: "INTEGER NOT NULL DEFAULT 0",        // 使用的会员券 id（member_coupons.id）
      coupon_name: "TEXT NOT NULL DEFAULT ''",
      points_used: "INTEGER NOT NULL DEFAULT 0",      // 积分抵扣的积分数
      pay_channel: "TEXT NOT NULL DEFAULT ''",
    });
    localAugment('orders', {
      order_type: "TEXT NOT NULL DEFAULT 'mall'",     // mall 商城 / meal 点餐 / card 开卡 / recharge 充值 / quick 快捷收款 / card_deduct 扣卡 / balance_deduct 扣余额 / rx 处方
      sale_staff: "TEXT NOT NULL DEFAULT ''",         // 销售
      tech_staff: "TEXT NOT NULL DEFAULT ''",         // 技师
      member_name: "TEXT NOT NULL DEFAULT ''",
      note: "TEXT NOT NULL DEFAULT ''",
      points_used: "INTEGER NOT NULL DEFAULT 0",
      operator_name: "TEXT NOT NULL DEFAULT ''",
    });

    db.exec(`CREATE TABLE IF NOT EXISTS order_items (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id   INTEGER NOT NULL,
      item_type  TEXT NOT NULL DEFAULT 'product',   -- product 产品 / service 服务 / card 卡项 / rx 处方 / other
      item_id    TEXT NOT NULL DEFAULT '',          -- 商品 id / 卡种 id / 处方 id
      name       TEXT NOT NULL DEFAULT '',
      spec       TEXT NOT NULL DEFAULT '',          -- 规格
      qty        REAL NOT NULL DEFAULT 1,
      price      REAL NOT NULL DEFAULT 0,           -- 原单价
      amount     REAL NOT NULL DEFAULT 0,           -- 实收金额（可改价）
      note       TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS card_txns (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id       INTEGER NOT NULL,
      member_phone  TEXT NOT NULL DEFAULT '',
      card_name     TEXT NOT NULL DEFAULT '',
      type          TEXT NOT NULL DEFAULT 'open',    -- open 开卡 / deduct 扣次 / adjust 改次数 / expire 改有效期 / cancel 作废 / edit 改卡信息
      delta_times   REAL NOT NULL DEFAULT 0,         -- 次数变化（负数为扣）
      remain_after  REAL NOT NULL DEFAULT 0,
      expire_before TEXT NOT NULL DEFAULT '',
      expire_after  TEXT NOT NULL DEFAULT '',
      amount        REAL NOT NULL DEFAULT 0,
      note          TEXT NOT NULL DEFAULT '',
      operator_id   INTEGER NOT NULL DEFAULT 0,
      operator_name TEXT NOT NULL DEFAULT '',
      created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    )`);
    db.exec('CREATE INDEX IF NOT EXISTS idx_oi_order ON order_items(order_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_ct_card ON card_txns(card_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_ct_phone ON card_txns(member_phone)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_mc_phone ON member_cards(member_phone)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_cust_deleted ON customers(deleted)');
  } catch (e) {
    console.warn('[migrate] 门店收银迁移跳过:', e.message);
  }
})();

/* ==================================================================
 * 阶段六：开单处方扩展 + 商品成本/多规格 + 卡项内容（2026-11-08）
 *  - prescriptions：处方类别（药茶/汤药/经方/理疗）、是否代煎、关联服务、技师、销售
 *  - products：成本价、有效期天数、多规格 JSON
 *  - card_items：卡项内容 JSON（服务次数 + 产品数量 + 各自绩效）、有效期起止
 * 幂等，可重复执行。
 * ================================================================== */
(function migrateRxProductCard() {
  try {
    localAugment('prescriptions', {
      category: "TEXT NOT NULL DEFAULT '汤药'",
      decoct: "INTEGER NOT NULL DEFAULT 0",
      service_name: "TEXT NOT NULL DEFAULT ''",
      tech_staff: "TEXT NOT NULL DEFAULT ''",
      sale_staff: "TEXT NOT NULL DEFAULT ''",
    });
    localAugment('products', {
      cost: "REAL NOT NULL DEFAULT 0",
      valid_days: "INTEGER NOT NULL DEFAULT 0",
      spec_list: "TEXT NOT NULL DEFAULT ''",
    });
    localAugment('card_items', {
      contents: "TEXT NOT NULL DEFAULT ''",
      valid_start: "TEXT NOT NULL DEFAULT ''",
      valid_end: "TEXT NOT NULL DEFAULT ''",
    });
  } catch (e) {
    console.warn('[migrate] 阶段六迁移跳过:', e.message);
  }
})();

/* ==================================================================
 * 阶段七（2026-11-09）：券起止日期 / 出入库效期 / 赠品 / 分类 / 提成规则 / 绩效
 * 幂等，可重复执行。
 * ================================================================== */
(function migrateShopV3() {
  try {
    localAugment('coupons', {
      valid_start: "TEXT NOT NULL DEFAULT ''",
      valid_end: "TEXT NOT NULL DEFAULT ''",
    });
    localAugment('stock_moves', {
      expire_date: "TEXT NOT NULL DEFAULT ''",
      batch_no: "TEXT NOT NULL DEFAULT ''",
      mfg_date: "TEXT NOT NULL DEFAULT ''",     // 生产日期（同产品不同批次效期分开记）
    });
    localAugment('prescriptions', {
      address: "TEXT NOT NULL DEFAULT ''",
      unit: "TEXT NOT NULL DEFAULT ''",
      doctor: "TEXT NOT NULL DEFAULT ''",
    });
    /* 订单表 product_id 有外键且 NOT NULL：没有具体商品时用统一的「其他收费项目」占位，
       不能再随便拿第一个商品顶替（那会让所有订单显示成「阿胶糕」） */
    db.exec("INSERT OR IGNORE INTO products (id,name,price,market_price,cat,specs,stock,sold,on_sale) " +
      "VALUES ('__other__','其他收费项目',0,0,'其他','',0,0,0)");
    localAugment('prescriptions', {
      store_id: "INTEGER NOT NULL DEFAULT 0",
      store_name: "TEXT NOT NULL DEFAULT ''",
    });
    localAugment('products', { unit: "TEXT NOT NULL DEFAULT ''", service_flag: "INTEGER NOT NULL DEFAULT 0" });
    db.exec(`
      CREATE TABLE IF NOT EXISTS member_levels (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        sort INTEGER NOT NULL DEFAULT 0,
        min_balance REAL NOT NULL DEFAULT 0,
        discount REAL NOT NULL DEFAULT 100,
        note TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS categories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL, parent_id INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL DEFAULT 'product', sort INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );
      CREATE TABLE IF NOT EXISTS gifts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL, spec TEXT NOT NULL DEFAULT '', unit TEXT NOT NULL DEFAULT '份',
        note TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );
      CREATE TABLE IF NOT EXISTS gift_stock (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        gift_id INTEGER NOT NULL, warehouse_id INTEGER NOT NULL DEFAULT 0,
        qty INTEGER NOT NULL DEFAULT 0, expire_date TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );
      CREATE TABLE IF NOT EXISTS gift_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        gift_id INTEGER NOT NULL, gift_name TEXT NOT NULL DEFAULT '',
        member_phone TEXT NOT NULL DEFAULT '', member_name TEXT NOT NULL DEFAULT '',
        qty INTEGER NOT NULL DEFAULT 1, way TEXT NOT NULL DEFAULT 'pickup',
        status TEXT NOT NULL DEFAULT 'pending',   -- pending 待领取 / received 已领取
        ref_order TEXT NOT NULL DEFAULT '', batch_no TEXT NOT NULL DEFAULT '',
        warehouse_id INTEGER NOT NULL DEFAULT 0,
        note TEXT NOT NULL DEFAULT '', operator TEXT NOT NULL DEFAULT '',
        issued_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        received_at TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS commission_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        staff_name TEXT NOT NULL DEFAULT '', role_key TEXT NOT NULL DEFAULT '',
        item_kind TEXT NOT NULL DEFAULT 'all',   -- all / product / service / card / rx
        item_name TEXT NOT NULL DEFAULT '',
        basis TEXT NOT NULL DEFAULT 'percent',   -- percent 按金额% / per_piece 按件 / fixed 固定额
        value REAL NOT NULL DEFAULT 0,
        kind TEXT NOT NULL DEFAULT 'sale',       -- sale 销售提成 / service 服务绩效
        note TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );
      CREATE TABLE IF NOT EXISTS perf_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_no TEXT NOT NULL DEFAULT '', order_id INTEGER NOT NULL DEFAULT 0,
        staff_name TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'sale',
        item_name TEXT NOT NULL DEFAULT '', item_kind TEXT NOT NULL DEFAULT '',
        qty INTEGER NOT NULL DEFAULT 1, amount REAL NOT NULL DEFAULT 0,
        commission REAL NOT NULL DEFAULT 0, rule_id INTEGER NOT NULL DEFAULT 0,
        basis TEXT NOT NULL DEFAULT 'percent', rate REAL NOT NULL DEFAULT 0,
        month TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );
      CREATE INDEX IF NOT EXISTS idx_gift_member ON gift_records(member_phone);
      CREATE INDEX IF NOT EXISTS idx_perf_order ON perf_records(order_no);
      CREATE INDEX IF NOT EXISTS idx_perf_month ON perf_records(month);
      CREATE INDEX IF NOT EXISTS idx_cat_kind ON categories(kind);
    `);
  } catch (e) {
    console.warn('[migrate] 阶段七迁移跳过:', e.message);
  }
})();

/* ==================================================================
 * 阶段八（2026-11-21）：处方关联订单 + 确认出货后扣款
 *  - 收款只建单/记账（订单已付），钱和卡次等「确认出货」才真正扣
 *  - 门店出货由门店确认、药房出货由药房确认
 * ================================================================== */
(function migrateRxFulfill() {
  try {
    localAugment('prescriptions', {
      order_no: "TEXT NOT NULL DEFAULT ''",          // 关联收款订单号（收银收款成功后写入）
      order_id: "INTEGER NOT NULL DEFAULT 0",
      fulfill_by: "TEXT NOT NULL DEFAULT ''",        // store 门店自提 / pharmacy 药房发货
      fulfill_status: "TEXT NOT NULL DEFAULT 'unpaid'", // unpaid 待收款 / pending 待出货 / fulfilled 已出货扣款
      settle_type: "TEXT NOT NULL DEFAULT ''",       // card 扣卡 / balance 扣余额 / cash / wechat / none
      settle_card_id: "INTEGER NOT NULL DEFAULT 0",
      settle_times: "INTEGER NOT NULL DEFAULT 0",
      fulfill_at: "TEXT NOT NULL DEFAULT ''",
      fulfill_operator: "TEXT NOT NULL DEFAULT ''",   // 确认出货的操作人
    });
  } catch (e) {
    console.warn('[migrate] 阶段八迁移跳过:', e.message);
  }
})();

/* ==================================================================
 * 阶段九（2026-11-22）：服务目录归位 + 分类三级
 *  - 以前「艾灸 / 火灸 / 保健课」被当成服务分类，其实这些分类下面是艾柱、艾灸桶、
 *    辟谷课之类的商品，导致「新增卡项」里服务明细混商品、产品明细少商品。
 *    现在服务只认 service_flag=1，这里把门店确认过的 7 个单次服务补进服务目录。
 *  - 服务种类单独一套分类（kind='service'），名称不与商品分类重名，避免再混。
 *  - 只在缺失时插入，不动已有数据。
 * ================================================================== */
(function migrateServiceCatalog() {
  try {
    const svcCats = ['健康咨询', '艾灸理疗', '火灸理疗', '刮痧', '敷贴', '体态调整'];
    const catIdOf = {};
    svcCats.forEach((name, i) => {
      const row = db.prepare("SELECT id FROM categories WHERE kind='service' AND name=?").get(name);
      if (row) { catIdOf[name] = row.id; return; }
      const info = db.prepare("INSERT INTO categories (name,parent_id,kind,sort) VALUES (?,?,?,?)")
        .run(name, 0, 'service', (i + 1) * 10);
      catIdOf[name] = Number(info.lastInsertRowid);
    });
    db.prepare("CREATE INDEX IF NOT EXISTS idx_cat_kind ON categories(kind)").run();

    /* 门店现有系统里的 7 个单次服务项目（价格先留 0，在「服务管理」里补） */
    const services = [
      ['健康咨询', '健康咨询'], ['三伏贴', '敷贴'], ['耳部刮痧', '刮痧'],
      ['火灸卡单次服务', '火灸理疗'], ['体态调整', '体态调整'],
      ['艾灸卡单次服务费', '艾灸理疗'], ['贴耳穴', '敷贴'],
    ];
    services.forEach(([name, cat], i) => {
      const has = db.prepare("SELECT id FROM products WHERE name=? AND COALESCE(service_flag,0)=1").get(name);
      if (has) return;
      db.prepare(`INSERT INTO products (id,name,price,market_price,cat,specs,stock,sold,on_sale,unit,service_flag)
                  VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run('SVC' + (i + 1), name, 0, 0, cat, '', 0, 0, 1, '次', 1);
    });
  } catch (e) {
    console.warn('[migrate] 阶段九迁移跳过:', e.message);
  }
})();

/* ==================================================================
 * 阶段十（2026-11-23）：原价留痕 + 会员灰/黑名单
 *  - order_items.orig_price：收银台「改价/权益」直接改的是单价，以前改完原价就丢了，
 *    订单里原价和实收永远相等（149 的商品 9 折收款后显示「原价 134.1」）。
 *    加一列记住改价前的单价，订单原价 = Σ(orig_price × 数量)，优惠 = 原价 − 实收。
 *  - customers.member_tag / tag_reason / tag_at：
 *    gray（灰名单，有过退卡记录，不再参与活动）/ black（黑名单，只保留历史处方，不再接待）。
 * ================================================================== */
(function migratePriceTraceAndMemberTag() {
  const addCol = (table, col, ddl) => {
    try {
      const cols = db.prepare('PRAGMA table_info(' + table + ')').all();
      if (!cols.some((c) => c.name === col)) db.prepare('ALTER TABLE ' + table + ' ADD COLUMN ' + col + ' ' + ddl).run();
    } catch (e) {
      console.warn('[migrate] ' + table + '.' + col + ' 跳过:', e.message);
    }
  };
  addCol('order_items', 'orig_price', 'REAL');
  addCol('customers', 'member_tag', "TEXT DEFAULT ''");
  addCol('customers', 'tag_reason', "TEXT DEFAULT ''");
  addCol('customers', 'tag_at', 'TEXT');
  try { db.prepare('CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at)').run(); } catch (e) { }
  try { db.prepare('CREATE INDEX IF NOT EXISTS idx_oi_order ON order_items(order_id)').run(); } catch (e) { }
})();

/* ==================================================================
 * 阶段十一（2026-11-23）：分类表补齐
 *  - 现象：产品/服务「新建/编辑」里的分类下拉是空的，或编辑时分类显示空白。
 *    原因不是前端，是 categories 表只有阶段九插入的 6 个服务种类，
 *    商品实际在用的 20 多个分类（丸类/膏方/经汤类/食药同源…）根本没登记，
 *    kind='product' 一条都没有，且个别服务用了「艾灸」这种分类表里没有的名字。
 *  - 做法：把 products.cat 里出现的分类全部回填进 categories，
 *    某分类下全是 service_flag=1 的记为服务种类，否则记为商品分类。
 *    已存在的同名分类不动（保留原有 kind / 排序）。
 * ================================================================== */
(function migrateCategoryBackfill() {
  try {
    const cats = db.prepare(`SELECT cat,
        COUNT(*) AS n,
        SUM(CASE WHEN COALESCE(service_flag,0)=1 THEN 1 ELSE 0 END) AS svc
      FROM products WHERE COALESCE(cat,'')<>'' GROUP BY cat`).all();
    const exists = new Set(db.prepare('SELECT name FROM categories').all().map((r) => String(r.name)));
    let sortP = 100, sortS = 100, added = 0;
    cats.forEach((c) => {
      const name = String(c.cat || '').trim();
      if (!name || exists.has(name)) return;
      const isSvc = Number(c.svc) > 0 && Number(c.svc) === Number(c.n);
      const sort = isSvc ? (sortS += 10) : (sortP += 10);
      db.prepare('INSERT INTO categories (name,parent_id,kind,sort) VALUES (?,?,?,?)')
        .run(name, 0, isSvc ? 'service' : 'product', sort);
      exists.add(name);
      added += 1;
    });
    if (added) console.log('[migrate] 分类表补齐 ' + added + ' 个（来源：商品/服务实际分类）');
    db.prepare('CREATE INDEX IF NOT EXISTS idx_cat_kind ON categories(kind)').run();
  } catch (e) {
    console.warn('[migrate] 阶段十一迁移跳过:', e.message);
  }
  /* 1123-2：历史「服务绩效」规则里 item_kind 是 all/产品的，会把产品销售额算成服务绩效，
     统一改成 service（只影响服务绩效规则，销售提成规则不动）。 */
  try {
    const info = db.prepare("UPDATE commission_rules SET item_kind='service' WHERE kind='service' AND COALESCE(item_kind,'all')<>'service'").run();
    if (info.changes) console.log('[migrate] 修正服务绩效规则 ' + info.changes + ' 条（项目种类→服务）');
  } catch (e) {
    console.warn('[migrate] 服务绩效规则修正跳过:', e.message);
  }
})();

/* ---------- 通用查询辅助 ---------- */
function all(sql, params = []) {
  return db.prepare(sql).all(...params).map(rowToObj);
}
function get(sql, params = []) {
  const r = db.prepare(sql).get(...params);
  return r ? rowToObj(r) : null;
}
function run(sql, params = []) {
  const info = db.prepare(sql).run(...params);
  return info;
}
function rowToObj(row) {
  // node:sqlite 返回 Row 对象，展开为普通对象
  const o = {};
  for (const k of Object.keys(row)) o[k] = row[k];
  return o;
}

module.exports = { db, all, get, run, DB_FILE };
