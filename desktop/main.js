const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const fs = require('fs');

const DESKTOP_DIR = __dirname;
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..');
const APP_DIR = path.join(REPO_ROOT, 'app');
const SERVE_PY = path.join(APP_DIR, 'serve.py');
const VENV_PYTHON = path.join(REPO_ROOT, '.venv', 'bin', 'python');
const DEFAULT_DATA_DIR = path.join(os.homedir(), '.local', 'share', 'easy-log-viewer', 'data');
const LEGACY_DATA_DIR = path.join(os.homedir(), '.local', 'share', 'px4-flight-review', 'data');
const DATA_DIR =
  process.env.EASY_LOG_VIEWER_DATA_DIR ||
  process.env.FLIGHT_REVIEW_DATA_DIR ||
  (!fs.existsSync(DEFAULT_DATA_DIR) && fs.existsSync(LEGACY_DATA_DIR)
    ? LEGACY_DATA_DIR
    : DEFAULT_DATA_DIR);
const ICON_PATH = path.join(DESKTOP_DIR, 'assets', 'icon.png');

let mainWindow = null;
let backendProc = null;
let backendPort = 0;
let backendUrl = '';
let isQuitting = false;

function findFreePort(startPort = 5016) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE' && startPort < 5199) {
        resolve(findFreePort(startPort + 1));
      } else {
        reject(err);
      }
    });
    server.listen(startPort, '127.0.0.1', () => {
      const addr = server.address();
      const port = addr.port;
      server.close(() => resolve(port));
    });
  });
}

function waitForHealth(url, timeoutMs = 30000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    function poll() {
      if (Date.now() - start > timeoutMs) {
        reject(new Error('后端服务启动超时'));
        return;
      }
      const req = http.get(`${url}/api/health`, (res) => {
        res.resume();
        if (res.statusCode === 200) {
          resolve();
        } else {
          setTimeout(poll, 200);
        }
      });
      req.on('error', () => setTimeout(poll, 200));
      req.setTimeout(1000, () => {
        req.destroy();
        setTimeout(poll, 200);
      });
    }
    poll();
  });
}

function stopBackend() {
  if (!backendProc) return;
  const proc = backendProc;
  backendProc = null;
  try {
    proc.kill('SIGTERM');
  } catch (_) {}
  setTimeout(() => {
    try {
      if (!proc.killed) proc.kill('SIGKILL');
    } catch (_) {}
  }, 1500);
}

async function startBackend() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  backendPort = await findFreePort(5016);
  backendUrl = `http://127.0.0.1:${backendPort}`;

  const pythonBin = fs.existsSync(VENV_PYTHON) ? VENV_PYTHON : 'python3';
  const env = {
    ...process.env,
    FLIGHT_REVIEW_DATA_DIR: DATA_DIR,
    PYTHONUNBUFFERED: '1',
  };

  backendProc = spawn(
    pythonBin,
    [
      SERVE_PY,
      '--address', '127.0.0.1',
      '--port', String(backendPort),
      '--allow-websocket-origin', `127.0.0.1:${backendPort}`,
      '--allow-websocket-origin', `localhost:${backendPort}`,
    ],
    {
      cwd: APP_DIR,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  backendProc.stdout.on('data', (chunk) => {
    process.stdout.write(`[backend] ${chunk}`);
  });
  backendProc.stderr.on('data', (chunk) => {
    process.stderr.write(`[backend] ${chunk}`);
  });
  backendProc.on('exit', (code, signal) => {
    console.log(`[backend] exited code=${code} signal=${signal}`);
    backendProc = null;
  });

  await waitForHealth(backendUrl, 30000);
}

function createWindow() {
  const winOpts = {
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#0d0f12',
    frame: false,
    autoHideMenuBar: true,
    show: false,
    title: 'EasyLogViewer',
    webPreferences: {
      preload: path.join(DESKTOP_DIR, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  };
  if (fs.existsSync(ICON_PATH)) {
    winOpts.icon = ICON_PATH;
  }

  mainWindow = new BrowserWindow(winOpts);

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.on('maximize', () => {
    mainWindow?.webContents.send('window:maximized', true);
  });
  mainWindow.on('unmaximize', () => {
    mainWindow?.webContents.send('window:maximized', false);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // External links open in system browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      if (!url.startsWith(backendUrl)) {
        shell.openExternal(url);
        return { action: 'deny' };
      }
    }
    return { action: 'allow' };
  });

  mainWindow.loadFile(path.join(DESKTOP_DIR, 'renderer', 'index.html'));
}

// IPC handlers
ipcMain.handle('app:get-info', async () => {
  return {
    backendUrl,
    dataDir: DATA_DIR,
    platform: process.platform,
    capabilities: {
      windowControls: true,
      openLocalDir: true,
      nativeFileDialog: true,
    },
  };
});

ipcMain.handle('dialog:open-ulog', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '导入 PX4 ULog 日志',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'PX4 ULog (*.ulg)', extensions: ['ulg'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  });
  if (result.canceled) return [];
  return result.filePaths;
});

ipcMain.handle('app:open-data-dir', async () => {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  await shell.openPath(DATA_DIR);
  return true;
});

ipcMain.handle('window:minimize', () => {
  mainWindow?.minimize();
});

ipcMain.handle('window:maximize', () => {
  if (!mainWindow) return false;
  if (mainWindow.isMaximized()) {
    mainWindow.unmaximize();
    return false;
  } else {
    mainWindow.maximize();
    return true;
  }
});

ipcMain.handle('window:close', () => {
  mainWindow?.close();
});

// Single instance lock
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    try {
      await startBackend();
    } catch (err) {
      dialog.showErrorBox('EasyLogViewer 启动失败', String(err));
      app.quit();
      return;
    }
    createWindow();
  });
}

// No tray: closing window quits application immediately
app.on('window-all-closed', () => {
  isQuitting = true;
  stopBackend();
  app.quit();
});

app.on('before-quit', () => {
  isQuitting = true;
  stopBackend();
});

process.on('SIGINT', () => {
  stopBackend();
  process.exit(0);
});
process.on('SIGTERM', () => {
  stopBackend();
  process.exit(0);
});
