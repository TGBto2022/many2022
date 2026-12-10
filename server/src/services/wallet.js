/**
 * 会员钱包：本金 / 赠额 / 余额 + 流水（阶段二）
 *
 * 核心规则（按业务要求）：
 *  1) 余额 = 本金 + 赠额（balance 是冗余总额，始终由 principal/gift 同步算出）
 *  2) 扣款顺序：先扣本金，本金不足再扣赠额
 *  3) 每一次余额变动都必须写一条 wallet_txns 流水
 *  4) 扣款与写流水在**同一个数据库事务**里：流水写失败或任何一步异常 → 整体回滚，
 *     绝不允许出现「钱扣了没流水」或「本金扣了赠额没扣干净」的脏数据
 *
 * 事务实现：node:sqlite 的 db.exec('BEGIN IMMEDIATE' / 'COMMIT' / 'ROLLBACK')
 */
'use strict';
const { db, get, run, all } = require('../db');

const EPS = 0.005;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

class WalletError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'WalletError';
    this.status = status || 400;
  }
}

let _inTxn = false;
/** 在一个事务里执行；支持嵌套（内层复用外层事务） */
function tx(fn) {
  if (_inTxn) return fn();
  db.exec('BEGIN IMMEDIATE');
  _inTxn = true;
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (x) { /* 已回滚 */ }
    throw e;
  } finally {
    _inTxn = false;
  }
}

function snapshot(phone) {
  const c = get('SELECT phone,name,balance,principal,gift,points FROM customers WHERE phone=?', [String(phone || '')]);
  if (!c) return null;
  return {
    phone: c.phone, name: c.name || '',
    balance: r2(c.balance), principal: r2(c.principal), gift: r2(c.gift), points: Number(c.points) || 0,
  };
}

function writeTxn(o) {
  const info = run(`INSERT INTO wallet_txns
    (phone,type,amount,principal_delta,gift_delta,balance_after,principal_after,gift_after,
     ref_type,ref_id,note,operator_id,operator_name,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now','localtime'))`,
    [o.phone, o.type, r2(o.amount), r2(o.principalDelta), r2(o.giftDelta),
      r2(o.balanceAfter), r2(o.principalAfter), r2(o.giftAfter),
      String(o.refType || ''), String(o.refId == null ? '' : o.refId),
      String(o.note || ''), o.operatorId == null ? null : Number(o.operatorId), String(o.operatorName || '')]);
  return Number(info.lastInsertRowid);
}

/** 落库：以 principal/gift 为准重算 balance */
function save(phone, principal, gift) {
  const p = r2(principal), g = r2(gift), b = r2(p + g);
  run("UPDATE customers SET principal=?, gift=?, balance=?, updated_at=datetime('now','localtime') WHERE phone=?",
    [p, g, b, phone]);
  return { principal: p, gift: g, balance: b };
}

/**
 * 扣款：先本金，后赠额；不足则整笔拒绝
 * @param {string} phone
 * @param {number} amount 正整数金额
 * @param {object} opts  {refType, refId, note, operator:{id,name}, type}
 */
function deduct(phone, amount, opts) {
  const o = opts || {};
  const amt = r2(amount);
  if (!(amt > 0)) throw new WalletError('扣款金额必须大于 0', 400);

  return tx(() => {
    const c = snapshot(phone);
    if (!c) throw new WalletError('会员不存在：' + phone, 404);
    if (r2(c.balance + EPS) < amt) {
      throw new WalletError('余额不足（可用 ¥' + c.balance.toFixed(2) + '：本金 ¥' + c.principal.toFixed(2) + ' + 赠额 ¥' + c.gift.toFixed(2) + '）', 400);
    }
    let left = amt;
    const useP = r2(Math.min(c.principal, left));
    left = r2(left - useP);
    const useG = r2(Math.min(c.gift, left));
    left = r2(left - useG);
    if (left > EPS) throw new WalletError('余额不足（本金与赠额合计不足 ¥' + amt.toFixed(2) + '）', 400);

    const after = save(phone, c.principal - useP, c.gift - useG);
    const txnId = writeTxn({
      phone,
      type: o.type || 'consume',
      amount: amt,
      principalDelta: -useP,
      giftDelta: -useG,
      balanceAfter: after.balance,
      principalAfter: after.principal,
      giftAfter: after.gift,
      refType: o.refType, refId: o.refId, note: o.note,
      operatorId: o.operator && o.operator.id, operatorName: o.operator && (o.operator.name || o.operator.username),
    });
    return {
      ok: true, txnId, amount: amt, usedPrincipal: useP, usedGift: useG,
      before: { principal: c.principal, gift: c.gift, balance: c.balance },
      after, order: useP > 0 ? (useG > 0 ? '本金+赠额' : '本金') : '赠额',
    };
  });
}

