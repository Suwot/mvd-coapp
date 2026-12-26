<div align="center">

# MAX Video Downloader – CoApp

Native companion application for MAX Video Downloader.<br>
Powered by FFmpeg. Available for macOS, Windows and Linux.

[![Download CoApp](https://img.shields.io/badge/Download_CoApp-238636?style=for-the-badge&logo=github&logoColor=white)](https://github.com/Suwot/mvd-coapp/releases/latest)
[![Install Extension](https://img.shields.io/badge/Install_Extension-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/max-video-downloader-%E2%80%93-do/kjinbaahkmjgkkedfdgpkkelehofieke?utm_source=github&utm_medium=readme)

[![Release](https://img.shields.io/github/v/release/Suwot/mvd-coapp)](https://github.com/Suwot/mvd-coapp/releases)
![Downloads](https://img.shields.io/github/downloads/Suwot/mvd-coapp/total)
[![License](https://img.shields.io/badge/License-GPL--3.0-blue)](LICENSE.txt)

[Overview](#overview) · [Installation](#installation) · [Architecture](#architecture) · [Development](#development) · [License](#license)

</div>

## Overview

CoApp extends the capabilities of the MAX Video Downloader browser extension by providing native media processing and direct access to the local filesystem.

- Download HLS, MPEG-DASH and direct media files.
- Record live streams.
- Extract video, audio and subtitle tracks.
- Combine multiple tracks into a single media file.
- Process encrypted streams without DRM.
- Save media directly to your chosen destination.

All media processing takes place locally on your computer. CoApp itself does not require an account, subscription or remote processing service.

CoApp is an optional companion application, not a standalone video downloader. It communicates with the browser extension through Chrome's native messaging interface.

## Installation

Install the [MAX Video Downloader browser extension](https://chromewebstore.google.com/detail/max-video-downloader-%E2%80%93-do/kjinbaahkmjgkkedfdgpkkelehofieke?utm_source=github&utm_medium=readme), then download CoApp for your operating system and processor.

Prebuilt packages include everything required for native media processing. No separate Node.js or FFmpeg installation is necessary.

| Platform | System requirements | Download |
| :--- | :--- | :--- |
| **macOS** – Apple Silicon | macOS 11+ | [DMG](https://github.com/Suwot/mvd-coapp/releases/latest/download/mvdcoapp-mac-arm64.dmg) |
| **macOS** – Intel | macOS 10.15+ | [DMG](https://github.com/Suwot/mvd-coapp/releases/latest/download/mvdcoapp-mac-x64.dmg) |
| **macOS** – Intel Legacy | macOS 10.10 target¹ | [DMG](https://github.com/Suwot/mvd-coapp/releases/latest/download/mvdcoapp-mac10-x64.dmg) |
| **Windows** – x64 | Windows 10+ | [EXE](https://github.com/Suwot/mvd-coapp/releases/latest/download/mvdcoapp-win-x64.exe) |
| **Windows** – ARM64 | Windows 10+ | [EXE](https://github.com/Suwot/mvd-coapp/releases/latest/download/mvdcoapp-win-arm64.exe) |
| **Windows** – Legacy x64 | Windows 7 SP1 target¹ | [EXE](https://github.com/Suwot/mvd-coapp/releases/latest/download/mvdcoapp-win7-x64.exe) |
| **Linux** – x64 | glibc 2.17+ | [TAR.GZ](https://github.com/Suwot/mvd-coapp/releases/latest/download/mvdcoapp-linux-x64.tar.gz) |
| **Linux** – ARM64 | glibc 2.28+ | [TAR.GZ](https://github.com/Suwot/mvd-coapp/releases/latest/download/mvdcoapp-linux-arm64.tar.gz) |

¹ The compatibility baselines are build targets. The v1.15.0 installers still use a Swift CoreMedia dependency on legacy Intel macOS and require the Universal CRT update on Windows 7 SP1.

### macOS

Open the downloaded DMG and move `mvdcoapp.app` to Applications.

The application uses ad-hoc signing. After downloading the official package, run the following command in Terminal to remove its quarantine attribute and launch it:

```bash
xattr -dr com.apple.quarantine "/Applications/mvdcoapp.app" && open "/Applications/mvdcoapp.app"
```

### Windows

Run the downloaded EXE installer and follow the installation instructions.

### Linux

For automatic installation, run:

```bash
curl -sSLf https://github.com/Suwot/mvd-coapp/releases/latest/download/install.sh | bash
```

Alternatively, download and extract the appropriate TAR.GZ package and follow the included README.

The installation script is available for inspection [here](resources/linux/install.sh).

### Usage

After installation, return to the browser extension. CoApp is launched automatically by the browser when native processing is required. You do not need to keep a separate application window open.

Previous versions, installation packages and release checksums are available under [Releases](https://github.com/Suwot/mvd-coapp/releases).

---

## Architecture

The browser extension handles media detection, stream interpretation, FFmpeg command construction, download scheduling and the user interface.

The extension and CoApp use one current media execution contract. Extension requires minimum CoApp version, varied by the extension version, and shows its update notice when it's under minimum target. Automatic engine selection can use WASM when available.

CoApp reads FFmpeg stderr incrementally and bounds semantic records to 16 Ki UTF-16 code units. It collects up to 64 Ki UTF-16 code units of input headers, durations and streams across inputs until stream mapping, output or completion. Preview and analysis return that metadata in `inputDescription`. Downloads send it once with the cumulative `ffmpeg` progress observations. Changed observations are sent every 500 ms with a trailing flush before completion.

Download completion carries the final observations and `ffmpeg.stats`, independently of the 32 KiB diagnostic stderr tail. CoApp detects overwrite refusal and missing streams while reading stderr. The extension reads metadata exclusively from `inputDescription`. FFmpeg stdout is discarded. If an image exceeds the native message budget after accounting for metadata and diagnostics, CoApp returns `EOVERFLOW` with the input description and stderr.

CoApp handles native execution, process lifecycle, direct HTTP transfers and filesystem operations.

```mermaid
flowchart TD
    A["MAX Video Downloader"]
    B["CoApp · Native messaging host"]
    C["FFmpeg"]
    D["HTTP downloader"]
    E["Native filesystem helpers"]
    F["Local filesystem"]

    A <-->|Commands, progress, results| B
    B --> C
    B --> D
    B --> E
    C --> F
    D --> F
    E --> F
```

CoApp is written in Node.js, bundled with esbuild and packaged into a standalone executable using Vercel `pkg`. Native helpers provide platform-specific functionality such as file selection and disk-space reporting.

The extension and FFmpeg build infrastructure are maintained separately from this repository.

## Development

### Repository structure

```text
src/                 Native messaging host
tools/               Native helpers and toolchain configuration
resources/           Installer templates and platform resources
scripts/             Target definitions, verification and release utilities
tests/               Regression tests and reusable fixtures
bin/                 Supplied FFmpeg binaries and cached native helpers
build/               Generated native executables
dist/                Generated distribution packages
build-coapp.sh       Build, verification and release entry point
```

### Environment setup

Source-level development requires Git, Node.js 22 or newer and npm. Native builds additionally require Bash and the appropriate platform toolchains.

```bash
git clone https://github.com/Suwot/mvd-coapp.git
cd mvd-coapp
npm ci
npm test
```

The source-level test suite does not require FFmpeg, Docker or native compilers.

### Native build requirements

CoApp packages supplied FFmpeg binaries. It does not compile or download FFmpeg itself.

Provide the customized FFmpeg executables for the targets you intend to build:

```text
bin/
├── mac-arm64/ffmpeg
├── mac-x64/ffmpeg
├── win-arm64/ffmpeg.exe
├── win-x64/ffmpeg.exe
├── linux-arm64/ffmpeg
└── linux-x64/ffmpeg
```

The legacy macOS and Windows targets share their FFmpeg inputs with the corresponding modern x64 targets.

The supplied binaries must match the expected architecture, FFmpeg version and compatibility requirements. They are validated before packaging and remain unchanged during the build.

Native helpers are compiled and cached automatically.

The full cross-platform build environment is based on macOS with the required cross-compilation and packaging tools.

| Platform | Build and verification tools | Distribution tools |
| :--- | :--- | :--- |
| macOS | Xcode Command Line Tools, `otool` | `create-dmg`, `hdiutil`, `plutil`, `codesign` |
| Windows | LLVM-MinGW, `llvm-readobj` | NSIS (`makensis`) with UAC plugin, `7zz` |
| Linux | Docker, GNU `readelf` | `tar` |

All native builds also require the `file` utility.

Use `npm ci` for the locked JavaScript build tools. Platform toolchains and installer utilities are external prerequisites. The build checks the selected targets and reports missing executables together before compilation. The Homebrew command in that report covers the missing tools that have a known formula.

`build` and `dist` check that the Docker daemon is reachable before starting any target when the selection includes Linux. Artifact verification can run with Docker stopped.

Windows distribution and verification require a 7-Zip executable that can extract NSIS installers. On macOS, install `7zz` with `brew install sevenzip`. Use `SEVEN_ZIP` to point to a compatible executable with a different name or location.

Windows distribution preflight uses `makensis` to check that it can include `UAC.nsh` and resolve the matching `UAC.dll` plugin before any selected target starts.

For Linux targets on macOS, install binutils with `brew install binutils`. The build can locate Homebrew's keg-only `readelf` without adding the binutils directory to `PATH`.

On macOS 27, `create-dmg` can emit deprecation warnings from its `hdiutil` calls. The build shows these warnings and still verifies the resulting disk image.

<details>
<summary>Toolchain configuration</summary>

| Environment variable | Description |
| :--- | :--- |
| `LLVM_MINGW_ROOT` | LLVM-MinGW installation directory. Default: `/opt/llvm-mingw`. |
| `MACOS_SDK` | SDK name for `xcrun` when compiling macOS helpers. Default: `macosx`. The deployment floor comes from the target configuration. |
| `LLVM_READOBJ` | Override the Windows binary inspection executable. |
| `READELF` | Override the ELF inspection executable, e.g. `greadelf` on macOS. |
| `SEVEN_ZIP` | Override the NSIS extraction executable. |

Linux helper compilation uses the repository's Docker recipes based on Oracle Linux 7/devtoolset-10 and the Debian 10 main and security archives. The Linux helper cache uses the compiler image's filesystem layers and configuration, so changes to BuildKit provenance timestamps alone do not invalidate it.

Linux packages use the inherited D-Bus session address. The packager may warn about the unbundled `x11` module referenced by dbus-next's unused discovery path.

Shared Intel macOS and Windows x64 helpers are compiled against the oldest compatibility baseline required by their consumers.

The Windows x64 helpers link to the OS-provided MSVCRT, using LLVM-MinGW's `msvcrt-os` import library. Windows ARM64 can use UCRT. The Intel macOS helpers target 10.10 and Apple Silicon helpers target 11. The AppKit picker guards newer API calls against the deployment floor.

Helper caches are invalidated automatically when relevant source files, toolchains, compiler flags, compatibility baselines or embedded Windows versions change.

</details>

### Commands

All commands are executed from the repository root.

| Command | Description |
| :--- | :--- |
| `npm test` | Run source-level regression and verification tests. |
| `./build-coapp.sh build [target]` | Build and validate native executables. |
| `./build-coapp.sh dist [target]` | Build and verify distribution packages. |
| `./build-coapp.sh verify [target]` | Inspect existing distribution packages. |
| `./build-coapp.sh publish` | Publish or replace verified GitHub release assets. |
| `./build-coapp.sh scan` | Request VirusTotal reports for release URLs. |
| `./build-coapp.sh --help` | Display available commands and targets. |

The `build`, `dist` and `verify` commands accept any of the following targets, or `all` to process every target. Omitting the target selects the current operating system and architecture.

| Target | Embedded Node.js | Compatibility baseline |
| :--- | :--- | :--- |
| `mac-arm64` | 18.5.0 | macOS 11 |
| `mac-x64` | 18.5.0 | macOS 10.15 |
| `mac10-x64` | 12.22.11 | macOS 10.10 target |
| `win-arm64` | 18.5.0 | Windows 10 |
| `win-x64` | 18.5.0 | Windows 10 |
| `win7-x64` | 12.22.11 | Windows 7 SP1 |
| `linux-arm64` | 18.5.0 | glibc 2.28 |
| `linux-x64` | 18.5.0 | glibc 2.17 |

Target configuration is maintained in [`scripts/targets.json`](scripts/targets.json).

For example, to build a Windows x64 installer:

```bash
./build-coapp.sh dist win-x64
```

Native executables are written to `build/<target>/`, and distribution packages to `dist/`.

`build` and `dist` use the same `--clean` rules after preflight:

- With `all`, remove `build/`, `dist/`, and all contents of each configured `bin/<platform>/` directory except the supplied `ffmpeg` binary (`ffmpeg.exe` on Windows).
- With a single target, remove its `build/<target>/` directory, its package for the current version in `dist/`, and the release record and checksums. Clear that target’s shared `bin/<platform>/` directory, preserving the supplied FFmpeg binary. Other targets’ builds and packages are kept.

The build recompiles helpers once per selected platform. Use `dist` to recreate packages. From the parent workspace, use `npm run build:all -- --clean`, `npm run dist:all -- --clean`, or the corresponding single-target script, such as `npm run build:win-x64 -- --clean`.

Targets run sequentially after preflight. The final summary shows which targets completed, which stage failed or was interrupted, and which targets were skipped. For `dist`, it reports native builds and retained verified packages separately.

Build and distribution output shows the stage and target alongside live tool output. CoApp uses cyan for stages, green for success, yellow for warnings and skipped checks, and red for errors in interactive terminals. Set `NO_COLOR=1` to disable CoApp's colors.

### Build verification

The shared verifier checks executable formats, processor architectures, embedded runtime versions, FFmpeg identity, deployment targets, library dependencies, package contents and binary integrity.

A native messaging handshake with the exact packaged build target and verified binary inventory, disk-space query through the packaged helper, and real FFmpeg output are checked when the packaged host can execute in the current environment. The disk-space and FFmpeg checks use a Unicode destination.

Static inspection and runtime execution are reported separately. Static checks do not establish runtime compatibility with every supported operating system.

Required Swift libraries fail verification for macOS 10.10, and UCRT imports fail verification for Windows 7. Verification covers supplied FFmpeg, the packaged host and helpers, and the Windows installer executable and plugins. Rebuild a rejected FFmpeg input in the FFmpeg builder for the target before packaging it.

### Testing

```bash
npm test
```

The source-level suite covers native messaging, HTTP downloads, filesystem reservations, process lifecycle, diagnostics and release verification.

<details>
<summary>Packaged runtime and platform-specific tests</summary>

#### Packaged runtime

Run the regression suite against a built native host and its bundled FFmpeg:

```bash
MVD_TEST_COAPP="$PWD/build/mac-arm64/mvdcoapp" \
MVD_TEST_FFMPEG="$PWD/build/mac-arm64/ffmpeg" \
npm test
```

Adjust the executable paths for the selected platform.

These tests exercise real FFmpeg execution, overwrite handling, direct output, recording and graceful Stop.

To test the current source with real FFmpeg, set `MVD_TEST_FFMPEG` alone. The suite builds its temporary native host from source.

#### Linux platform tests

```bash
MVD_TEST_LINUX_PLATFORM=1 \
MVD_TEST_COAPP=/path/to/mvdcoapp \
node --test tests/linux-platform.test.js
```

These fixtures cover installer behavior, desktop portals, filesystem operations and disk-space reporting.

Run installer action tests as an ordinary user. Portal tests require `dbus-daemon`.

Set `MVD_TEST_SYSTEM_INSTALL=1` only as root inside a disposable Linux environment to test system-wide registration and ordinary-user isolation.

Native desktop interactions, including picker focus, confirmation and cancellation, require separate validation on the relevant desktop.

</details>

### Release workflow

Build and verify the complete release set:

```bash
npm test
./build-coapp.sh dist all
```

Each verified package is moved into `dist/` immediately, so it remains available if a later target fails or the run is interrupted. `dist all` invalidates the previous release record before rebuilding and seals the release set only after every target succeeds in that invocation. A successful full run produces all eight packages, the Linux installation script, `CHECKSUMS.sha256` and a local release verification record.

Inspect existing distributions without rebuilding:

```bash
./build-coapp.sh verify all
```

When available, the release record or checksum manifest is also checked.

Publish the release:

```bash
./build-coapp.sh publish
```

Publication requires an authenticated GitHub CLI (`gh`), committed source code and a valid full release record. The upload log shows each asset's name and size as its transfer starts. Existing assets for the same version can be replaced.

Run `dist all` again after a partial run or when relevant inputs or release artifacts change. Building individual distributions also invalidates the release record. Packages from separate invocations cannot be combined into a publishable release.

<details>
<summary>Publication and VirusTotal configuration</summary>

| Environment variable | Description |
| :--- | :--- |
| `RELEASE_REPO` | Override the GitHub release repository. |
| `VT_API_KEY` | VirusTotal API key. |
| `SCAN_ON_PUBLISH` | Scan release URLs after publication. Default: `1`. Set to `0` to disable. |

Variables can be supplied through the environment or a local `.env` file.

After upload, VirusTotal is asked to rescan the public download URLs. The scan lists each asset as its check starts and highlights flags and missing reports from the last saved URL results, which may predate the upload.

VirusTotal scanning can also be invoked independently:

```bash
./build-coapp.sh scan
```

Never commit API keys or credentials.

</details>

## Runtime behavior

CoApp manages native process execution, download reservations, filesystem access, cancellation, timeouts and resource cleanup.

FFmpeg writes directly to the selected destination, respecting the extension's overwrite authorization. Live recordings are visible on disk during execution, and graceful Stop allows FFmpeg to finalize the available output.

Save As suggests an available filename in the initial folder, using the last selected or configured folder when it exists. Otherwise it uses Downloads when available, then the home folder. The suggestion leaves the filename editable and creates no reservation. The picker handles overwrite confirmation, and the download resolves its destination when it starts.

`chooseDirectory` and `chooseSaveLocation` return `isAutoFallback: false` after a confirmed, writable selection. Cancellation returns `cancelled: true` and `key: "USER_CANCELLED"` without a destination. Callers can send `params.allowFallback: false` to get a failure without a destination. Omitting the option permits automatic fallback for compatibility. An automatic result is always marked `isAutoFallback: true`, including on Linux without a desktop picker. Both failed and automatic results carry `pickerFailure` with the failing stage and code, plus a helper exit code or signal when known. The original error remains available in the local native log.

Direct HTTP downloads validate the response and wait for incoming data before opening an approved replacement. Partial HTTP responses are accepted only when they represent the complete requested file.

### Diagnostics and privacy

The host adds optional diagnostic observations to existing handshake, tool, download, disk-space and picker messages. The handshake uses the existing file checks to describe configured paths and carries build metadata extracted by release verification. Mach-O UUIDs identify the linked image across signing. PE and ELF file hashes identify the packaged inputs. The host launches no binary probes and does not hash installed files at runtime. Successful execution, failure and cancellation are reported by the operation that observes them.

Media processing and persistent diagnostic logging take place locally.

Logs are rotated and restricted to the local user account where supported by the operating system. Local logs are not automatically uploaded through extension feedback.

Diagnostic logs may contain FFmpeg arguments, URLs, request headers, credentials, manifests and filesystem information. Review them before sharing them publicly.

## License

Copyright (c) 2026 Rostislav Alyaev.

Licensed under the **GNU General Public License v3.0 only (GPL-3.0-only)**.

See [LICENSE.txt](LICENSE.txt) for details.
