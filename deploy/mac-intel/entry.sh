#!/bin/bash
set -eu
umask 077
cd -P -- "$(/usr/bin/dirname "$0")"
export PATH="$PWD/runtime/bin:/usr/bin:/bin:/usr/sbin:/sbin"
unset NODE_OPTIONS NODE_PATH STUDIO_ADMIN_NAME STUDIO_ADMIN_PASSWORD STUDIO_DATA_DIR STUDIO_ORIGIN STUDIO_API STUDIO_TRUST_PROXY STUDIO_COOKIE_SECURE STUDIO_VIDEO_PUBLIC_ORIGIN STUDIO_ALLOW_8K
export NODE_ENV=production

fail() {
  printf '\n%s\n' "$1" >&2
  exit 1
}

[ "$(/usr/bin/uname -s)" = Darwin ] && [ "$(/usr/bin/uname -m)" = x86_64 ] || fail '这个部署包仅用于 Intel Mac。'
[ "$(/usr/sbin/sysctl -in sysctl.proc_translated 2>/dev/null || true)" != 1 ] || fail '检测到 Rosetta，请在 Intel Mac 上使用此部署包。'
version=$(/usr/bin/sw_vers -productVersion)
major=${version%%.*}
minor=${version#*.}
minor=${minor%%.*}
if (( major < 13 || (major == 13 && minor < 5) )); then
  fail "当前 macOS $version，内置 Node 需要 macOS 13.5 或更高版本。"
fi
[ -x runtime/bin/node ] || fail '未找到可执行的 Node。请使用 Mac 自带的归档实用工具重新解压完整 ZIP。'
if ! ./runtime/bin/node deploy/portable/launch.mjs "@MODE@"; then
  fail '请查看上方提示和随包的「先读我」。若 macOS 拦截运行，请先核实来源与校验值，再按系统提示处理。'
fi
