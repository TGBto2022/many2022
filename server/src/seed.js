/**
 * 播种：把现有前端静态数据（products.js / customers.js）灌进 SQLite。
 * 目的是保证【直播商品】与【现有商品】同源——直播只存 product_id 外键。
 *
 * 用法：npm run seed     （幂等，重复执行为 upsert）
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { db, run, all } = require('./db');

const ROOT = path.join(__dirname, '..', '..');

/** 以最小沙箱执行前端数据文件，取出 window.XXX */
function loadJsData(file, key) {
  const full = path.join(ROOT, file);
  if (!fs.existsSync(full)) { console.warn('  跳过（文件不存在）:', file); return []; }
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(full, 'utf8'), sandbox, { filename: file });
  return sandbox.window[key] || [];
}

function upsertProduct(p) {
  run(`INSERT INTO products (id,name,price,market_price,cat,specs,stock,sold,on_sale,updated_at)
       VALUES (?,?,?,?,?,?,?,?,1,datetime('now','localtime'))
       ON CONFLICT(id) DO UPDATE SET
         name=excluded.name, price=excluded.price, market_price=excluded.market_price,
         cat=excluded.cat, specs=excluded.specs, stock=excluded.stock, sold=excluded.sold,
         updated_at=datetime('now','localtime')`,
    [String(p.id), p.name || '', Number(p.price) || 0, Number(p.marketPrice) || 0,
     p.cat || '', p.specs || '', Number(p.stock) || 0, Number(p.sold) || 0]);
}
function upsertCustomer(c) {
  const cardStats = c.cardStats || {};
  const cards = c.cards || [];
  run(`INSERT INTO customers
       (phone,card_no,name,level,gender,birthday,address,tags,wechat,note,balance,principal,gift,points,card_count,join_time,last_visit,card_stats,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now','localtime'))
       ON CONFLICT(phone) DO UPDATE SET
         card_no=excluded.card_no, name=excluded.name, level=excluded.level,
         gender=excluded.gender, birthday=excluded.birthday, address=excluded.address,
         tags=excluded.tags, wechat=excluded.wechat, note=excluded.note,
         balance=excluded.balance, principal=excluded.principal, gift=excluded.gift,
         points=excluded.points, card_count=excluded.card_count, join_time=excluded.join_time,
         last_visit=excluded.last_visit, card_stats=excluded.card_stats, updated_at=datetime('now','localtime')`,
    [String(c.phone || ''), String(c.id || ''), c.name || '', c.level || '',
     c.gender || '', c.birthday || '', c.address || '', c.tags || '', c.wechat || '', c.note || '',
     Number(c.balance) || 0, Number(c.principal) || 0, Number(c.gift) || 0, Number(c.points) || 0,
     Number(c.cardCount) || 0, c.joinTime || '', c.lastVisit || '', JSON.stringify({ cardStats, cards })]);
}

function main() {
  console.log('== 盈熠堂数据播种 ==');
  const products = loadJsData('products.js', 'PRODUCTS');
  const ups = db.prepare ? null : null;
  products.forEach(upsertProduct);
  console.log('  商品 products  :', products.length);

  const customers = loadJsData('customers.js', 'CUSTOMERS');
  customers.forEach(upsertCustomer);
  console.log('  会员 customers :', customers.length);

  // 无超管则创建默认账号
  const adminCount = (all('SELECT COUNT(*) AS n FROM admins')[0] || {}).n || 0;
  if (adminCount === 0) {
    const { hashPassword } = require('./auth');
    const { hash, salt } = hashPassword(process.env.YYT_INIT_PWD || 'yyt@2026');
    run(`INSERT INTO admins (username,pwd_hash,salt,name,role,status) VALUES (?,?,?,?,?,?)`,
      ['admin', hash, salt, '超级管理员', 'admin', 'active']);
    console.log('  已创建默认超级管理员 admin / 密码 ' + (process.env.YYT_INIT_PWD || 'yyt@2026') + '（请首次登录后立即修改）');
  } else {
    console.log('  管理员已存在', adminCount, '个，跳过创建');
  }
  console.log('完成。数据库:', require('./db').DB_FILE);
}
main();
