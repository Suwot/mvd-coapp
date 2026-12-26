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
MACOS_SDK=${MACOS_SDK:-macosx}

log_info() { printf '%s\n' "$*"; }
status_line() {
	local color=$1
	shift
	if [[ -t 1 && -z "${NO_COLOR:-}" && "${TERM:-}" != dumb ]]; then
		printf '\033[%sm%s\033[0m\n' "$color" "$*"
	else
		log_info "$*"
	fi
}
stage() {
	stage_name=$*
	status_line 36 "  [${target:-workflow}] $stage_name"
}
fail() { status_line 31 "ERROR: $*" >&2; exit 1; }
check_tool() { command -v "$1" >/dev/null || fail "Required tool not found: $1"; }
inspect() { node "$ROOT_DIR/scripts/verify.js" "$@"; }

finish() {
	local code=$1 outcome=Succeeded stopped=Failed name result index=0
	local outcome_color=32 color line
	case "$code" in
	0) ;;
	130|143) outcome=Interrupted; stopped=Interrupted; outcome_color=33 ;;
	*) outcome=Failed; outcome_color=31 ;;
	esac
	printf '\n%s %s summary (%ss)\n' "$command" "${selection:-${selected[0]}}" "$SECONDS"
	for name in "${selected[@]}"; do
		result='Not attempted'
		color=90
		if (( index < completed )); then
			color=32
			case "$command" in
			build) result='Build succeeded' ;;
			dist) result='Build succeeded, distribution verified and retained' ;;
			verify) result='Distribution verified' ;;
			esac
		elif [[ "$name" == "$target" ]]; then
			color=$outcome_color
			result="$stopped at $stage_name"
			if (( index < compiled )); then result="Build succeeded, $result"; fi
		fi
		printf -v line '  %-12s %s' "$name" "$result"
		status_line "$color" "$line"
		index=$((index + 1))
	done
	printf -v line '  %s: %s/%s targets completed' "$outcome" "$completed" "${#selected[@]}"
	if [[ "$command" == dist ]]; then line+=", $compiled built"; fi
	if (( code != 0 )) && [[ -z "$target" ]]; then line+=" ($stage_name)"; fi
	status_line "$outcome_color" "$line"
	if [[ -n "$work" ]]; then rm -rf "$work" || log_info "Could not remove $work" >&2; fi
}

