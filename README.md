<!-- markdownlint-disable MD013 MD033 MD041 -->

<p align="center">
  <img src="./src/assets/app-logo-unified.png" alt="Pymss Studio" width="120" />
</p>

<h1 align="center">Pymss Studio</h1>

<p align="center">
  A local workspace for music source separation, workflows, batch processing, stem editing, and mix export.
</p>

<p align="center">
  <img alt="Platform Windows" src="https://img.shields.io/badge/Platform-Windows-0078D4?style=flat-square&logo=windows11&logoColor=white" />
  <img alt="Platform macOS" src="https://img.shields.io/badge/Platform-macOS-111111?style=flat-square&logo=apple&logoColor=white" />
  <img alt="Platform Linux" src="https://img.shields.io/badge/Platform-Linux-FCC624?style=flat-square&logo=linux&logoColor=111111" />
</p>

<p align="center">
  <a href="./README.zh-CN.md">简体中文</a>
  ·
  <a href="https://github.com/pymss-project/pymss-studio/releases">Download</a>
  ·
  <a href="https://github.com/pymss-project/pymss-studio/discussions">Community</a>
  ·
  <a href="https://github.com/pymss-project/pymss-studio/discussions/88">Start here</a>
  ·
  <a href="https://github.com/pymss-project/pymss">pymss core</a>
</p>

<p align="center">
  <img alt="Tauri 2" src="https://img.shields.io/badge/Tauri-2-24C8DB?style=for-the-badge&logo=tauri&logoColor=white" />
  <img alt="Vue 3" src="https://img.shields.io/badge/Vue-3-42B883?style=for-the-badge&logo=vuedotjs&logoColor=white" />
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5-3178C6?style=for-the-badge&logo=typescript&logoColor=white" />
  <img alt="License: AGPL-3.0" src="https://img.shields.io/badge/License-AGPL--3.0-111827?style=for-the-badge" />
</p>

<p align="center">
  <img src="./images/screenshots/separate/batch/en-light.webp" alt="Pymss Studio batch audio separation workspace" width="900" />
</p>

## About