/**
 * 入账（充值 / 退款回冲 / 赠送）
 * @param {object} o {principal, gift, type, refType, refId, note, operator}
 */
function credit(phone, o) {
  const opt = o || {};
  const p = r2(opt.principal), g = r2(opt.gift);
  if (p < 0 || g < 0) throw new WalletError('入账金额不能为负', 400);
  if (p + g <= 0) throw new WalletError('入账金额必须大于 0', 400);

  return tx(() => {
    const c = snapshot(phone);
    if (!c) throw new WalletError('会员不存在：' + phone, 404);
    const after = save(phone, c.principal + p, c.gift + g);
    const txnId = writeTxn({
      phone, type: opt.type || 'recharge', amount: r2(p + g),
      principalDelta: p, giftDelta: g,
      balanceAfter: after.balance, principalAfter: after.principal, giftAfter: after.gift,
      refType: opt.refType, refId: opt.refId, note: opt.note,
      operatorId: opt.operator && opt.operator.id, operatorName: opt.operator && (opt.operator.name || opt.operator.username),
    });
    return { ok: true, txnId, principal: p, gift: g, before: c, after };
  });
}

/** 直接设定本金/赠额（管理端纠错用），同样写流水 */
function adjustSet(phone, o) {
  const opt = o || {};
  const p = r2(opt.principal), g = r2(opt.gift);
  if (p < 0 || g < 0) throw new WalletError('本金/赠额不能为负', 400);

  return tx(() => {
    const c = snapshot(phone);
    if (!c) throw new WalletError('会员不存在：' + phone, 404);
    const after = save(phone, p, g);
    const txnId = writeTxn({
      phone, type: opt.type || 'adjust', amount: r2(after.balance - c.balance),
      principalDelta: r2(p - c.principal), giftDelta: r2(g - c.gift),
      balanceAfter: after.balance, principalAfter: after.principal, giftAfter: after.gift,
      refType: opt.refType, refId: opt.refId, note: opt.note || '管理端调整',
      operatorId: opt.operator && opt.operator.id, operatorName: opt.operator && (opt.operator.name || opt.operator.username),
    });
    return { ok: true, txnId, before: c, after };
  });
}

function listTxns(phone, limit) {
  const n = Math.min(500, Math.max(1, Number(limit) || 50));
  return all(`SELECT id,phone,type,amount,principal_delta,gift_delta,balance_after,principal_after,gift_after,
                     ref_type,ref_id,note,operator_name,created_at
              FROM wallet_txns WHERE phone=? ORDER BY id DESC LIMIT ?`, [String(phone || ''), n]);
}

function summary(phone, limit) {
  const c = snapshot(phone);
  if (!c) return null;
  return Object.assign({}, c, { txns: listTxns(phone, limit || 20) });
}

/** 校验并修复「balance ≠ principal+gift」，修复过程写 migrate 流水（幂等） */
function reconcile() {
  const rows = all(`SELECT phone,name,balance,principal,gift FROM customers
                    WHERE ABS(IFNULL(balance,0) - (IFNULL(principal,0)+IFNULL(gift,0))) > 0.004`);
  const fixed = [];
  rows.forEach((r) => {
    const b = r2(r.balance), p = r2(r.principal), g = r2(r.gift), sum = r2(p + g);
    let np = p, ng = g;
    if (sum <= 0) { np = b; ng = 0; }
    else if (b >= sum) { ng = r2(b - p); if (ng < 0) { np = b; ng = 0; } }
    else { if (g <= b + EPS) { np = r2(b - g); } else { np = b; ng = 0; } }
    try {
      tx(() => {
        const after = save(r.phone, np, ng);
        writeTxn({
          phone: r.phone, type: 'migrate', amount: r2(after.balance - b),
          principalDelta: r2(np - p), giftDelta: r2(ng - g),
          balanceAfter: after.balance, principalAfter: after.principal, giftAfter: after.gift,
          note: '历史数据校正：原 balance=' + b + '，原本金 ' + p + ' / 赠额 ' + g,
          operatorName: 'system',
        });
      });
      fixed.push({ phone: r.phone, name: r.name, before: { balance: b, principal: p, gift: g }, after: { balance: r2(np + ng), principal: np, gift: ng } });
    } catch (e) {
      console.warn('[wallet] 校正失败 ' + r.phone + '：' + e.message);
    }
  });
  return fixed;
}

module.exports = { WalletError, tx, snapshot, save, deduct, credit, adjustSet, listTxns, summary, reconcile, r2 };
