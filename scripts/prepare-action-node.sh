#!/usr/bin/env bash
set -euo pipefail

[[ "$(uname -s)" == Linux ]] || exit 0
read -r pin < "$(dirname -- "${BASH_SOURCE[0]}")/../.node-version"
major="${pin%%.*}"
[[ "${major#v}" -ge 25 ]] || exit 0
if /sbin/ldconfig -p | grep 'libatomic\.so\.1 ' >/dev/null; then
  exit 0
fi

if ! command -v apt-get >/dev/null; then
  echo '::error title=Node setup::Install libatomic.so.1 on this Linux runner before using these actions.' >&2
  exit 1
fi

root=()
if [[ "$EUID" != 0 ]]; then
  root=(sudo -n)
fi
timeout 120 "${root[@]}" apt-get -o Acquire::Retries=2 update
timeout 120 "${root[@]}" apt-get -o Acquire::Retries=2 install -y --no-install-recommends libatomic1
