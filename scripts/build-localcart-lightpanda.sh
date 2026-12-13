#!/usr/bin/env bash
# Build the pinned ResiCart Lightpanda fork outside the application checkout.
# Invoke under a resource-bounded, non-root build unit; never install automatically.
set -euo pipefail
[[ $(id -u) -ne 0 ]] || { echo 'Use a non-root build account.' >&2; exit 2; }
[[ $(uname -sm) == 'Linux x86_64' ]] || { echo 'Only Linux x86_64 is pinned.' >&2; exit 2; }
[[ $# == 1 && $1 == /* && -d $1 && ! -L $1 ]] || { echo 'Expected existing absolute private build directory.' >&2; exit 2; }
build_root=$(cd -- "$1" && pwd -P)
repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
patch_path="$repo_root/patches/lightpanda-1.0.4-session-integrity.patch"
[[ -f $patch_path && ! -L $patch_path && ! -e $build_root/source ]] || { echo 'Missing patch or source already exists; preserve and inspect it.' >&2; exit 2; }
umask 077
mkdir -p "$build_root"/{downloads,tools,home,tmp,cache,cargo}
export HOME="$build_root/home" TMPDIR="$build_root/tmp" CARGO_HOME="$build_root/cargo"
export ZIG_GLOBAL_CACHE_DIR="$build_root/cache/zig" CARGO_BUILD_JOBS=1
export PATH="$build_root/tools/rust/bin:$build_root/tools/zig:$PATH"
fetch() {
  local url=$1 filename=$2 checksum=$3
  curl --fail --location --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 20 --max-time 900 "$url" --output "$build_root/downloads/$filename"
  printf '%s  %s\n' "$checksum" "$build_root/downloads/$filename" | sha256sum --check
}
fetch https://ziglang.org/download/0.17.0/zig-x86_64-linux-0.17.0.tar.xz zig.tar.xz 1cbe9df9f27e6b78d14ccbca43b6703a404ef79ef1c463de901d7f088d4e2026
tar -xf "$build_root/downloads/zig.tar.xz" -C "$build_root/tools"
mv "$build_root/tools/zig-x86_64-linux-0.17.0" "$build_root/tools/zig"
for component in rustc cargo rust-std; do
  case $component in
    rustc) digest=f1d0b1dec81dab6f523cd098507763487b0d4bd7fd2c87582f154128719be03b ;;
    cargo) digest=7e29ce07d7c6e92d1826870575ba27d57fff6cb3e754aa57d99099cb88fab35d ;;
    rust-std) digest=4591b6486594ded52ecd6135db95bf9355bbd3ca7a380888b141528bbcf9a5d4 ;;
  esac
  name="$component-1.100.0-x86_64-unknown-linux-gnu"
  fetch "https://static.rust-lang.org/dist/2026-11-12/$name.tar.xz" "$name.tar.xz" "$digest"
  tar -xf "$build_root/downloads/$name.tar.xz" -C "$build_root/tools"
  "$build_root/tools/$name/install.sh" --prefix="$build_root/tools/rust" --disable-ldconfig
 done
git clone --depth 1 --branch 1.0.4 https://github.com/lightpanda-io/browser.git "$build_root/source"
cd "$build_root/source"
[[ $(git rev-parse HEAD) == 44d096b9a910456faddbafc2b61a90de067a70d7 ]]
git apply --check "$patch_path"
git apply "$patch_path"
fetch https://github.com/lightpanda-io/zig-v8-fork/releases/download/v0.6.2/libc_v8_15.5.35.13_linux_x86_64.a libc_v8.a 0ac4bf50f87cf0885c66d1049ae30289fbe6264e408b3245b348213f7097001f
zig fmt src/server/cdp/domains/network.zig src/server/cdp/domains/storage.zig src/browser/webapi/storage/Cookie.zig src/browser/webapi/storage/CookieStore.zig
zig build -j1 -Doptimize=fast -Ddev_fast=false -Dversion=1.0.4+localcart1 -Dprebuilt_v8_path="$build_root/downloads/libc_v8.a"
for test_filter in 'cookie request header retains its final byte' 'unsupported Partitioned' 'partitioned writes and deletes' 'partitioned seed is refused'; do
  TEST_FILTER="$test_filter" TEST_JOBS=1 zig build test -j1 -Doptimize=fast -Ddev_fast=false -Dversion=1.0.4+localcart1 -Dprebuilt_v8_path="$build_root/downloads/libc_v8.a"
done
sha256sum "$patch_path" "$build_root/source/zig-out/bin/lightpanda" > "$build_root/build-sha256.txt"
zig version > "$build_root/zig-version.txt"
rustc --version > "$build_root/rust-version.txt"
printf '%s\n' '44d096b9a910456faddbafc2b61a90de067a70d7' > "$build_root/source-commit.txt"
printf 'Built candidate only: %s\n' "$build_root/source/zig-out/bin/lightpanda"
