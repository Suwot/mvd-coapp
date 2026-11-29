# MAX Video Downloader – CoApp

Companion application for the MAX Video Downloader browser extension. Solo-developed and maintained to outperform all current market alternatives.

- Downloads both HLS and DASH streams 
- Records live streams
- Extracts audio / subs from source
- Muxes multiple tracks into one file
- Handles encrypted streams (non-DRM)
- 100% local processing, no payments, accounts or whatever

You'll love it.

---

## Installation

### Step 1: Install Browser Extension

<table>
<tr>
<td align="center" width="200">
<img src="https://raw.githubusercontent.com/alrra/browser-logos/master/src/chrome/chrome_48x48.png" width="48" height="48" alt="Chrome"><br>
<strong>Chrome Web Store</strong><br>
<a href="https://chromewebstore.google.com/detail/max-video-downloader-%E2%80%93-do/kjinbaahkmjgkkedfdgpkkelehofieke?utm_source=github&utm_medium=readme">
<img src="https://img.shields.io/badge/INSTALL_NOW-4285F4?style=for-the-badge&logo=google-chrome&logoColor=white" alt="Install">
</a>
</td>
<td align="center" width="200">
<img src="https://raw.githubusercontent.com/alrra/browser-logos/master/src/edge/edge_48x48.png" width="48" height="48" alt="Edge"><br>
<strong>Edge Add-ons</strong><br>
<img src="https://img.shields.io/badge/COMING_SOON-cccccc?style=for-the-badge&logo=microsoft-edge&logoColor=999999" alt="Coming Soon">
</td>
<td align="center" width="200">
<img src="https://raw.githubusercontent.com/alrra/browser-logos/master/src/firefox/firefox_48x48.png" width="48" height="48" alt="Firefox"><br>
<strong>Firefox Add-ons</strong><br>
<img src="https://img.shields.io/badge/COMING_SOON-cccccc?style=for-the-badge&logo=firefox&logoColor=999999" alt="Coming Soon">
</td>
</tr>
</table>

### Step 2: Install CoApp

#### macOS
*   **Apple Silicon (M1-M4)**: [Download DMG](https://github.com/Suwot/mvd-coapp/releases/latest/download/mvdcoapp-mac-arm64.dmg) — macOS 11+
*   **Intel x64**: [Download DMG](https://github.com/Suwot/mvd-coapp/releases/latest/download/mvdcoapp-mac-x64.dmg) — macOS 10.15+
*   **Legacy Intel**: [Download DMG](https://github.com/Suwot/mvd-coapp/releases/latest/download/mvdcoapp-mac10-x64.dmg) — macOS 10.10+

**Run this command in Terminal after moving the app to Applications:**
```bash
xattr -dr com.apple.quarantine "/Applications/mvdcoapp.app" && open "/Applications/mvdcoapp.app"
```

#### Windows
*   **Windows x64**: [Download Installer](https://github.com/Suwot/mvd-coapp/releases/latest/download/mvdcoapp-win-x64.exe) — Windows 10+
*   **Windows ARM64**: [Download Installer](https://github.com/Suwot/mvd-coapp/releases/latest/download/mvdcoapp-win-arm64.exe) — Windows 10+
*   **Windows 7**: [Download Installer](https://github.com/Suwot/mvd-coapp/releases/latest/download/mvdcoapp-win7-x64.exe) — Windows 7 SP1 with the [Universal C Runtime update](https://support.microsoft.com/en-us/help/2999226)

#### Linux
**Either one-liner installation:**
```bash
curl -sSLf https://github.com/Suwot/mvd-coapp/releases/latest/download/install.sh | bash
```
**Or manual packages:**
*   **Linux x64**: [Download TAR.GZ](https://github.com/Suwot/mvd-coapp/releases/latest/download/mvdcoapp-linux-x64.tar.gz) — glibc 2.17+
*   **Linux ARM64**: [Download TAR.GZ](https://github.com/Suwot/mvd-coapp/releases/latest/download/mvdcoapp-linux-arm64.tar.gz) — glibc 2.28+

---

## For Developers

The CoApp is a Node.js-based native messaging host bundled with static FFmpeg and native filesystem helpers.

### Build Commands
The `build-coapp.sh` script manages the lifecycle across 8 targets.

```bash
./build-coapp.sh build <target|all>
./build-coapp.sh dist <target|all>
./build-coapp.sh publish
```

**Supported Targets:**
`win-x64`, `win-arm64`, `win7-x64`, `mac-x64`, `mac-arm64`, `mac10-x64`, `linux-x64`, `linux-arm64`

### Technical Stack
*   **Bundling**: ESBuild for transpilation and minification.
*   **Packaging**: @yao-pkg/pkg for creating single-file binaries.
*   **Helpers**: `mvd-diskspace` probes disk space. `mvd-fileui` owns native file dialogs on Windows and macOS. On macOS it runs the AppKit save and folder panels as an activatable accessory process and reports the selected path on stdout, or exits with code 1 on cancel.
    Native helpers are copied from `bin/<platform>/` into `build/<target>/`. Delete a cached helper from `bin/` to force recompilation after a source change.
    Both macOS x64 targets use helpers built for macOS 10.10. Both Windows x64 targets share the same Windows 7-compatible helpers. On macOS, regenerate Linux disk-space helpers inside the matching FFmpeg builder containers before running `./build-coapp.sh dist all`. Use the x86-64 legacy image with devtoolset-10 and the ARM64 Debian 10 image. The distribution command builds each target before packaging it and fails on missing or wrong-architecture binaries.
*   **FFmpeg**: Static builds bundled for each platform to ensure zero-dependency operation.

Funnel designed for building from macOS on ARM with full cross-platform parity.

### Native worker contract

The browser extension selects media, builds FFmpeg arguments, and schedules work. **mvd-coapp** consumes those commands, executes them with the bundled tools, and returns the existing progress and completion messages.

CoApp reserves the destination before preparation, including directory aliases and case collisions. FFmpeg writes to the selected destination, using the extension’s overwrite authorization, so live output is visible during recording and graceful Stop finalizes that file. Direct HTTP downloads validate the response and wait for body data before opening an approved replacement. They request whole files and accept a 206 response only when its range covers the full representation and its body matches that range.

Interactive Stop gives FFmpeg time to finalize output. Tool timeouts and explicit host shutdown wait for child termination before releasing staged input or reporting completion. Host replies stay within the native messaging frame limit.

Run `node --test tests/*.test.js` from the **mvd-coapp** repository root. Set `MVD_TEST_FFMPEG` to a bundled FFmpeg executable to verify recording Stop and replacement with real media. Set `MVD_TEST_COAPP` to a packaged host to run the same fixture against its embedded Node runtime.

On Linux, the install notice defaults to OK and offers an explicit Uninstall choice. Closing the notice leaves browser registration in place. Uninstallation is also available through `mvdcoapp --uninstall`.

Persistent diagnostics are local and can include complete requests, FFmpeg arguments, credentials, URLs, and manifests. Logs rotate and omit repetitive progress and embedded preview bodies. POSIX log files are owner-only. Linux keeps logs and previews in a per-user directory, with Snap using its existing user cache. On Windows, log access follows the permissions of the user’s temporary directory. Extension feedback uses a separate payload.

---

## License
Copyright (c) 2026 Rostislav Alyaev

Licensed under the GNU General Public License v3.0 (GPL-3.0-only).
See LICENSE for details.
