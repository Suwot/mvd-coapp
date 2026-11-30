#!/bin/bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"
APP_NAME=mvdcoapp
BIN_DIR="$ROOT_DIR/bin"
BUILD_ROOT="$ROOT_DIR/build"
DIST_DIR="$ROOT_DIR/dist"
RESOURCES_DIR="$ROOT_DIR/resources"
TOOLS_DIR="$ROOT_DIR/tools"
LLVM_MINGW_ROOT=${LLVM_MINGW_ROOT:-/opt/llvm-mingw}

log_info() { printf '%s\n' "$*"; }
fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
check_tool() { command -v "$1" >/dev/null || fail "Required tool not found: $1"; }
inspect() { node "$ROOT_DIR/scripts/verify.js" "$@"; }

detect_target() {
	case "$(uname -s)" in
		Darwin) system=mac ;;
		Linux) system=linux ;;
		MINGW*|CYGWIN*|MSYS*|Windows_NT) system=win ;;
		*) fail "Unsupported operating system" ;;
	esac
	case "$(uname -m)" in
		arm64|aarch64) echo "$system-arm64" ;;
		x86_64|amd64) echo "$system-x64" ;;
		*) fail "Unsupported architecture" ;;
	esac
}

write_windows_resource() {
	local helper=$1 description=$2 compiled=$3
	cat > "$work/$helper.rc" <<RC
#include <windows.h>
VS_VERSION_INFO VERSIONINFO
FILEVERSION ${VERSION//./,},0
PRODUCTVERSION ${VERSION//./,},0
FILEFLAGSMASK VS_FFI_FILEFLAGSMASK
FILEFLAGS 0x0L
FILEOS VOS_NT_WINDOWS32
FILETYPE VFT_APP
FILESUBTYPE VFT2_UNKNOWN
BEGIN
    BLOCK "StringFileInfo"
    BEGIN
        BLOCK "040904b0"
        BEGIN
            VALUE "CompanyName", "MAX Video Downloader"
            VALUE "FileDescription", "MAX Video Downloader $description Helper"
            VALUE "FileVersion", "$VERSION"
            VALUE "InternalName", "$helper"
            VALUE "LegalCopyright", "Copyright (C) 2026 MAX Video Downloader"
            VALUE "OriginalFilename", "$helper.exe"
            VALUE "ProductName", "MAX Video Downloader"
            VALUE "ProductVersion", "$VERSION"
        END
    END
    BLOCK "VarFileInfo"
    BEGIN
        VALUE "Translation", 0x409, 1200
    END
END
RC
	"$windres" "$work/$helper.rc" -o "$compiled"
}

build_helper() {
	local helper=$1 source=$2
	local cache="$BIN_DIR/$platform/$helper$ext"
	local output="$work/$target-$helper$ext"
	local key resource description resource_template=""
	local flags=(-O2 -ffunction-sections -fdata-sections)
	[[ "$system" == mac ]] || flags+=(-Wl,--gc-sections -Wl,--as-needed)
	if [[ "$system" == win ]]; then
		resource_template=$(declare -f write_windows_resource)
		flags+=(-static-libgcc -static-libstdc++ -Wl,--dynamicbase -Wl,--nxcompat -Wl,--high-entropy-va
			-Wl,--major-subsystem-version,6,--minor-subsystem-version,0)
		if [[ "$helper" == mvd-diskspace ]]; then
			flags+=(-municode -static)
			description="Disk Space"
		else
			flags+=(-fno-exceptions -fno-rtti -lole32 -luuid -lshell32 -lshlwapi)
			description="File UI"
		fi
	elif [[ "$system" == mac ]]; then
		flags+=(-arch "$tool_arch" "-mmacosx-version-min=$helper_baseline" -isysroot "$mac_sdk")
		if [[ "$helper" == mvd-diskspace ]]; then
			flags+=(-nostdinc++ -nostdlib++)
		else
			flags=(-O2 -framework AppKit "${flags[@]:3}")
		fi
	else
		flags+=(-std=c++11)
	fi
	# Include the resource template only for helpers that embed Windows metadata.
	key=$(node -e '
		const {readFileSync} = require("fs");
		const {createHash} = require("crypto");
		const [source, ...settings] = process.argv.slice(1);
		const hash = createHash("sha256").update(JSON.stringify(settings));
		hash.update(readFileSync(source));
		console.log(hash.digest("hex"));
	' "$source" "$resource_template" "$platform" "$helper_baseline" "$toolchain" "${flags[@]}")
	if [[ -f "$cache" && -f "$cache.key" && "$(cat "$cache.key")" == "$key $(inspect hash "$cache")" ]]; then
		inspect binary "$target" helper "$cache"
		log_info "Using cached $platform/$helper$ext"
	else
		log_info "Building $platform/$helper$ext"
		if [[ "$system" == win ]]; then
			resource="$work/$helper.res.o"
			write_windows_resource "$helper" "$description" "$resource"
			"$cxx" "$source" "$resource" "${flags[@]}" -o "$output"
		elif [[ "$system" == mac ]]; then
			local compiler=clang++
			[[ "$helper" == mvd-diskspace ]] || compiler=clang
			xcrun "$compiler" "$source" "${flags[@]}" -o "$output"
		else
			docker run --rm --platform "$docker_platform" --user "$(id -u):$(id -g)" \
				-v "$(dirname "$source"):/source:ro" -v "$work:/out" "$linux_image" \
				"/source/$(basename "$source")" "${flags[@]}" -o "/out/$(basename "$output")"
		fi
		chmod +x "$output"
		inspect binary "$target" helper "$output"
		printf '%s %s\n' "$key" "$(inspect hash "$output")" > "$output.key"
		mv -f "$output" "$cache"
		mv -f "$output.key" "$cache.key"
	fi
	cp "$cache" "$BUILD_ROOT/$target/"
}

build_binary() {
	local ffmpeg="$BIN_DIR/$platform/ffmpeg$ext"
	local build_dir="$BUILD_ROOT/$target"
	local bundled_dir="$work/bundled-$target"
	local cxx windres toolchain tool_arch mac_sdk linux_image docker_platform
	local -a opts=(--bundle --platform=node --minify) pkg_opts=(--target "$pkg_target")
	inspect binary "$target" ffmpeg "$ffmpeg"
	[[ -x "$ROOT_DIR/node_modules/.bin/esbuild" && -x "$ROOT_DIR/node_modules/.bin/pkg" ]] ||
		fail "Run npm ci to install the locked build tools."

	tool_arch=x86_64
	[[ "$arch" == x64 ]] || tool_arch=aarch64
	case "$system" in
	mac)
		check_tool xcrun
		tool_arch=$arch
		[[ "$arch" != x64 ]] || tool_arch=x86_64
		mac_sdk=$(xcrun --sdk macosx --show-sdk-path)
		toolchain="$(xcrun clang++ --version) $(xcrun --sdk macosx --show-sdk-version) $mac_sdk"
		opts+=(--external:dbus-next)
		;;
	win)
		cxx="$LLVM_MINGW_ROOT/bin/$tool_arch-w64-mingw32-g++"
		windres="$LLVM_MINGW_ROOT/bin/$tool_arch-w64-mingw32-windres"
		check_tool "$cxx"
		check_tool "$windres"
		toolchain="$("$cxx" --version) $("$windres" --version) $LLVM_MINGW_ROOT $VERSION"
		opts+=(--external:dbus-next)
		if [[ "$arch" == arm64 ]]; then pkg_opts+=(--public); fi
		;;
	linux)
		# CoApp uses the inherited D-Bus address. dbus-next's unused X11 discovery
		# code references a package outside its dependency list.
		opts+=(--external:x11)
		check_tool docker
		docker_platform=linux/amd64
		[[ "$arch" != arm64 ]] || docker_platform=linux/arm64
		linux_image=$(docker build --quiet --platform "$docker_platform" --target "$arch" \
			-f "$TOOLS_DIR/linux-helpers.Dockerfile" "$TOOLS_DIR")
		# BuildKit's timestamped provenance can change the image ID without changing the compiler.
		toolchain=$(docker image inspect --format '{{json .RootFS.Layers}} {{json .Config}}' "$linux_image")
		;;
	esac

	rm -rf "$build_dir"
	mkdir -p "$build_dir"
	cp "$ffmpeg" "$build_dir/"
	build_helper mvd-diskspace "$TOOLS_DIR/diskspace/src/diskspace.cpp"
	case "$system" in
		mac) build_helper mvd-fileui "$TOOLS_DIR/fileui/src/pick.m" ;;
		win) build_helper mvd-fileui "$TOOLS_DIR/fileui/src/pick.cpp" ;;
	esac

	"$ROOT_DIR/node_modules/.bin/esbuild" src/index.js \
		--target="${pkg_target%%-*}" --outfile="$bundled_dir/index.js" "${opts[@]}"
	(
		cd "$bundled_dir"
		"$ROOT_DIR/node_modules/.bin/pkg" index.js \
			--output "$build_dir/$APP_NAME$ext" "${pkg_opts[@]}"
	)
	chmod +x "$build_dir/$APP_NAME$ext"
	inspect binary "$target" host "$build_dir/$APP_NAME$ext"
	if [[ "$command" == build ]]; then inspect smoke "$target" "$build_dir"; fi
}