Pymss Studio brings the [pymss](https://github.com/pymss-project/pymss) music source-separation engine to a desktop workspace. Download models, import audio, run separation jobs, audition results, and edit stems in one application. Use it for vocal and instrumental extraction, instrument stems, audio cleanup, batch processing, speech transcription, and vocal-to-MIDI conversion.

Separation and editing run locally. Preparing runtimes, models, or optional components requires a network connection; downloaded models can then process local audio.

[Features](#features) · [Download](#download-and-install) · [Quick start](#quick-start) · [Preview](#preview) · [Troubleshooting](#troubleshooting) · [Development](#development-and-verification)

## Features

| Area | Capabilities |
| --- | --- |
| Source separation | Import audio, video, or folders; process batches; select model outputs, device, format, folder layout, and naming rules. |
| Model ensembles | Select multiple models and output stems, configure an ensemble algorithm and weights, and save the combined output. |
| Model library | Search by name, purpose, architecture, or source; switch card/list views; manage favorites, notes, resumable downloads, storage, and default inference parameters. |
| Custom models | Import weights and configurations for supported architectures and use existing models in the separation workflow. |
| Workflows | Arrange separation, audio processing, ensemble, and save steps in the simple editor; use the advanced node editor for flexible connections, parameters, and import/export. |
| Task queue | Track queued and running jobs, progress and logs; cancel or retry jobs and organize completed session entries. |
| Results and projects | Review output stems and processing parameters, audition audio, open output folders, and continue in the editor. |
| Stem editor | Multitrack waveforms, clip editing, transport, volume/pan, mute/solo, fades, track effects, recording, project persistence, asset relinking, and mix export. |
| Audio tools | Format conversion, audio inspection, SDR / SI-SDR, ASR, vocal-to-MIDI conversion, silence slicing, and audio merging. |
| Runtimes and settings | Manage platform-appropriate CPU, CUDA, ROCm, XPU, and MLX environments, or an existing Python environment with PyTorch on Linux; configure download sources, proxies, concurrency, paths, language, zoom, and themes. |

Available stems, parameters, and devices vary by model and runtime. Acceleration depends on the model, hardware, drivers, and task configuration.

## Download and install

Choose a version on [GitHub Releases](https://github.com/pymss-project/pymss-studio/releases), read its release notes, and check **Assets**. If GitHub is inaccessible, use a mirror linked in those release notes.

> [!NOTE]
> The project is under active development and current releases include prereleases. Read the relevant release notes and back up important projects and settings before upgrading.

### Platforms and runtimes

| Platform / hardware | Runtime or package identifier | Notes |
| --- | --- | --- |
| Windows x64, NVIDIA GPU | `windows-x64-cuda` | CUDA requires a compatible GPU and driver. |
| Windows x64, CPU inference | `windows-x64-cpu` | A starting point when GPU compatibility is uncertain. |
| Windows x64, supported AMD GPU | `windows-x64-rocm` | Check the selected release's GPU and driver requirements; ROCm has a narrower support range. |
| Windows x64, Intel Arc GPU | `windows-x64-xpu` | Uses PyTorch XPU and requires a current Arc graphics driver. The offline package is provided in releases after 0.1.5; for 0.1.5 and earlier, install the XPU runtime from the Online package. |
| Windows x64, smaller initial download | `windows-x64-online` | Includes the bootstrap runtime; install the CUDA, ROCm, XPU, or CPU environment after first launch. |
| macOS 14+, Apple Silicon | `macos-arm64-mlx` | Uses MLX. Download the DMG and drag the application into `/Applications`. |
| Linux x64 | `linux-x64` | Download the AppImage, then install the CUDA, ROCm, XPU, or CPU environment after first launch. |
| Intel Mac | No dedicated release package | The existing MLX package targets Apple Silicon; source builds still require checking inference dependency compatibility. |

Release packages include Python, so end users do not need to install system Python separately. The macOS DMG includes the fixed Python, PyTorch, MLX, and bundled core packages; first launch does not download another Python environment. Open **Settings → Runtime** to inspect the active runtime and update its core. Installing, switching, reinstalling, or deleting an entire environment in the application is available on Windows and Linux.

### Supported devices

| Device | Runtime | Platform | Installation |
| --- | --- | --- | --- |
| NVIDIA GPU | CUDA | Windows, Linux | Install in the app, or use the Windows CUDA package |
| Supported AMD GPU | ROCm | Windows, Linux | Install in the app, or use the Windows ROCm package |
| Intel Arc GPU | XPU | Windows, Linux | Install in the app, or use the Windows XPU package |
| Apple Silicon | MLX | macOS | Included with the app |
| Ascend, Moore Threads, Cambricon, Biren, Enflame, Hygon, Iluvatar, MetaX | Vendor build of PyTorch | Linux | Add a Python environment with PyTorch installed in the runtime settings |
| No dedicated GPU | CPU | Windows, Linux | Install in the app, or use the Windows CPU package |

The app recommends the matching runtime when it detects an NVIDIA, AMD, or Intel Arc GPU. Check that your AMD GPU model is supported before installing ROCm. For vendor PyTorch version requirements, see the pymss guides to [Chinese accelerators](https://github.com/pymss-project/pymss/blob/main/docs/cn-gpu.md) and [accelerators](https://github.com/pymss-project/pymss/blob/main/docs/accelerators.md).

### File types

| File | Purpose |
| --- | --- |
| Windows `*-setup.exe` | Installer; application data defaults to the user directory. |
| Windows `*.7z` | Portable package. Extract the complete directory and run `Pymss Studio.exe`; keep its runtime and tools directories. |
| macOS `*.dmg` | Apple Silicon installation image. |
| Windows `*-update.zip` | Update package for an existing installation, rather than a first-time installer. Follow the corresponding release notes. |
| Complete packages of 2 GiB or larger | Download the single complete file from Hugging Face or ModelScope using the links in the release notes. These packages are omitted from GitHub assets. |

If quarantine attributes prevent a macOS application from a trusted source from opening, apply this command to the installed application:

```bash
xattr -cr '/Applications/Pymss Studio.app'
```

### Windows command line

The installer and portable archive include `pymss.exe` beside `Pymss Studio.exe`. Run these commands from that directory in PowerShell.

```powershell
.\pymss.exe --help
.\pymss.exe list --user-only --json
```

The launcher uses Studio's active runtime, model directory, and custom model registry even when the GUI is closed. Commands that accept `--model-dir` can override the directory for one invocation. Copy the full PowerShell command from **Settings → Runtime Environments**.

Portable archives leave PATH unchanged on first launch. To run the command from any directory, go to **Settings → Runtime Environments → Command line**, choose **Add to user PATH**, and open a new terminal. Use the same setting to update the path after moving the portable directory or to remove Studio's entry before deleting it.

The installer can add Studio to the current user's PATH. If another `pymss` command already exists, its registration is preserved. Use `where.exe pymss` in a new terminal to check the command source.

To add command-line support to an existing installed copy, run the new Windows installer over it once. This registers the launcher and PATH cleanup with the uninstaller. Later updates can be installed from within Studio.

## Quick start

1. **Finish onboarding.** Choose language, theme, data directory, and runtime. The Online package needs to finish installing an inference environment.
2. **Prepare a model.** Open **Models**, download a model for the target source, or import a supported custom model.
3. **Configure separation.** Open **Separate**, import audio/video files or a folder, then choose the model, output stems, directory, and format. Start with the model's default parameters.
4. **Run and review.** Select **Start Separation**, monitor progress and logs in the task queue, and audition the finished stems or open **Results**.
5. **Edit and export.** Open a result in the stem editor, adjust clips, volume, pan, and effects, save the project, and use **Export Mix** to create an audio file.

For a repeatable processing chain, open or create a workflow under **Workflows** in a separate editor window, choose files or a folder on its input nodes and directories on its output nodes, then save and run directly in the editor. Follow node progress on the canvas; edits made during execution apply to the next run. A short input can help confirm the model, device, and outputs before a larger batch.

## Preview

These previews show the main features in English and Chinese, with light and dark themes at 1920 × 1080. Click an image to view it at full size.

| Feature | Light theme | Dark theme |
| --- | --- | --- |
| Batch separation and output configuration | <a href="./images/screenshots/separate/batch/en-light.webp"><img src="./images/screenshots/separate/batch/en-light.webp" alt="Batch separation and output configuration" width="420" /></a> | <a href="./images/screenshots/separate/batch/en-dark.webp"><img src="./images/screenshots/separate/batch/en-dark.webp" alt="Batch separation and output configuration" width="420" /></a> |
| Model library and categories | <a href="./images/screenshots/models/library/en-light.webp"><img src="./images/screenshots/models/library/en-light.webp" alt="Model library and categories" width="420" /></a> | <a href="./images/screenshots/models/library/en-dark.webp"><img src="./images/screenshots/models/library/en-dark.webp" alt="Model library and categories" width="420" /></a> |
| Simple workflow editor | <a href="./images/screenshots/workflows/simple/en-light.webp"><img src="./images/screenshots/workflows/simple/en-light.webp" alt="Simple workflow editor" width="420" /></a> | <a href="./images/screenshots/workflows/simple/en-dark.webp"><img src="./images/screenshots/workflows/simple/en-dark.webp" alt="Simple workflow editor" width="420" /></a> |
| Advanced node workflows | <a href="./images/screenshots/workflows/advanced/en-light.webp"><img src="./images/screenshots/workflows/advanced/en-light.webp" alt="Advanced node workflows" width="420" /></a> | <a href="./images/screenshots/workflows/advanced/en-dark.webp"><img src="./images/screenshots/workflows/advanced/en-dark.webp" alt="Advanced node workflows" width="420" /></a> |
| Results and audio stems | <a href="./images/screenshots/results/en-light.webp"><img src="./images/screenshots/results/en-light.webp" alt="Results and audio stems" width="420" /></a> | <a href="./images/screenshots/results/en-dark.webp"><img src="./images/screenshots/results/en-dark.webp" alt="Results and audio stems" width="420" /></a> |
| Stem editing and mixing | <a href="./images/screenshots/editor/workspace/en-light.webp"><img src="./images/screenshots/editor/workspace/en-light.webp" alt="Stem editing and mixing" width="420" /></a> | <a href="./images/screenshots/editor/workspace/en-dark.webp"><img src="./images/screenshots/editor/workspace/en-dark.webp" alt="Stem editing and mixing" width="420" /></a> |

<details>
<summary>Audio tools, settings, and operation dialogs</summary>

| Feature | Light theme | Dark theme |
| --- | --- | --- |
| Multi-model ensemble configuration | <a href="./images/screenshots/separate/ensemble/en-light.webp"><img src="./images/screenshots/separate/ensemble/en-light.webp" alt="Multi-model ensemble configuration" width="420" /></a> | <a href="./images/screenshots/separate/ensemble/en-dark.webp"><img src="./images/screenshots/separate/ensemble/en-dark.webp" alt="Multi-model ensemble configuration" width="420" /></a> |
| Custom model import | <a href="./images/screenshots/models/import/en-light.webp"><img src="./images/screenshots/models/import/en-light.webp" alt="Custom model import" width="420" /></a> | <a href="./images/screenshots/models/import/en-dark.webp"><img src="./images/screenshots/models/import/en-dark.webp" alt="Custom model import" width="420" /></a> |
| Mix export | <a href="./images/screenshots/editor/export/en-light.webp"><img src="./images/screenshots/editor/export/en-light.webp" alt="Mix export" width="420" /></a> | <a href="./images/screenshots/editor/export/en-dark.webp"><img src="./images/screenshots/editor/export/en-dark.webp" alt="Mix export" width="420" /></a> |
| ASR speech recognition | <a href="./images/screenshots/tools/asr/en-light.webp"><img src="./images/screenshots/tools/asr/en-light.webp" alt="ASR speech recognition" width="420" /></a> | <a href="./images/screenshots/tools/asr/en-dark.webp"><img src="./images/screenshots/tools/asr/en-dark.webp" alt="ASR speech recognition" width="420" /></a> |
| Vocal-to-MIDI conversion | <a href="./images/screenshots/tools/midi/en-light.webp"><img src="./images/screenshots/tools/midi/en-light.webp" alt="Vocal-to-MIDI conversion" width="420" /></a> | <a href="./images/screenshots/tools/midi/en-dark.webp"><img src="./images/screenshots/tools/midi/en-dark.webp" alt="Vocal-to-MIDI conversion" width="420" /></a> |

</details>

Screenshots render the current Vue pages with isolated presentation data. Task progress, download states, and waveforms illustrate the interface and do not represent performance measurements.

## Audio tools

Open **Tools** to use these utilities independently of the separation workflow.

| Tool | Capabilities and input requirements |
| --- | --- |
| Audio conversion | Batch output to WAV, FLAC, MP3, or OGG, with sample rate, channel, and encoding settings. |
| Audio inspection | Read containers, audio streams, codec parameters, and metadata tags with FFprobe. |
| SDR evaluation | Align reference and estimated audio, then calculate per-channel SDR and SI-SDR. Requires corresponding reference audio. |
| ASR | Use FunASR presets or local models to generate TXT, JSON, and SRT. Supported languages vary by preset. |
| Vocal to MIDI | Extract pitch and note timing with GAME's native Torch model. Extract a complete GAME model archive, then select its `model.pt`. |
| Audio slicing | Analyze silence and export clips, with minimum-length, threshold, and boundary-silence settings. |
| Audio merging | Order a directory's files by name, modification time, or a regular expression, then export a WAV with consistent audio settings. |

The optional FunASR component installs on demand; ASR models download and cache on first use. The ASR tool is currently unavailable on macOS. Download a model archive from the [GAME release](https://github.com/openvpi/GAME/releases/tag/v1.0.0) linked in the MIDI tool. **Keep the complete extracted directory: `model.pt` requires `config.yaml` beside it, and language-conditioned models also require `lang_map.json`.** Do not move the weights alone. Language, output, and parameter options depend on the selected tool and model.

## Plugin marketplace

Open **Plugins** in the sidebar to browse and search the official catalog. Install and activate a Python runtime in Settings first. **Install from source** accepts a plugin name, a Git repository URL, or a local folder; repository subdirectories use `URL#path/to/plugin`.

The Installed tab shows loading errors, operations, and update checks. Marketplace plugins support update, dependency repair, and uninstall. Existing plugins in `~/.pymss/plugins` (or `PYMSS_PLUGINS_DIR`) are also listed, with files and dependencies managed outside the marketplace. Plugins run Python code with your user permissions.

Sources and additional dependencies are stored in `runtime-envs/plugins/<runtime-identity>/installed/` under the application data directory. Dependencies resolve against the active runtime with host versions constrained. Incompatible requirements fail without replacing the working plugin. Updates are staged and verified before activation. Each runtime has its own marketplace installations.

**Refresh catalog** on Browse retrieves available plugins; **Check for updates** on Installed compares installed versions. Local development sources also compare package contents to detect same-version component changes. **Open tool** on each card opens that plugin's page. Reverification in the overflow menu only checks loading status. File updates retain installed dependencies unless dependency installation is explicitly selected in the update dialog.

Plugins declare their category in `[tool.pymss.studio] category`: `convert`, `analyze`, `recognize`, or `edit`. Missing categories appear under Other. The marketplace and Tools use the same metadata, with package-owned `locales` for titles, descriptions and operation labels. Plugins contribute operations through `setup(plugin)` and require pymss operations support. Legacy capability or graph-node plugins may have no generic operations. Installation does not add dynamic nodes to the Studio workflow editor.

## Data, runtimes, and updates

### Data locations

Settings, models, outputs, projects, logs, and temporary files share a data root. Inspect actual paths under **Settings → Data Directory**; model and output directories can be configured separately.

| Distribution | Default data root |
| --- | --- |
| `PYMSS_STUDIO_DATA_ROOT` is set | The supplied path takes priority. |
| Development binary run directly from Cargo `target/debug` or `target/release` | `data/` in the project root. |
| Windows portable package with a `pymss-studio.portable` marker beside the executable | `data/` beside the executable. |
| Regular installed / other release packages | `.pymss-studio/` in the user directory, such as `%USERPROFILE%\.pymss-studio` on Windows. |

The root defaults to `settings/`, `models/`, `outputs/`, `editor-projects/`, `logs/`, and `temp/`. On macOS and Linux, writable runtime state is stored in `runtime-envs/` under this root: `active-runtime.json` selects the current core, `.overlays/` contains core updates and their dependencies, and `optional-packages/` contains separately installed components. On Windows, these paths remain under the selected runtime root's `runtime-envs/`, generally in `python-runtime/runtime-envs/` beside the installation resources. The macOS base Python environment stays inside the application bundle.

**Editor projects reference audio files by path.** Back up the associated audio as well as the project. Relink missing assets in the editor after moving or deleting original outputs. Use the application's migration workflow when changing the model directory.

### Updates and environment management

Official Windows installers and portable packages, macOS Apple Silicon applications, and Linux x64 AppImages support checking and installing software updates in **Settings → About**. Installation depends on the target release's update policy, installation location, and compatibility checks. If the application requires manual installation, use a complete package linked in the release notes.

On macOS, an application update replaces the entire `.app`, preserving user data; administrator authorization is requested if write permissions are insufficient. Move the app to `/Applications` before updating: updates are blocked from a read-only DMG or App Translocation location. A change to the fixed macOS base runtime contract requires a manual installation. Keep Linux AppImages in a directory owned and writable by your user.

Use **Settings → Updates** to update the active environment's `pymss` engine and its compatible dependencies independently of the desktop application. The selected `pymss` release determines the `pymss-core` version through its dependency requirements; Studio resolves and installs it with the engine rather than checking or updating it separately. Managed environments show a version and dependency plan before confirmation. Studio activates the new overlay after validation and can restore a compatible previous core when available. External environments rebuild the overlay without a dependency preview or an option to switch back to a previous overlay. Updates that require replacing fixed accelerator components are rejected, preserving the active runtime. Base runtime and accelerator constraints are defined in [`python/runtime-manifest.json`](./python/runtime-manifest.json).

Optional components such as FunASR use their own directories, separate from core overlays. Each external Python interpreter has its own component directory. Studio leaves older shared directories untouched. If FunASR appears uninstalled after an upgrade, reinstall it in the active environment. Installation checks compatibility with the current PyTorch version and accelerator backend. On Windows and Linux, uninstalling FunASR removes its separate component directory and any copy installed directly in the active environment; downloaded models are kept. On macOS, component operations preserve packages in the bundled base runtime; the ASR tool remains unavailable. Pip and Numba caches are stored under the data root's `temp/` directory.

On macOS, deleting `Pymss Studio.app` removes the application and bundled runtime while retaining the user data root, including settings, models, outputs, and core overlays. Removing and reinstalling the app therefore reuses retained data. Custom model/output directories and `.pymss-studio-previous-*.app` update backups beside the application must be managed separately.

## Troubleshooting

| Problem | What to check |
| --- | --- |
| Model absent from the separation page | Only downloaded models that support inference appear. Check download status, model support, and runtime readiness, then refresh the model list. |
| GPU missing or inference fails | Confirm the active backend, GPU/driver support, and model compatibility. Compare with CPU inference and inspect task logs. |
| Insufficient GPU or system memory | Keep task concurrency at 1 initially. Reduce batch or chunk size where supported; parameter meanings vary between architectures. |
| Runtime or model download fails | Check download source, method, and proxy under **Settings → Defaults**. Runtime installation also offers a PyPI mirror selector. Retry after confirming connectivity. |
| ASR or MIDI cannot start | Check FunASR installation and ASR model source. For GAME, use the complete extracted directory and check for `config.yaml` and, where needed, `lang_map.json` beside the weights. |
| Missing project assets | Check whether audio files moved or were deleted, relink them in the editor, and save the project again. |
| Update fails or a new version behaves unexpectedly | Record version, package type, and errors; read the release notes. Back up projects and settings before manually installing a complete package. |

With developer mode enabled, open **Diagnostics → Logs** to filter by source, level, or task. Studio, Worker, pymss, and external tools have separate source badges. Warnings and errors are highlighted, with expandable tracebacks, code locations, and context. Task, workflow node, download, and installation logs use the same presentation.

Launching the application from a command prompt or terminal also produces readable console logs. Supported terminals use colors for levels and sources; redirected output and `NO_COLOR` omit color codes. Application log files contain one JSON record per line, while historical text in cumulative logs remains readable without conversion.

**Diagnostics → Generate diagnostic report** writes `latest-diagnostic-report.md` with build/session details, recent page and tool visits, operation requests and outcomes, separation parameters, workflow batch/node correlations, task history and graph summaries, editor project/export summaries, model downloads, cached runtime probes, and update events. Requests are captured before validation or worker startup, preserving the selected feature and parameters when an environment is missing or process creation fails.

The report distinguishes observations from this process and saved snapshots, including their observation/save times. Generation does not rerun environment probes or scan media files. It retains at most 24 recent operations and 12 historical tasks, prioritizing active and failed tasks; fields, collections, store reads, and report sections have explicit limits and omission/unavailability notes. Request and configuration summaries use allow-lists and omit transcript text, audio contents, arbitrary graph text, and proxy addresses. Errors and log tails can still contain custom names and paths; review them before sharing.

Automatic error reports coalesce errors within a five-second interval and write the latest error and traceback afterward. Pending errors are flushed before normal application exit. Clearing logs cancels older pending reports.

If no window appears at startup, exit any existing Pymss Studio process, open CMD in the installation directory, and enable verbose logging before the interface loads:

```cmd
start "" /b /wait "Pymss Studio.exe" --debug
```

To save console output, run `start "" /b /wait "Pymss Studio.exe" --debug > "%TEMP%\pymss-startup.log" 2>&1`. The flag enables verbose Studio and Worker logs for this process without changing the saved developer mode setting. A subsequent launch without the flag uses the original logging level. Exit an existing process before relaunching with the flag. On macOS and Linux, pass `--debug` directly to the application executable.

For unresolved issues, include application version and package type, OS version, GPU model, separation model, reproduction steps, and relevant log excerpts in [GitHub Issues](https://github.com/pymss-project/pymss-studio/issues). Remove personal paths, proxy credentials, and other sensitive information from logs before sharing.

## Development and verification

### Prerequisites

- Node.js 22, matching CI, and `pnpm@10.33.2`.
- Rust stable / Cargo and [Tauri's platform prerequisites](https://v2.tauri.app/start/prerequisites/): C++ build tools and WebView2 on Windows, Xcode Command Line Tools on macOS, and the appropriate WebKitGTK/system libraries on Linux.
- Python 3.12. Audio features use media tools such as FFmpeg / FFprobe; release scripts stage these tools for packaged builds.

```bash
git clone https://github.com/pymss-project/pymss-studio.git
cd pymss-studio
pnpm install --frozen-lockfile
```

For a first full desktop development session on Windows, prepare bootstrap Python, then install and activate an inference environment through onboarding or **Settings → Runtime**. Initial installation needs network access, and download size depends on the backend. The commands below prepare only the bootstrap interpreter. On Linux, install an inference environment through onboarding or **Settings → Runtime**. On macOS, prepare a compatible inference runtime separately or reuse a prepared bundled runtime. Download model weights separately in the model library.

Windows PowerShell:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install "requests[socks]>=2.32,<3"
$env:PYMSS_STUDIO_PYTHON = (Resolve-Path .\.venv\Scripts\python.exe).Path
pnpm tauri dev
```

macOS / Linux:

```bash
python3.12 -m venv .venv
.venv/bin/python -m pip install "requests[socks]>=2.32,<3"
export PYMSS_STUDIO_PYTHON="$PWD/.venv/bin/python"
pnpm tauri dev
```

You can reuse an existing bundled runtime or activated environment. Overriding bootstrap Python does not force replacement of an active inference environment. Media features in development also need FFmpeg / FFprobe on `PATH` or in a prepared tools directory.

### Commands

`python/plugin-manifest.json` declares the official repository and an optional preinstallation list. The default list is empty: Studio builds do not fetch plugin sources, and users choose tools from the marketplace. Opening Tools without installed plugins shows an installation entry. Existing installed and disabled plugins are preserved.

For local plugin development, build the plugin checkout and select its source through Diagnostics → Plugin source. Install or update the desired packages through the marketplace. Optional offline distributions may fill the preinstallation list and run `pnpm plugins:prepare --release`; pin the build `ref` to a commit. Prepared plugin files are ignored build resources. `pnpm plugins:prepare --check` verifies resource integrity without network access.

The project defaults to its configured remote repository, including during desktop development. For temporary debugging on one machine, enable developer mode and use Diagnostics → Plugin sources to select a local checkout or edit the remote URL and catalog branch. Overrides are stored only in that machine's application settings as `plugin-source.json` and apply while developer mode is enabled. Restoring defaults clears the saved override. Explicit environment overrides still apply, with `PYMSS_PLUGINS_REGISTRY` taking precedence.

| Command | Purpose |
| --- | --- |
| `pnpm dev` | Frontend server on port `1420` for UI development and browser previews. |
| `pnpm tauri dev` | Full desktop application with frontend hot reload and Rust / Python orchestration. |
| `pnpm build` | TypeScript checks and the frontend production build. |
| `pnpm plugins:prepare` | Prepare configured offline plugin resources, reusing a verified snapshot. |
| `pnpm tauri build` | Desktop build; runs the frontend build first. A complete inference runtime must be prepared separately. |
| `pnpm test` / `pnpm test:frontend` | Frontend logic tests. |
| `pnpm test:python` | Python Worker module tests. |
| `pnpm test:python:files tests/python/test_runtime_external.py` | Run one or more Python test files by path. |
| `pnpm test:python:fast` / `pnpm test:python:packaging` | Run regular tests or the offline installation tests that create virtual environments. |
| `python tests/manual/run_ui_smoke.py select` | With `pnpm dev` running, use Playwright to check selectors. The other groups are `accessibility` and `rocm`. |
| `pnpm test:rust` | Rust backend tests. |
| `pnpm test:all` | Run the three layers sequentially after preparing their dependencies. |

CI uses Node.js 22, Python 3.12, and Rust stable. Pushes and pull requests select checks based on the changed files. Test-only changes run the affected tests where possible. Manual and weekly runs, global build configuration changes, and unknown scopes run all checks. Stable releases and prereleases require a successful full CI run before publication.

<details>
<summary>Python Worker debugging and environment variables</summary>

Use a dedicated Python 3.12 environment for standalone Worker debugging. Prepare compatible Torch and `pymss` dependencies for the selected backend first. [`python/requirements.txt`](./python/requirements.txt) describes Worker development dependencies; [`python/requirements-ci.txt`](./python/requirements-ci.txt) describes CI test dependencies. Managed application environments follow the runtime manifest.

```bash
python python/worker.py --help
python python/worker.py env_info
python python/worker.py list_models --payload '{}'
```

These commands use the terminal's current Python interpreter, rather than automatically selecting the desktop application's active environment. Use the bundled or active environment's Python path when verifying a release package.

| Variable | Purpose |
| --- | --- |
| `PYMSS_STUDIO_DATA_ROOT` | Override the application data root. |
| `PYMSS_STUDIO_PYTHON` | Override bootstrap Python. Without an override, the backend tries the bundled runtime, then system `python` on Windows or `python3` elsewhere. Inference may still use an activated environment. |
| `PYMSS_STUDIO_DEFAULT_OUTPUT_DIR` | Worker output fallback when none is specified; the desktop application passes its configured output directory to the Worker. |

</details>

<details>
<summary>Architecture, repository layout, and releases</summary>

| Layer | Stack and responsibilities |
| --- | --- |
| Frontend | Vue 3, TypeScript, Vite, Pinia, Vue Router, Vue I18n, and Naive UI; workflow node editing uses LiteGraph. |
| Desktop backend | Tauri v2 and Rust for dialogs, process orchestration, persistence, updates, and windows. |
| Worker | Python JSON protocol for models, inference, workflows, and audio processing. |
| Separation engine | External `pymss` / `pymss-core` packages. This repository integrates the desktop application rather than implementing core separation algorithms. |

```mermaid
flowchart LR
  UI[Vue / Naive UI] --> API[Tauri / Rust]
  API --> Worker[Python Worker]
  Worker --> Core[pymss / pymss-core]
  Core --> Audio[Separated stems]
  Audio --> Editor
  UI --> Editor[Stem editing and mix export]
```

```text
.
├── src/                   # Views, components, stores, workflows, tools, and i18n
├── src-tauri/             # Rust backend, desktop configuration, and bundled resources
├── python/                # Worker, audio modules, and runtime manifest
├── tests/                 # Frontend/Python tests, manual checks, and fixtures
├── scripts/               # Runtime preparation and release checks
├── .github/workflows/     # CI and Windows/macOS release pipelines
├── installer/             # Windows installer resources
└── images/screenshots/    # English/Chinese light/dark screenshots
```

Windows releases prepare bootstrap Python and a backend environment, build the Tauri executable, stage the Worker/runtime/media tools, and create installers and portable archives. macOS releases prepare arm64 MLX and media tools before creating a DMG.

```powershell
./scripts/prepare-python-runtime.ps1 -Variant cuda -InitialBackend cuda
./scripts/prepare-python-runtime.ps1 -Variant default -InitialBackend cpu
```

These are alternative runtime preparation examples; select one rather than running them sequentially. Preparation writes `python-runtime/`, requires network access, and involves large downloads. See the [Windows](./.github/workflows/release-windows.yml), [macOS](./.github/workflows/release-macos.yml), and [Linux](./.github/workflows/release-linux.yml) workflows for staging, signing, and validation. The [unified release workflow](./.github/workflows/release.yml) selects public assets and uploads complete packages to distribution mirrors.

</details>

## Future directions

- Continue improving Intel / AMD model compatibility, runtime validation, and packaging.
- Explore iOS / Android GPU and NPU inference. Mobile support is a future research direction; no mobile application release is currently provided.

## Community and contributing

Use [GitHub Issues](https://github.com/pymss-project/pymss-studio/issues) for bug reports and [GitHub Discussions](https://github.com/pymss-project/pymss-studio/discussions) for features and usage discussions. Chinese-speaking users can also join the [Pymss Studio community group](https://qm.qq.com/q/YLLou4NucE).

See [CONTRIBUTING.md](./CONTRIBUTING.md) for contribution options and the current policy on external pull requests. Reproduction reports, compatibility checks, documentation, and shared usage experience help improve the project.

## Friendly links

- [LINUX DO](https://linux.do/): A new ideal community.

## License

Pymss Studio is licensed under the GNU Affero General Public License v3.0. See [LICENSE](./LICENSE). Dependencies, model weights, and third-party tools retain their own licenses and usage terms.
