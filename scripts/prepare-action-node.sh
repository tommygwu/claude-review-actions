#!/usr/bin/env bash
set -euo pipefail

fail() {
  echo "::error title=Node setup::$1" >&2
  exit 1
}

pin_file="${1:-$(dirname -- "${BASH_SOURCE[0]}")/../.node-version}"
read -r pin < "$pin_file"
pin="${pin#v}"
[[ "$pin" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "Invalid Node pin in .node-version."

temp="${RUNNER_TEMP:?RUNNER_TEMP is required}"
archive_ext=tar.gz
binary=bin/node
case "${RUNNER_OS:-}" in
  Linux) platform=linux ;;
  macOS) platform=darwin ;;
  Windows)
    platform=win
    temp="$(cygpath -u "$temp")"
    archive_ext=zip
    binary=node.exe
    ;;
  *) fail "Unsupported runner OS: ${RUNNER_OS:-unset}." ;;
esac
case "${RUNNER_ARCH:-}" in
  X64) arch=x64 ;;
  ARM64) arch=arm64 ;;
  *) fail "Unsupported runner architecture: ${RUNNER_ARCH:-unset}." ;;
esac

if [[ "$platform" == linux && "${pin%%.*}" -ge 25 ]] &&
    ! /sbin/ldconfig -p | grep 'libatomic\.so\.1 ' >/dev/null; then
  root=()
  if [[ "$EUID" != 0 ]]; then
    root=(sudo -n)
  fi
  if ! command -v apt-get >/dev/null ||
      ! timeout 120 "${root[@]}" apt-get -o Acquire::Retries=2 update ||
      ! timeout 120 "${root[@]}" apt-get -o Acquire::Retries=2 install -y --no-install-recommends libatomic1; then
    fail "Install libatomic.so.1 on this Linux runner before using these actions."
  fi
fi

release="node-v$pin-$platform-$arch"
install_dir="$temp/claude-review-actions-node"
node="$install_dir/$release/$binary"
if [[ ! -x "$node" ]]; then
  mkdir -p "$install_dir"
  stage="$(mktemp -d "$install_dir/download.XXXXXX")"
  trap 'rm -rf -- "$stage"' EXIT

  dist="https://nodejs.org/dist/v$pin"
  archive="$release.$archive_ext"
  download=(curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https'
    --connect-timeout 15 --max-time 90 --retry 2 --retry-max-time 120)
  "${download[@]}" "$dist/SHASUMS256.txt" -o "$stage/SHASUMS256.txt"
  "${download[@]}" "$dist/$archive" -o "$stage/$archive"
  expected="$(awk -v archive="$archive" '$2 == archive {print $1}' "$stage/SHASUMS256.txt")"
  if command -v sha256sum >/dev/null; then
    actual="$(sha256sum < "$stage/$archive")"
  else
    actual="$(shasum -a 256 < "$stage/$archive")"
  fi
  [[ "$expected" == "${actual%% *}" ]] || fail "Checksum mismatch for $archive."

  if [[ "$archive_ext" == zip ]]; then
    unzip -q "$stage/$archive" -d "$stage"
  else
    tar -xzf "$stage/$archive" -C "$stage"
  fi
  [[ "$("$stage/$release/$binary" --version)" == "v$pin" ]] || fail "Could not start Node v$pin."
  mv -- "$stage/$release" "$install_dir/"
fi

printf 'node=%s\n' "$node" >> "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
