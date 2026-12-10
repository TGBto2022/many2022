/**
 * 盈熠堂后端 —— 开机自启守护进程 (boot.js)
 *
 * 为什么需要它：
 *   1) 端口 8788 已被占用时直接退出，避免「开机自启」和「手动双击 start.bat」各起一份。
 *   2) 以子进程方式运行 src/index.js，输出统一写入 server/logs/server.log（超过 2MB 自动轮转）。
 *   3) 进程意外退出时 3 秒后自动重启（最多连续 10 次），避免你测试时发现后端莫名没了。
 *
 * 不依赖 cmd.exe / bat，可被 wscript 以隐藏窗口方式拉起。
 */
const net = require('net');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT || 8788);
const ROOT = __dirname;
const LOG_DIR = path.join(ROOT, 'logs');
const LOG = path.join(LOG_DIR, 'server.log');

function ts() {
  return new Date().toLocaleString('zh-CN', { hour12: false });
}

function ensureLogDir() {
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch (e) { /* ignore */ }
}

// 日志超过 2MB 时轮转到 server.old.log
function rotateLog() {
  try {
    const st = fs.statSync(LOG);
    if (st.size > 2 * 1024 * 1024) fs.renameSync(LOG, path.join(LOG_DIR, 'server.old.log'));
  } catch (e) { /* 文件还不存在，忽略 */ }
}

function log(line) {
  const s = '[' + ts() + '] ' + line + '\n';
  try { fs.appendFileSync(LOG, s); } catch (e) { /* ignore */ }
  try { process.stdout.write(s); } catch (e) { /* ignore */ }
}

// 用「主动连接」判断服务是否已在运行。
// 注意：不能用 listen 试探 —— 服务监听的是 IPv6 双栈 [::]，Windows 下 0.0.0.0 与它并不冲突，
// 会误判成「端口空闲」，导致起第二份并抛 EADDRINUSE。
function probe(cb) {
  let done = false;
  const finish = (state) => {
    if (done) return;
    done = true;
    try { sock.destroy(); } catch (e) { /* ignore */ }
    cb(state);
  };
  const sock = net.connect({ host: '127.0.0.1', port: PORT });
  sock.setTimeout(1500);
  sock.once('connect', () => finish('busy'));      // 能连上 = 服务已在跑
  sock.once('timeout', () => finish('free'));      // 超时 = 没人监听
  sock.once('error', () => finish('free'));        // ECONNREFUSED = 没人监听
}

let child = null;
let restarts = 0;
let stopping = false;

function launch() {
  log('启动盈熠堂后端（端口 ' + PORT + '）…');
  child = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], {
    cwd: ROOT,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, { PORT: String(PORT) })
  });

  const pipe = (src, dst) => {
    src.on('data', (d) => {
      try { fs.appendFileSync(LOG, d); } catch (e) { /* ignore */ }
      try { dst.write(d); } catch (e) { /* ignore */ }
    });
  };
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);

  child.on('exit', (code, sig) => {
    log('服务进程退出 code=' + code + ' signal=' + (sig || '-'));
    if (stopping) process.exit(0);

    // 子进程可能是因为「端口已被别处占用」而失败退出（例如手动双击又起了一份）。
    // 这种情形不该疯狂重试，探测到已在运行就直接安静退出。
    probe((state) => {
      if (state === 'busy') {
        log('检测到端口 ' + PORT + ' 已有服务在运行，本守护进程退出（不重复启动）。');
        process.exit(0);
        return;
      }
      if (restarts < 10) {
        restarts += 1;
        log('3 秒后自动重启（第 ' + restarts + ' 次）');
        setTimeout(launch, 3000);
      } else {
        log('连续重启已超过 10 次，停止自动重启。请查看 logs/server.log 排查。');
        process.exit(1);
      }
    });
  });
}

ensureLogDir();
rotateLog();

probe((state, err) => {
  if (state === 'busy') {
    log('端口 ' + PORT + ' 已在监听 —— 服务已在运行，本次不重复启动。');
    process.exit(0);
    return;
  }
  if (state === 'error') log('端口探测异常：' + (err && err.message));
  launch();
});

process.on('SIGINT', () => { stopping = true; if (child) child.kill(); });
process.on('SIGTERM', () => { stopping = true; if (child) child.kill(); });
