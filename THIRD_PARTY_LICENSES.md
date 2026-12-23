# Third-Party Licenses & Notices

EasyLogViewer is distributed under the **BSD 3-Clause License** (see [`LICENSE.md`](LICENSE.md)).
It is built upon and incorporates open-source software from the following projects:

## Upstream & Bundled Source Code

| Project | Path / Usage | License | Source |
|---|---|---|---|
| **PX4 Flight Review** | Backend (`app/`), database, ULog analytics | BSD-3-Clause | https://github.com/PX4/flight_review |
| **MAVLink libevents** | `app/plot_app/libevents/` | BSD-3-Clause | https://github.com/mavlink/libevents |
| **Plasmatree PID-Analyzer** | `app/plot_app/pid_analysis.py` | Beerware (Rev. 42) | https://github.com/Plasmatree/PID-Analyzer |

## Desktop Frontend Dependencies (`desktop/package.json`)

| Package | License | Source |
|---|---|---|
| **Electron** | MIT | https://github.com/electron/electron |
| **@foxglove/ulog** | MIT | https://github.com/foxglove/ulog |
| **Three.js** | MIT | https://github.com/mrdoob/three.js |
| **uPlot** | MIT | https://github.com/leeoniya/uPlot |
| **esbuild** | MIT | https://github.com/evanw/esbuild |
| **TypeScript** | Apache-2.0 | https://github.com/microsoft/TypeScript |

## Python Backend Dependencies (`app/requirements.txt`)

| Package | License | Notes |
|---|---|---|
| **Bokeh** | BSD-3-Clause | Plotting & Tornado server runtime |
| **Tornado** | Apache-2.0 | HTTP/WebSocket server |
| **pyulog** | BSD-3-Clause | PX4 ULog parser |
| **SciPy / NumPy** | BSD-3-Clause | Signal processing (Welch PSD, interpolation) |
| **Jinja2** | BSD-3-Clause | Template engine |
| **Requests** | Apache-2.0 | HTTP client |
| **pycryptodome** | BSD-2-Clause / Public Domain | Crypto helpers |
| **simplekml** | LGPL-3.0 | Optional KML export (upstream) |
| **pyfftw / FFTW3** | BSD-3-Clause / GPL-2.0+ | Upstream dependency; if distributing pre-built binary bundles containing FFTW3, ensure GPL-2.0+ compliance or omit `pyfftw`. |

---

> **Trademark & Affiliation Notice**: EasyLogViewer is an independent, unofficial community desktop application based on `PX4/flight_review`. It is not affiliated with, sponsored by, or endorsed by the PX4 Autopilot project or the Dronecode Foundation.
