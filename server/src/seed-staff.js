/**
 * 员工划分初始化（幂等，可重复执行）
 *
 * 当前要求：只做员工划分，不做权限隔离 —— 工种只是「身份标签」，
 * 谁登录都能用全部功能（服务日志 / 开单都会记真实姓名 + 工种）。
 * 权限隔离由 ROLE_ISOLATION 开关控制，后期在 server/.env 里设 ROLE_ISOLATION=on 再重启即可。
 *
 * 用法（server 目录下）：
 *   node src/seed-staff.js --dry    # 只看会改什么
 *   node src/seed-staff.js          # 执行
 *
 * 已存在同名员工 → 只纠正工种 / 职务 / 启用状态，**不动密码**；
 * 不存在 → 新建，初始密码取 ADMIN_DEFAULT_PASSWORD，默认 123456。
 */
'use strict';
const { get, run, all } = require('./db');
const Auth = require('./auth');

const DRY = process.argv.includes('--dry');
const PWD = String(process.env.ADMIN_DEFAULT_PASSWORD || '123456');

/** 员工名单：job 只能是 admin / doctor / pharmacy；title 是职务标签，随便写 */
/** 员工名单：job 只能是 admin / doctor / pharmacy；title 是职务标签；
 *  role 是权限角色（boss/finance/doctor/nurse/cashier/therapist/pharmacist/supervisor/admin）
 *  当前阶段：全部先给 admin（= 老板级全权限），后续按人分配 */
const PEOPLE = [
  { name: '高军', job: 'pharmacy', title: '', role: 'admin' },
  { name: '幺幺', job: 'doctor', title: '', role: 'admin' },
  { name: '王溦', job: 'doctor', title: '开单 · 理疗师', role: 'admin' },
  { name: '宋东华', job: 'doctor', title: '正骨大夫', role: 'admin' },
];

/** 占位/历史账号：保留数据但停用，避免登录框出现"药房前台"这种不属于门店的名字 */
const DISABLE = ['药房前台'];

console.log('权限隔离：' + (Auth.ROLE_ISOLATION ? '已开启（按工种限制功能）' : '关闭（全员同等权限，工种仅作身份标签）'));
console.log('初始密码：' + (DRY ? PWD : PWD.replace(/./g, '*')));

const syncShadow = (st) => {
  const shadow = get('SELECT * FROM admins WHERE staff_id = ? AND staff_id <> 0', [st.id]);
  if (!shadow) return 0;
  if (DRY) return 1;
  run('UPDATE admins SET name=?, role=?, job=?, status=? WHERE id=?',
    [st.name, st.role_key || Auth.staffRole(st), st.job || '', Number(st.enabled) ? 'active' : 'disabled', shadow.id]);
  return 1;
};

for (const p of PEOPLE) {
  const st = get('SELECT * FROM staff WHERE name = ?', [p.name]);
  const role = p.role || 'admin';
  if (st) {
    const same = st.job === p.job && (st.title || '') === p.title &&
                 (st.role_key || '') === role && st.admin_role === role && Number(st.enabled) === 1;
    if (same) { console.log('= ' + p.name + '（' + Auth.jobName(p.job) + ' · ' + p.title + ' · 角色 ' + Auth.roleName(role) + '）已是最新'); continue; }
    console.log('~ ' + p.name + '：' + (Auth.jobName(st.job) || '-') + ' → ' + Auth.jobName(p.job) +
      '，职务「' + (st.title || '') + '」→「' + p.title + '」，角色 ' + (st.role_key || '-') + ' → ' + role);
    if (!DRY) {
      run('UPDATE staff SET job=?, title=?, role_key=?, admin_role=?, enabled=1 WHERE id=?', [p.job, p.title, role, role, st.id]);
      const after = get('SELECT * FROM staff WHERE id=?', [st.id]);
      syncShadow(after);
    }
    continue;
  }
  console.log('+ 新增 ' + p.name + '（' + Auth.jobName(p.job) + ' · ' + p.title + ' · 角色 ' + Auth.roleName(role) + '）');
  if (DRY) continue;
  const { hash, salt } = Auth.hashPassword(PWD);
  const info = run(`INSERT INTO staff (name, job, title, role_key, admin_role, login_name, pwd_hash, salt, enabled)
                    VALUES (?,?,?,?,?,?,?,?,1)`, [p.name, p.job, p.title, role, role, p.name, hash, salt]);
  const created = get('SELECT * FROM staff WHERE id=?', [Number(info.lastInsertRowid)]);
  const shadow = Auth.ensureShadowAdmin(created);
  if (shadow) console.log('  影子账号已建：' + shadow.username + '（role=' + shadow.role + '）');
}

for (const name of DISABLE) {
  const st = get('SELECT * FROM staff WHERE name = ?', [name]);
  if (!st) continue;
  if (!Number(st.enabled)) { console.log('= ' + name + ' 已停用'); continue; }
  console.log('- 停用占位账号 ' + name + '（' + (st.login_name || '') + '）');
  if (DRY) continue;
  run('UPDATE staff SET enabled = 0 WHERE id = ?', [st.id]);
  syncShadow(get('SELECT * FROM staff WHERE id=?', [st.id]));
  const sh = get('SELECT * FROM admins WHERE staff_id = ? AND staff_id <> 0', [st.id]);
  if (sh) run('DELETE FROM sessions WHERE admin_id = ?', [sh.id]);
}

console.log('\n当前员工表：');
all('SELECT id,name,job,title,role_key,login_name,enabled FROM staff ORDER BY id').forEach((r) => {
  console.log('  #' + r.id + ' ' + r.name + '　' + Auth.jobName(r.job) +
    (r.title ? ' · ' + r.title : '') + '　角色 ' + Auth.roleName(r.role_key || '-') +
    '　登录名 ' + (r.login_name || r.name) + '　' + (Number(r.enabled) ? '启用' : '已停用'));
});
if (DRY) console.log('\n[dry] 未做任何修改。');
