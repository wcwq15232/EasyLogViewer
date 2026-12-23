# EasyLogViewer

**EasyLogViewer** 是一款面向 PX4 ULog (`.ulg`) 飞行日志的本地桌面分析工具（暗色工业风 UI），基于 [`PX4/flight_review`](https://github.com/PX4/flight_review) 二次开发，结合 Electron + TypeScript + uPlot + Three.js 前端与本地 Python 分析服务，提供即开即用、离线高速的日志浏览、3D 轨迹回放与 PID / 频谱诊断体验。

> **非官方项目声明**：EasyLogViewer 是基于 `PX4/flight_review`（BSD-3-Clause）开发的独立社区桌面工具，与 PX4 Autopilot 项目或 Dronecode Foundation 无官方关联，亦未获得其背书。

---

## 核心特性

- **本地日志库与秒级打开**：支持批量导入 / 拖拽 `.ulg` 文件，本地 SQLite 索引与解析缓存，完全离线运行。
- **高性能同步时序图表（uPlot）**：Web Worker 内直接使用 `@foxglove/ulog` 本地解码 ULog，配合 LTTB 降采样与多图时间轴联动缩放；内置姿态/角速度跟踪、电机混控、IMU 原始数据与削波事件、高度/位置、EKF2 新息、电池等预设图表，支持自定义任意 topic 字段组合。
- **交互式 3D 轨迹回放（Three.js）**：支持机头跟随/解锁段过滤、推力箭头、旋翼盘着色，以及遥控摇杆、油门、四电机柱状条与人工地平线姿态仪 HUD。
- **PID 阶跃响应 & IMU 频谱分析**：后端基于 SciPy Welch PSD 与反卷积算法生成轻量 JSON 缓存，快速查看各轴 PID 响应与振动频谱。
- **参数表与系统日志检索**：快速搜索/过滤 ULog 内嵌参数及 Logged Messages。
- **保留上游 Web 服务能力**：底层仍兼容原始 `PX4/flight_review` 的 Tornado + Bokeh Web 服务与 Docker 部署方式。

---

## 环境要求

- **Python** 3.10+（推荐 3.11，使用独立 `.venv`）
- **Node.js** 18+ 与 **npm**（推荐 Node 20/22）
- **系统依赖（Ubuntu / Debian）**：
  ```bash
  sudo apt-get install sqlite3 libfftw3-bin libfftw3-dev
  ```
- **macOS**：
  ```bash
  brew install fftw
  ```

---

## 快速开始

### 1. 克隆仓库（含子模块）

```bash
git clone --recursive https://github.com/wcwq15232/EasyLogViewer.git
cd EasyLogViewer
```

若克隆时未加 `--recursive`，请补拉子模块（`libevents`）：

```bash
git submodule update --init --recursive
```

### 2. 配置 Python 虚拟环境

`desktop/main.js` 会自动优先使用仓库根目录下的 `.venv/bin/python`：

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r app/requirements.txt
```

### 3. 安装前端依赖并启动桌面端

```bash
cd desktop
npm install
npm start
```

- 构建渲染器产物（TypeScript → `desktop/renderer/dist/`）：
  ```bash
  cd desktop
  npm run build
  ```
- Linux 环境下若遇到 Electron SUID sandbox 权限限制，可使用启动脚本：
  ```bash
  ./desktop/run.sh
  ```
  > 注：`desktop/run.sh` 传递了 `--no-sandbox` 以兼容未配置 `chrome-sandbox` SUID 权限的 Linux 桌面环境。

### 4. （可选）安装 Linux 桌面应用入口

```bash
./desktop/install_desktop.sh
```

脚本会在 `~/.local/share/applications/easy-log-viewer.desktop` 创建快捷方式。

---

## 数据存储与环境变量

默认情况下，导入的 `.ulg` 日志、SQLite 数据库与解析缓存保存在：

- `~/.local/share/easy-log-viewer/data`

可通过环境变量自定义数据目录：

```bash
EASY_LOG_VIEWER_DATA_DIR=/path/to/data npm start
```

（同样向下兼容 `FLIGHT_REVIEW_DATA_DIR` 环境变量。）

---

## 项目结构

```text
EasyLogViewer/
├── desktop/                     # Electron 桌面端应用
│   ├── main.js                  # 主进程：拉起本地 Python 后端、窗口与 IPC
│   ├── preload.js               # 预加载桥接
│   ├── renderer/
│   │   ├── index.html           # 桌面主界面
│   │   ├── styles.css           # 暗色工业风样式
│   │   └── src/                 # TypeScript 源码（uPlot / Three.js / ULog Worker）
│   ├── assets/                  # 应用图标
│   ├── run.sh                   # Linux 启动脚本
│   └── install_desktop.sh       # Linux .desktop 快捷方式安装脚本
├── app/                         # 基于 PX4/flight_review 的本地 Tornado + Bokeh 后端
│   ├── serve.py                 # 后端入口（含 /api/* 本地桌面端接口）
│   ├── analysis_json.py         # PID 阶跃响应与 IMU PSD 轻量 JSON 生成
│   ├── local_cache.py           # 本地数据库初始化与缓存管理
│   ├── tornado_handlers/        # HTTP/API 路由（含 local_api.py）
│   └── plot_app/                # 上游绘图与 ULog 工具模块
├── LICENSE.md                   # BSD-3-Clause 开源许可证
└── THIRD_PARTY_LICENSES.md      # 上游与第三方开源依赖声明
```

---

## 原版 Web 模式（上游 Flight Review）

如果你需要单独启动原版 Web 服务：

```bash
source .venv/bin/activate
./app/setup_db.py
cd app
./serve.py --show
```

或查看单个日志：

```bash
cd app
./serve.py -f <file.ulg>
```

---

## 许可证与致谢

本项目采用 **BSD 3-Clause License** 开源，完整条款见 [`LICENSE.md`](LICENSE.md)。

- 后端核心与 ULog 处理模块基于 [`PX4/flight_review`](https://github.com/PX4/flight_review)（BSD-3-Clause）。
- 完整上游与第三方依赖许可证列表见 [`THIRD_PARTY_LICENSES.md`](THIRD_PARTY_LICENSES.md)。