check_prerequisite() {
	local tool=$1 formula=${2:-}
	if [[ "$tool" == */* ]]; then
		[[ ! -d "$tool" && -x "$tool" ]] && return 0
	elif type -P "$tool" >/dev/null; then
		return 0
	fi
	missing_tools+=("$tool")
	if [[ -n "$formula" ]]; then brew_formulas+=("$formula"); fi
}

resolve_readelf() {
	if [[ -n "${READELF:-}" ]]; then return; fi
	if type -P readelf >/dev/null; then READELF=readelf
	elif type -P greadelf >/dev/null; then READELF=greadelf
	elif [[ "$host_os" == Darwin ]] && type -P brew >/dev/null; then
		local prefix
		prefix=$(brew --prefix binutils 2>/dev/null) || return 0
		if [[ -x "$prefix/bin/readelf" ]]; then READELF="$prefix/bin/readelf"; fi
	fi
}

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
		flags+=(-static -Wl,--dynamicbase -Wl,--nxcompat -Wl,--high-entropy-va
			-Wl,--major-subsystem-version,6,--minor-subsystem-version,0)
		if [[ "$helper_baseline" == 6.1 ]]; then
			# Select the matching mingw-w64 headers and the OS CRT in the Clang driver.
			flags+=(-D__MSVCRT_VERSION__=0x700 -lmsvcrt-os)
		fi
		if [[ "$helper" == mvd-diskspace ]]; then
			flags+=(-municode)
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
			flags+=(-framework AppKit -Werror=unguarded-availability)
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
		stage "Reuse helper $helper$ext"
	else
		stage "Compile helper $helper$ext"
		if [[ "$system" == win ]]; then
			resource="$work/$helper.res.o"
			write_windows_resource "$helper" "$description" "$resource"
			"$cxx" "$source" "$resource" "${flags[@]}" -o "$output"
		elif [[ "$system" == mac ]]; then
			local compiler=clang++
			[[ "$helper" == mvd-diskspace ]] || compiler=clang
			xcrun --sdk "$MACOS_SDK" "$compiler" "$source" "${flags[@]}" -o "$output"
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
	local cxx windres toolchain tool_arch mac_sdk linux_image docker_platform ffmpeg_meta diskspace_meta fileui_meta=null
	local -a opts=(--bundle --platform=node --minify) pkg_opts=(--target "$pkg_target")
	stage "Verify supplied FFmpeg"
	ffmpeg_meta=$(inspect inventory "$target" ffmpeg "$ffmpeg")

	stage "Prepare native toolchain"
	tool_arch=x86_64
	[[ "$arch" == x64 ]] || tool_arch=aarch64
	case "$system" in
	mac)
		tool_arch=$arch
		[[ "$arch" != x64 ]] || tool_arch=x86_64
		mac_sdk=$(xcrun --sdk "$MACOS_SDK" --show-sdk-path)
		toolchain="$(xcrun --sdk "$MACOS_SDK" clang++ --version) $(xcrun --sdk "$MACOS_SDK" --show-sdk-version) $mac_sdk"
		opts+=(--external:dbus-next)
		;;
	win)
		cxx="$LLVM_MINGW_ROOT/bin/$tool_arch-w64-mingw32-g++"
		windres="$LLVM_MINGW_ROOT/bin/$tool_arch-w64-mingw32-windres"
		toolchain="$("$cxx" --version) $("$windres" --version) $LLVM_MINGW_ROOT $VERSION"
		opts+=(--external:dbus-next)
		if [[ "$arch" == arm64 ]]; then pkg_opts+=(--public); fi
		;;
	linux)
		# CoApp uses the inherited D-Bus address. dbus-next's unused X11 discovery
		# code references a package outside its dependency list.
		opts+=(--external:x11)
		docker_platform=linux/amd64
		[[ "$arch" != arm64 ]] || docker_platform=linux/arm64
		stage "Prepare Linux compiler image"
		linux_image=$(docker build --quiet --platform "$docker_platform" --target "$arch" \
			-f "$TOOLS_DIR/linux-helpers.Dockerfile" "$TOOLS_DIR")
		# BuildKit's timestamped provenance can change the image ID without changing the compiler.
		toolchain=$(docker image inspect --format '{{json .RootFS.Layers}} {{json .Config}}' "$linux_image")
		;;
	esac

	stage "Prepare native build directory"
	rm -rf "$build_dir"
	mkdir -p "$build_dir"
	cp "$ffmpeg" "$build_dir/"
	build_helper mvd-diskspace "$TOOLS_DIR/diskspace/src/diskspace.cpp"
	case "$system" in
		mac) build_helper mvd-fileui "$TOOLS_DIR/fileui/src/pick.m" ;;
		win) build_helper mvd-fileui "$TOOLS_DIR/fileui/src/pick.cpp" ;;
	esac

	stage "Bundle host JavaScript"
	diskspace_meta=$(inspect inventory "$target" helper "$build_dir/mvd-diskspace$ext")
	if [[ "$system" != linux ]]; then
		fileui_meta=$(inspect inventory "$target" helper "$build_dir/mvd-fileui$ext")
	fi
	"$ROOT_DIR/node_modules/.bin/esbuild" src/index.js \
		--define:COAPP_BINARY_METADATA="{\"ffmpeg\":$ffmpeg_meta,\"diskspace\":$diskspace_meta,\"fileui\":$fileui_meta}" \
		--define:process.env.MVD_COAPP_BUILD_TARGET="\"$target\"" --target="${pkg_target%%-*}" --outfile="$bundled_dir/index.js" "${opts[@]}"
	stage "Package native host ($pkg_target)"
	(
		cd "$bundled_dir"
		"$ROOT_DIR/node_modules/.bin/pkg" index.js \
			--output "$build_dir/$APP_NAME$ext" "${pkg_opts[@]}"
	)
	chmod +x "$build_dir/$APP_NAME$ext"
	stage "Verify native host"
	inspect binary "$target" host "$build_dir/$APP_NAME$ext"
	if [[ "$command" == build ]]; then
		stage "Smoke-test native host"
		inspect smoke "$target" "$build_dir"
	fi
}

create_distribution() {
	local build_dir="$BUILD_ROOT/$target"
	local payload_dir="$build_dir" stage_dir=""

	stage "Stage files for distribution $artifact"
	mkdir -p "$output"

	if [[ "$system" == win ]]; then
		# WINDOWS (NSIS)
		local nsis_dir="$work/nsis-$target"
		mkdir -p "$nsis_dir"

		# Stage files for NSIS
		cp "$build_dir"/*.exe "$nsis_dir/"
		cp "$RESOURCES_DIR/windows/installer.nsh" "$nsis_dir/"
		cp "$RESOURCES_DIR/windows/icon.ico" "$nsis_dir/"
		cp "$ROOT_DIR/LICENSE.txt" "$nsis_dir/"

		stage "Create NSIS installer $artifact"
		(
			cd "$nsis_dir"
			makensis -DVERSION="$VERSION" -DOUTFILE="$artifact" installer.nsh
		)

		mv "$nsis_dir/$artifact" "$output/$artifact"

	elif [[ "$system" == mac ]]; then
		# MACOS (DMG)
		local app_name_dir="$work/$APP_NAME.app"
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
		stage "Sign macOS app bundle"
		codesign --force --deep --sign - "$app_name_dir"

		# Create DMG
		stage "Create disk image $artifact"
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
			"$output/$artifact" \
			"$app_name_dir"
		payload_dir="$macos_dir"
		stage_dir="$app_name_dir"

	else
		# LINUX (TAR.GZ)
		stage_dir="$work/mvdcoapp"
		mkdir -p "$stage_dir"

		cp "$build_dir"/* "$stage_dir/"
		cp "$ROOT_DIR/LICENSE.txt" "$RESOURCES_DIR/linux/README.md" "$stage_dir/"

		printf '%s\n' "$VERSION" > "$stage_dir/VERSION"
		stage "Create tarball $artifact"
		COPYFILE_DISABLE=1 tar -czf "$output/$artifact" -C "$work" mvdcoapp
	fi

	stage "Verify distribution $artifact"
	inspect dist "$target" "$output" "$payload_dir"
	if [[ -n "$stage_dir" ]]; then rm -rf "$stage_dir"; fi
}

usage() {
	printf 'Usage: %s {build|dist} [target|all] [--clean]\n' "$0"
	printf '       %s verify [target|all]\n' "$0"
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
	local name metadata asset bytes index=0
	for name in $all_targets; do
		metadata=$(inspect target "$name")
		assets+=("$DIST_DIR/${metadata##* }")
	done
	if ! gh release view "$tag" --repo "$repo" >/dev/null 2>&1; then
		gh release create "$tag" --target "$(git rev-parse HEAD)" --repo "$repo" --title "CoApp $tag" --generate-notes
	fi
	for asset in "${assets[@]}"; do
		index=$((index + 1))
		bytes=$(wc -c < "$asset")
		status_line 36 "  [$index/${#assets[@]}] Uploading ${asset##*/} ($((bytes)) bytes)"
		gh release upload "$tag" --repo "$repo" --clobber "$asset" >/dev/null
	done
	status_line 32 "Successfully uploaded ${#assets[@]} assets to $tag"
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
if [[ "$command" == --help || "$command" == -h ]]; then usage; exit 0; fi
if [[ $# -gt 0 ]]; then shift; fi
selection=
clean_rebuild=false
for arg in "$@"; do
	case "$arg" in
	--clean)
		[[ "$command" == build || "$command" == dist ]] || fail "$arg is only supported by build and dist"
		clean_rebuild=true
		;;
	-*) fail "Unknown option: $arg" ;;
	*)
		[[ -z "$selection" ]] || fail "Select only one target or all"
		selection=$arg
		;;
	esac
done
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
if [[ "$selection" == all ]]; then
	read -r -a selected <<< "$all_targets"
else
	selected=("${selection:-$(detect_target)}")
fi

target=
work=
completed=0
compiled=0
stage_name=Preflight
trap 'finish "$?"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

target_metadata=()
clean_ffmpeg_inputs=()
clean_platforms=' '
missing_tools=()
brew_formulas=()
host_os=$(uname -s)
check_prerequisite file
if [[ "$clean_rebuild" == true ]]; then check_prerequisite find; fi
missing_npm=
if [[ "$command" != verify && ( ! -x node_modules/.bin/esbuild || ! -x node_modules/.bin/pkg ) ]]; then
	missing_npm=1
fi
checked_systems=' '
for name in "${selected[@]}"; do
	metadata=$(inspect target "$name")
	target_metadata+=("$name $metadata")
	read -r _ platform system arch _ <<< "$metadata"
	if [[ "$clean_rebuild" == true && "$clean_platforms" != *" $platform "* ]]; then
		ffmpeg="$BIN_DIR/$platform/ffmpeg"
		[[ "$system" != win ]] || ffmpeg+=.exe
		[[ -f "$ffmpeg" ]] || fail "Missing supplied FFmpeg: bin/$platform/${ffmpeg##*/}"
		clean_ffmpeg_inputs+=("$ffmpeg")
		clean_platforms+="$platform "
	fi
	if [[ "$system" == win && "$command" != verify ]]; then
		tool_arch=x86_64
		[[ "$arch" != arm64 ]] || tool_arch=aarch64
		check_prerequisite "$LLVM_MINGW_ROOT/bin/$tool_arch-w64-mingw32-g++"
		check_prerequisite "$LLVM_MINGW_ROOT/bin/$tool_arch-w64-mingw32-windres"
	fi
	if [[ "$checked_systems" == *" $system "* ]]; then continue; fi
	checked_systems+="$system "
	case "$system" in
	win)
		check_prerequisite "${LLVM_READOBJ:-llvm-readobj}"
		if [[ "$command" != build ]]; then
			if [[ -n "${SEVEN_ZIP:-}" ]]; then check_prerequisite "$SEVEN_ZIP"
			else check_prerequisite 7zz sevenzip
			fi
		fi
		if [[ "$command" == dist ]]; then check_prerequisite makensis makensis; fi
		;;
	mac)
		check_prerequisite otool
		if [[ "$command" != verify ]]; then check_prerequisite xcrun; fi
		if [[ "$command" != build ]]; then
			for tool in hdiutil codesign plutil; do check_prerequisite "$tool"; done
		fi
		if [[ "$command" == dist ]]; then check_prerequisite create-dmg create-dmg; fi
		;;
	linux)
		resolve_readelf
		if [[ -n "${READELF:-}" ]]; then
			export READELF
			check_prerequisite "$READELF"
		else
			check_prerequisite readelf binutils
		fi
		if [[ "$command" != verify ]]; then check_prerequisite docker; fi
		if [[ "$command" != build ]]; then check_prerequisite tar; fi
		;;
	esac
