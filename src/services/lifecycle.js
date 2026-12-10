/**
 * OmniDesk 进程守护、跨平台开机自启与 CLI 控制服务（从 server.js 抽离）
 * - --daemon 后台静默启动器（端口冲突检测 / PID 管理 / 跨平台）
 * - 跨平台开机自启（Windows VBS / macOS LaunchAgent / Linux systemd --user & crontab）
 * - --open-or-reload 已有页面智能刷新 CLI
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { execFileSync, spawn } = require('child_process');

function createLifecycleService({ rootDir, logsDir, dataFile, serverScriptPath, host, port }) {
  async function runDaemonLauncher() {
    const pidFile = path.join(rootDir, '.omnidesk.pid');
    const logOut = path.join(logsDir, 'server.log');
    const logErr = path.join(logsDir, 'server.err.log');
    fs.mkdirSync(logsDir, { recursive: true });

    const isAlive = (pid) => {
      if (!Number.isInteger(pid) || pid <= 0) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    const findPortPid = () => {
      try {
        if (process.platform === 'win32') {
          const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true });
          for (const line of out.split(/\r?\n/)) {
            const cols = line.trim().split(/\s+/);
            if (cols.length >= 5 && cols[3].toUpperCase() === 'LISTENING' && cols[1].endsWith(`:${port}`)) {
              return Number(cols[4]) || 0;
            }
          }
        } else {
          const out = execFileSync('lsof', [`-tiTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).trim();
          const firstPid = Number((out.split(/\r?\n/)[0] || '').trim());
          if (firstPid > 0) return firstPid;
        }
      } catch {}
      return 0;
    };

    const probeTcp = () => new Promise((resolve) => {
      const socket = net.createConnection({ host, port });
      socket.setTimeout(800);
      socket.on('connect', () => { socket.destroy(); resolve(true); });
      socket.on('timeout', () => { socket.destroy(); resolve(false); });
      socket.on('error', () => resolve(false));
    });

    const checkOmniDesk = () => new Promise((resolve) => {
      const req = http.get({ host, port, path: '/', timeout: 1500 }, (res) => {
        let body = '';
        res.on('data', (chunk) => {
          if (body.length < 4096) body += chunk.toString('utf8');
        });
        res.on('end', () => resolve(res.statusCode === 200 && body.includes('OmniDesk')));
      });
      req.on('timeout', () => { req.destroy(); resolve(false); });
      req.on('error', () => resolve(false));
    });

    if (await probeTcp()) {
      if (await checkOmniDesk()) {
        let pid = 0;
        if (fs.existsSync(pidFile)) {
          const oldPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
          if (isAlive(oldPid)) pid = oldPid;
        }
        if (!pid) {
          pid = findPortPid();
          if (pid > 0) fs.writeFileSync(pidFile, String(pid));
        }
        console.log(`OmniDesk 已在运行中${pid > 0 ? ` (PID: ${pid})` : ''}`);
        console.log(`访问地址: http://${host}:${port}`);
        process.exit(0);
      }

      const occupyPid = findPortPid();
      const changePortHint = process.platform === 'win32' ? 'set PORT=3457 && start.bat' : 'PORT=3457 ./start.sh';
      console.error(`[错误] 端口 ${port} 已被其他程序占用${occupyPid > 0 ? ` (PID: ${occupyPid})` : ''}`);
      console.error(`建议: 关闭占用程序，或在命令行执行 ${changePortHint} 更换端口`);
      process.exit(1);
    }

    console.log('正在启动 OmniDesk...');
    const outFd = fs.openSync(logOut, 'w');
    const errFd = fs.openSync(logErr, 'w');
    const child = spawn(process.execPath, [serverScriptPath], {
      cwd: rootDir,
      env: process.env,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', outFd, errFd]
    });
    child.unref();
    fs.closeSync(outFd);
    fs.closeSync(errFd);
    fs.writeFileSync(pidFile, String(child.pid));

    for (let i = 0; i < 40; i++) {
      if (!isAlive(child.pid)) {
        try { fs.unlinkSync(pidFile); } catch {}
        console.error('[错误] OmniDesk 启动后异常退出，错误信息如下：');
        if (fs.existsSync(logErr)) console.error(fs.readFileSync(logErr, 'utf8'));
        process.exit(1);
      }
      if (await probeTcp()) {
        console.log(`OmniDesk 启动成功 (PID: ${child.pid})`);
        console.log(`访问地址: http://${host}:${port}`);
        console.log(`数据文件: ${dataFile}`);
        process.exit(0);
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    console.log(`OmniDesk 已启动 (PID: ${child.pid})，正在初始化...`);
    process.exit(0);
  }

  function getAutostartTarget() {
    if (process.platform === 'win32') {
      const appData = process.env.APPDATA || '';
      const filePath = appData
        ? path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'OmniDesk-AutoStart.vbs')
        : '';
      return { platform: 'win32', filePath, hintScript: 'autostart.bat' };
    }
    if (process.platform === 'darwin') {
      const home = os.homedir();
      const filePath = home ? path.join(home, 'Library', 'LaunchAgents', 'com.omnidesk.server.plist') : '';
      return { platform: 'darwin', filePath, hintScript: './autostart.sh' };
    }
    const home = os.homedir();
    const filePath = home ? path.join(home, '.config', 'systemd', 'user', 'omnidesk.service') : '';
    return { platform: 'linux', filePath, hintScript: './autostart.sh' };
  }

  function hasSystemctlUser() {
    try {
      execFileSync('systemctl', ['--user', '--version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }

  function isAutostartInstalled() {
    const t = getAutostartTarget();
    if (t.platform === 'win32' || t.platform === 'darwin') {
      return Boolean(t.filePath && fs.existsSync(t.filePath));
    }
    if (t.filePath && fs.existsSync(t.filePath)) return true;
    try {
      const out = execFileSync('crontab', ['-l'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      return out.includes('# OmniDesk-AutoStart');
    } catch {
      return false;
    }
  }

  function installAutostart() {
    const t = getAutostartTarget();
    if (!t.filePath) throw new Error('无法定位当前用户的开机启动配置目录');

    if (t.platform === 'win32') {
      const nodeExe = process.execPath.replace(/"/g, '""');
      const serverJs = serverScriptPath.replace(/"/g, '""');
      const workDir = rootDir.replace(/"/g, '""');
      const vbsContent = [
        'Set WshShell = CreateObject("WScript.Shell")',
        `WshShell.CurrentDirectory = "${workDir}"`,
        `WshShell.Run """${nodeExe}"" ""${serverJs}"" --daemon", 0, False`,
        'Set WshShell = Nothing'
      ].join('\r\n') + '\r\n';
      fs.mkdirSync(path.dirname(t.filePath), { recursive: true });
      fs.writeFileSync(t.filePath, vbsContent, 'utf8');
      return t.filePath;
    }

    if (t.platform === 'darwin') {
      const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const logOut = path.join(logsDir, 'server.log');
      const logErr = path.join(logsDir, 'server.err.log');
      fs.mkdirSync(logsDir, { recursive: true });
      const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.omnidesk.server</string>
  <key>ProgramArguments</key><array><string>${xmlEsc(process.execPath)}</string><string>${xmlEsc(serverScriptPath)}</string></array>
  <key>WorkingDirectory</key><string>${xmlEsc(rootDir)}</string>
  <key>EnvironmentVariables</key><dict><key>PORT</key><string>${xmlEsc(String(port))}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><false/>
  <key>StandardOutPath</key><string>${xmlEsc(logOut)}</string>
  <key>StandardErrorPath</key><string>${xmlEsc(logErr)}</string>
</dict>
</plist>
`;
      fs.mkdirSync(path.dirname(t.filePath), { recursive: true });
      fs.writeFileSync(t.filePath, plist, 'utf8');
      try { execFileSync('launchctl', ['unload', t.filePath], { stdio: 'ignore' }); } catch {}
      try { execFileSync('launchctl', ['load', '-w', t.filePath], { stdio: 'ignore' }); } catch {}
      return t.filePath;
    }

    if (hasSystemctlUser()) {
      const unit = `[Unit]\nDescription=OmniDesk Personal Workspace Server\nAfter=network.target\n\n[Service]\nType=simple\nWorkingDirectory=${rootDir}\nEnvironment=PORT=${port}\nExecStart="${process.execPath}" "${serverScriptPath}"\nRestart=on-failure\nRestartSec=3\n\n[Install]\nWantedBy=default.target\n`;
      fs.mkdirSync(path.dirname(t.filePath), { recursive: true });
      fs.writeFileSync(t.filePath, unit, 'utf8');
      try { execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' }); } catch {}
      try { execFileSync('systemctl', ['--user', 'enable', 'omnidesk.service'], { stdio: 'ignore' }); } catch {}
      return t.filePath;
    }

    let curCron = '';
    try { curCron = execFileSync('crontab', ['-l'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch {}
    const lines = curCron.split(/\r?\n/).filter((l) => l.trim() && !l.includes('# OmniDesk-AutoStart'));
    lines.push(`@reboot cd "${rootDir}" && PORT=${port} "${process.execPath}" "${serverScriptPath}" --daemon >/dev/null 2>&1 # OmniDesk-AutoStart`);
    execFileSync('crontab', ['-'], { input: lines.join('\n') + '\n', encoding: 'utf8' });
    return 'crontab (@reboot)';
  }

  function uninstallAutostart() {
    const t = getAutostartTarget();
    let removed = false;
    if (t.platform === 'win32') {
      if (t.filePath && fs.existsSync(t.filePath)) { fs.unlinkSync(t.filePath); removed = true; }
      return removed;
    }
    if (t.platform === 'darwin') {
      if (t.filePath && fs.existsSync(t.filePath)) {
        try { execFileSync('launchctl', ['unload', '-w', t.filePath], { stdio: 'ignore' }); } catch {}
        fs.unlinkSync(t.filePath);
        removed = true;
      }
      return removed;
    }
    if (t.filePath && fs.existsSync(t.filePath)) {
      try { execFileSync('systemctl', ['--user', 'disable', 'omnidesk.service'], { stdio: 'ignore' }); } catch {}
      fs.unlinkSync(t.filePath);
      try { execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' }); } catch {}
      removed = true;
    }
    try {
      const curCron = execFileSync('crontab', ['-l'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      if (curCron.includes('# OmniDesk-AutoStart')) {
        const kept = curCron.split(/\r?\n/).filter((l) => !l.includes('# OmniDesk-AutoStart')).join('\n').trim();
        execFileSync('crontab', ['-'], { input: kept ? kept + '\n' : '', encoding: 'utf8' });
        removed = true;
      }
    } catch {}
    return removed;
  }

  function handleAutostartCli(action) {
    const t = getAutostartTarget();
    if (action === 'status') process.exit(isAutostartInstalled() ? 0 : 1);
    if (action === 'uninstall') {
      const removed = uninstallAutostart();
      console.log(removed ? '[开机自启] 已成功取消 OmniDesk 开机自动启动。' : '[开机自启] 当前未注册开机自动启动。');
      process.exit(0);
    }
    if (action === 'install') {
      try {
        const targetLoc = installAutostart();
        console.log('[开机自启] 注册成功！下次开机将自动在后台静默启动服务（不弹出浏览器）。');
        console.log(`[开机自启] 配置位置: ${targetLoc}`);
      } catch (err) {
        console.error(`[开机自启] 注册失败: ${err.message}`);
        process.exit(1);
      }
      if (process.argv.includes('--install-autostart')) process.exit(0);
      return;
    }
    if (action === 'prompt') {
      if (isAutostartInstalled()) {
        console.log(`[开机自启] 已注册（开机自动静默启动服务；如需管理或取消请运行 ${t.hintScript}）`);
        process.exit(0);
      }
      if (!process.stdin.isTTY) process.exit(0);
      const readline = require('readline');
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      rl.question('\n是否将 OmniDesk 注册为开机自动启动（后台静默运行，不弹浏览器）？[Y/N，默认 N]: ', (ans) => {
        rl.close();
        if (/^y(es)?$/i.test(String(ans || '').trim())) handleAutostartCli('install');
        process.exit(0);
      });
      return;
    }
    if (action === 'menu') {
      const readline = require('readline');
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const showMenu = () => {
        const installed = isAutostartInstalled();
        console.log('\n==================================================');
        console.log('        OmniDesk 开机自动启动管理工具');
        console.log('==================================================');
        console.log(`  当前状态: ${installed ? '[ 已注册开机自动启动（后台静默运行，不弹浏览器） ]' : '[ 未注册开机自动启动 ]'}`);
        console.log('\n  [1] 注册开机自动启动\n  [2] 取消开机自动启动\n  [0] 退出\n');
        rl.question('请输入数字并按回车 [1 / 2 / 0]: ', (ans) => {
          const c = String(ans || '').trim();
          if (c === '1') {
            try {
              const targetLoc = installAutostart();
              console.log('\n[开机自启] 注册成功！配置位置:', targetLoc);
            } catch (err) { console.error('\n[开机自启] 注册失败:', err.message); }
            showMenu();
          } else if (c === '2') {
            const removed = uninstallAutostart();
            console.log(removed ? '\n[开机自启] 已成功取消开机自动启动。' : '\n[开机自启] 当前未注册开机自动启动。');
            showMenu();
          } else if (c === '0') {
            rl.close();
            process.exit(0);
          } else {
            showMenu();
          }
        });
      };
      showMenu();
    }
  }

  async function handleOpenOrReloadCli() {
    try {
      const resp = await fetch(`http://${host}:${port}/api/ai/system/open-or-reload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ waitMs: 1400 }),
        signal: AbortSignal.timeout(3000)
      });
      const data = await resp.json().catch(() => ({}));
      if (resp.ok && data.reloaded) {
        console.log('[OmniDesk] 检测到浏览器已打开工作台，已通知现有页面自动刷新，无需重复打开新标签页。');
        process.exit(0);
      }
    } catch (_) {}
    process.exit(10);
  }

  return {
    runDaemonLauncher,
    getAutostartTarget,
    isAutostartInstalled,
    installAutostart,
    uninstallAutostart,
    handleAutostartCli,
    handleOpenOrReloadCli
  };
}

module.exports = { createLifecycleService };