create_installer() {
	local target=$1
	log_info "Creating installer for target: $target"

	local build_dir="$BUILD_ROOT/$target"

	mkdir -p "$output"

	if [[ "$system" == win ]]; then
		# WINDOWS (NSIS)
		check_tool "makensis"
		local nsis_dir="$work/nsis-$target"
		mkdir -p "$nsis_dir"

		# Stage files for NSIS
		cp "$build_dir"/*.exe "$nsis_dir/"
		cp "$RESOURCES_DIR/windows/installer.nsh" "$nsis_dir/"
		cp "$RESOURCES_DIR/windows/icon.ico" "$nsis_dir/"
		cp "$ROOT_DIR/LICENSE.txt" "$nsis_dir/"

		local installer_name="$artifact"

		log_info "  -> Running makensis..."
		(
			cd "$nsis_dir"
			makensis -DVERSION="$VERSION" -DOUTFILE="$installer_name" installer.nsh
		)

		mv "$nsis_dir/$installer_name" "$output/$installer_name"
		inspect dist "$target" "$output" "$build_dir"

	elif [[ "$system" == mac ]]; then
		# MACOS (DMG)
		check_tool "create-dmg"
		local app_name_dir="$work/$APP_NAME.app"
		local dmg_name="$artifact"
		local min_system_version="$baseline"

		local macos_dir="$app_name_dir/Contents/MacOS"
		local resources_dir="$app_name_dir/Contents/Resources"
		mkdir -p "$macos_dir" "$resources_dir"

		cp "$build_dir"/* "$macos_dir/"
		# Signing the copied payload leaves the supplied input untouched.

		# Info.plist
		cat >"$app_name_dir/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key>
    <string>mvdcoapp</string>
    <key>CFBundleIdentifier</key>
    <string>com.mvd.coapp</string>
    <key>CFBundleName</key>
    <string>MAX Video Downloader</string>
    <key>CFBundleDisplayName</key>
    <string>MAX Video Downloader</string>
    <key>CFBundleVersion</key>
    <string>${VERSION}</string>
    <key>CFBundleShortVersionString</key>
    <string>${VERSION}</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleIconFile</key>
    <string>AppIcon.icns</string>
    <key>LSMinimumSystemVersion</key>
    <string>${min_system_version}</string>
    <key>NSHighResolutionCapable</key>
    <true/>
    <key>LSUIElement</key>
    <true/>
</dict>
</plist>
EOF

		# Icon
		[[ -f "$RESOURCES_DIR/mac/AppIcon.icns" ]] && cp "$RESOURCES_DIR/mac/AppIcon.icns" "$resources_dir/"

		# Ad-hoc sign
		log_info "  -> Signing app bundle..."
		codesign --force --deep --sign - "$app_name_dir"

		# Create DMG
		log_info "  -> Creating DMG..."
		create-dmg \
			--volname "Max Video Downloader CoApp" \
			--volicon "$RESOURCES_DIR/mac/AppIcon.icns" \
			--background "$RESOURCES_DIR/mac/dmg-background.png" \
			--window-pos 200 120 \
			--window-size 934 457 \
			--icon-size 120 \
			--icon "${APP_NAME}.app" 160 288 \
			--app-drop-link 478 288 \
			--add-file "README.txt" "resources/mac/README.txt" 734 288 \
			--hide-extension "${APP_NAME}.app" \
			"$output/$dmg_name" \
			"$app_name_dir"

		inspect dist "$target" "$output" "$macos_dir"
		rm -rf "$app_name_dir"

	else
		# LINUX (TAR.GZ)
		local tar_name="$artifact"
		local stage_dir="$work/mvdcoapp"
		mkdir -p "$stage_dir"

		cp "$build_dir"/* "$stage_dir/"
		cp "$ROOT_DIR/LICENSE.txt" "$RESOURCES_DIR/linux/README.md" "$stage_dir/"

		printf '%s\n' "$VERSION" > "$stage_dir/VERSION"
		log_info "  -> Creating tarball..."
		COPYFILE_DISABLE=1 tar -czf "$output/$tar_name" -C "$work" mvdcoapp
		inspect dist "$target" "$output" "$build_dir"

		rm -rf "$stage_dir"
		log_info "Tarball created: $tar_name"
	fi
}

usage() {
	printf 'Usage: %s {build|dist|verify} [target|all]\n' "$0"
	printf '       %s {publish|scan}\n' "$0"
	printf 'Targets: %s\n' "$(inspect targets)"
}

# shellcheck disable=SC1091
load_publish_environment() {
	if [[ -f "$ROOT_DIR/.env" ]]; then source "$ROOT_DIR/.env"; fi
	export VT_API_KEY RELEASE_REPO
}

publish_release() {
	inspect release "$DIST_DIR" "$BUILD_ROOT/release.sha256"
	load_publish_environment
	check_tool gh
	check_tool git
	[[ -z "$(git status --porcelain --untracked-files=no)" ]] || fail "Commit the CoApp source before publishing."
	local repo="${RELEASE_REPO:-$(gh repo view --json nameWithOwner --jq .nameWithOwner)}"
	local tag="v$VERSION"
	local assets=("$DIST_DIR/install.sh" "$DIST_DIR/CHECKSUMS.sha256")
	local name metadata
	for name in $all_targets; do
		metadata=$(inspect target "$name")
		assets+=("$DIST_DIR/${metadata##* }")
	done
	if ! gh release view "$tag" --repo "$repo" >/dev/null 2>&1; then
		gh release create "$tag" --target "$(git rev-parse HEAD)" --repo "$repo" --title "CoApp $tag" --generate-notes
	fi
	gh release upload "$tag" --repo "$repo" --clobber "${assets[@]}"
	if [[ "${SCAN_ON_PUBLISH:-1}" == 1 ]]; then
		if [[ -n "${VT_API_KEY:-}" ]]; then
			RELEASE_REPO="$repo" node "$ROOT_DIR/scripts/vt-scan.js" --dist "$DIST_DIR"
		else
			log_info "VirusTotal scan skipped. Set VT_API_KEY to enable it."
		fi
	fi
}

check_tool node
command=${1:-}
selection=${2:-}
if [[ "$command" == --help || "$command" == -h ]]; then usage; exit 0; fi
if [[ $# -gt 2 ]]; then usage; exit 1; fi
VERSION=$(inspect versions)
all_targets=$(inspect targets)

case "$command" in
publish)
	[[ -z "$selection" ]] || fail "publish takes no target"
	publish_release
	exit
	;;
scan)
	[[ -z "$selection" ]] || fail "scan takes no target"
	load_publish_environment
	node "$ROOT_DIR/scripts/vt-scan.js" --dist "$DIST_DIR"
	exit
	;;
build|dist|verify) ;;
*) usage; exit 1 ;;
esac

if [[ -d "$LLVM_MINGW_ROOT/bin" ]]; then
	export PATH="$LLVM_MINGW_ROOT/bin:$PATH"
fi
if [[ -z "${READELF:-}" ]] && ! command -v readelf >/dev/null && command -v greadelf >/dev/null; then
	export READELF=greadelf
fi

if [[ "$selection" == all ]]; then
	selected="$all_targets"
else
	selected="${selection:-$(detect_target)}"
	inspect target "$selected" >/dev/null
fi

if [[ "$command" == dist && "$selection" == all ]]; then
	initial_inputs=$(inspect fingerprint)
fi
if [[ "$command" != verify ]]; then
	mkdir -p "$BUILD_ROOT"
	work=$(mktemp -d "$BUILD_ROOT/.work.XXXXXX")
	trap 'rm -rf "$work"' EXIT
	trap 'exit 130' INT
	trap 'exit 143' TERM
	output="$work/dist"
fi

for target in $selected; do
	metadata=$(inspect target "$target")
	read -r pkg_target platform system arch baseline helper_baseline artifact <<< "$metadata"
	ext=
	[[ "$system" != win ]] || ext=.exe
	case "$command" in
		verify) inspect dist "$target" "$DIST_DIR" ;;
		build) build_binary ;;
		dist) build_binary; create_installer "$target" ;;
	esac
done

if [[ "$command" == verify && "$selection" == all ]]; then
	if [[ -f "$BUILD_ROOT/release.sha256" ]]; then
		inspect release "$DIST_DIR" "$BUILD_ROOT/release.sha256"
	else
		if [[ -f "$DIST_DIR/CHECKSUMS.sha256" ]]; then inspect verify-checksums "$DIST_DIR"; fi
		log_info "Artifact inspection finished without a release record. Run dist all before publishing."
	fi
fi

if [[ "$command" == dist ]]; then
	mkdir -p "$DIST_DIR"
	if [[ "$selection" == all ]]; then
		cp "$RESOURCES_DIR/linux/install.sh" "$output/install.sh"
		chmod +x "$output/install.sh"
		inspect checksums "$output"
		inspect seal "$output" "$work/release.sha256" "$initial_inputs"
		mv -f "$output/"* "$DIST_DIR/"
		mv -f "$work/release.sha256" "$BUILD_ROOT/release.sha256"
	else
		mv -f "$output/$artifact" "$DIST_DIR/"
		rm -f "$DIST_DIR/CHECKSUMS.sha256" "$BUILD_ROOT/release.sha256"
	fi
fi