done
if [[ ${#missing_tools[@]} -gt 0 || -n "$missing_npm" ]]; then
	status_line 31 "ERROR: Missing prerequisites for $command ${selection:-${selected[0]}}" >&2
	if [[ ${#missing_tools[@]} -gt 0 ]]; then
		printf '  - %s\n' "${missing_tools[@]}" | sort -u >&2
	fi
	if [[ -n "$missing_npm" ]]; then log_info "  Run npm ci for esbuild and pkg." >&2; fi
	if [[ "$host_os" == Darwin && ${#brew_formulas[@]} -gt 0 ]]; then
		log_info "  Homebrew: brew install ${brew_formulas[*]}" >&2
	fi
	log_info "  See README.md#native-build-requirements for platform setup and tool overrides." >&2
	exit 1
fi

if [[ "$command" != verify && "$checked_systems" == *" linux "* ]]; then
	docker info >/dev/null || fail "Docker daemon is unavailable for $command ${selection:-${selected[0]}}. Start Docker or restore the daemon connection, then rerun."
fi

log_info "CoApp $VERSION | $command ${selection:-${selected[0]}}"

if [[ "$command" == dist && "$checked_systems" == *" win "* ]]; then
	stage "Check NSIS UAC plugin"
	work=$(mktemp -d "${TMPDIR:-/tmp}/mvdcoapp-uac.XXXXXX")
	if ! makensis -V1 "-DUAC_PROBE=$work/uac-probe.exe" - >&2 <<'NSIS'
!include "UAC.nsh"
RequestExecutionLevel user
OutFile "${UAC_PROBE}"
Section
	UAC::_ 3
SectionEnd
NSIS
	then
		fail 'Install UAC.nsh and the matching UAC.dll for makensis. See README.md#native-build-requirements.'
	fi
	rm -rf "$work"
	work=
fi

if [[ "$command" == dist && "$selection" == all ]]; then
	stage "Fingerprint release inputs"
	initial_inputs=$(inspect fingerprint)
fi

if [[ "$clean_rebuild" == true ]]; then
	stage "Clean distribution, build and platform outputs"
	if [[ "$selection" == all ]]; then
		rm -rf "$DIST_DIR" "$BUILD_ROOT"
	else
		read -r name _ _ _ _ _ _ artifact <<< "${target_metadata[0]}"
		rm -f "$BUILD_ROOT/release.sha256" "$DIST_DIR/CHECKSUMS.sha256" "$DIST_DIR/$artifact"
		rm -rf "$BUILD_ROOT/${name:?}"
	fi
	for ffmpeg in "${clean_ffmpeg_inputs[@]}"; do
		find "${ffmpeg%/*}" -mindepth 1 -maxdepth 1 ! -name "${ffmpeg##*/}" -exec rm -rf -- {} +
	done
elif [[ "$command" == dist && "$selection" == all ]]; then
	rm -f "$BUILD_ROOT/release.sha256" "$DIST_DIR/CHECKSUMS.sha256"
fi

if [[ "$command" == dist ]]; then
	stage "Prepare distribution output"
	mkdir -p "$DIST_DIR"
fi

if [[ "$command" != verify ]]; then
	mkdir -p "$BUILD_ROOT"
	work=$(mktemp -d "$BUILD_ROOT/.work.XXXXXX")
	output="$work/dist"
fi

for metadata in "${target_metadata[@]}"; do
	read -r target pkg_target platform system arch baseline helper_baseline artifact <<< "$metadata"
	ext=
	[[ "$system" != win ]] || ext=.exe
	case "$command" in
		verify) stage "Verify distribution $artifact"; inspect dist "$target" "$DIST_DIR" ;;
		build) build_binary; status_line 32 "  [$target] Built build/$target/" ;;
		dist)
			build_binary
			compiled=$((compiled + 1))
			create_distribution
			stage "Retain verified distribution $artifact"
			if [[ "$selection" != all && "$clean_rebuild" == false ]]; then
				rm -f "$BUILD_ROOT/release.sha256" "$DIST_DIR/CHECKSUMS.sha256"
			fi
			mv -f "$output/$artifact" "$DIST_DIR/"
			status_line 32 "Verified distribution available at dist/$artifact"
			;;
	esac
	completed=$((completed + 1))
done
target=

if [[ "$command" == verify && "$selection" == all ]]; then
	stage "Check release metadata"
	if [[ -f "$BUILD_ROOT/release.sha256" ]]; then
		inspect release "$DIST_DIR" "$BUILD_ROOT/release.sha256"
		status_line 32 "Release record verified"
	else
		if [[ -f "$DIST_DIR/CHECKSUMS.sha256" ]]; then inspect verify-checksums "$DIST_DIR"; fi
		log_info "Artifact inspection finished without a release record. Run dist all before publishing."
	fi
fi

if [[ "$command" == dist && "$selection" == all ]]; then
	stage "Generate checksums and seal release set"
	cp "$RESOURCES_DIR/linux/install.sh" "$work/install.sh"
	chmod +x "$work/install.sh"
	mv -f "$work/install.sh" "$DIST_DIR/"
	inspect checksums "$DIST_DIR"
	inspect seal "$DIST_DIR" "$work/release.sha256" "$initial_inputs"
	mv -f "$work/release.sha256" "$BUILD_ROOT/release.sha256"
	status_line 32 "Verified release set available in dist/"
fi
