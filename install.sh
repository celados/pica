#!/usr/bin/env sh
# curl -fsSL https://raw.githubusercontent.com/celados/pica/main/install.sh | sh
set -eu

usage() {
  cat <<'EOF'
Usage: install.sh [--version <tag>] [--dir <path>]

Installs or upgrades pica by overwriting the target file. pica ships as one Bun
bundle (`#!/usr/bin/env bun`), so it runs on any OS and CPU that has Bun.

Environment:
  PICA_VERSION       Release to install, for example v3.9.0. Defaults to the latest.
  PICA_INSTALL_DIR   Install directory. Defaults to ~/.local/bin.
  PICA_RELEASES_URL  A mirror of https://github.com/celados/pica/releases.
EOF
}

fail() {
  echo "install.sh: $1" >&2
  exit "${2:-1}"
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{ print $1 }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print $1 }'
  else
    fail "sha256sum or shasum is needed to verify the download"
  fi
}

# `curl --retry` gives up on a transfer that breaks halfway, so it is asked again here.
download() {
  for pause in 1 2 4 0; do
    if said="$(curl -fsSL --retry 3 --speed-limit 1 --speed-time 30 -w '%{http_code}' "$1" -o "$2")"; then
      return 0
    fi
    # The server did answer, and there is no such file.
    [ "$said" != 404 ] || return 1
    sleep "$pause"
  done
  return 1
}

# Everything runs from here, so a download of this script that was cut short does nothing.
main() {
  version="${PICA_VERSION:-latest}"
  install_dir="${PICA_INSTALL_DIR:-$HOME/.local/bin}"
  releases="${PICA_RELEASES_URL:-https://github.com/celados/pica/releases}"

  while [ $# -gt 0 ]; do
    case "$1" in
      --version | --dir)
        [ $# -ge 2 ] || fail "$1 requires a value" 2
        if [ "$1" = --version ]; then version="$2"; else install_dir="$2"; fi
        shift 2
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      *)
        usage >&2
        fail "unknown argument: $1" 2
        ;;
    esac
  done

  command -v curl >/dev/null 2>&1 || fail "curl is needed to download pica"
  # Bun's own installer adds itself to the PATH of the next shell only.
  bun_dir=
  if ! command -v bun >/dev/null 2>&1 && [ -x "${BUN_INSTALL:-$HOME/.bun}/bin/bun" ]; then
    bun_dir="${BUN_INSTALL:-$HOME/.bun}/bin"
    PATH="$bun_dir:$PATH"
  fi
  command -v bun >/dev/null 2>&1 ||
    fail "pica runs on Bun. Install it, then run this again:
  curl -fsSL https://bun.sh/install | bash"

  case "$version" in
    latest) from="$releases/latest/download" ;;
    v*) from="$releases/download/$version" ;;
    *) from="$releases/download/v$version" ;;
  esac

  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' EXIT
  trap 'exit 1' INT TERM

  echo "Downloading pica ($version)" >&2
  for file in pica pica.sha256; do
    download "$from/$file" "$tmp_dir/$file" ||
      fail "could not download $from/$file"
  done

  expected="$(awk '{ print $1; exit }' "$tmp_dir/pica.sha256")"
  actual="$(sha256_of "$tmp_dir/pica")"
  if [ -z "$expected" ] || [ "$actual" != "$expected" ]; then
    fail "checksum mismatch: expected ${expected:-<missing>}, got $actual"
  fi

  chmod 755 "$tmp_dir/pica"
  installed="$("$tmp_dir/pica" --version)" || fail "the download does not run with bun $(bun --version)"

  # Copied beside the target and renamed: a running pica is never overwritten in place.
  mkdir -p "$install_dir"
  # The name is this process's own: two installs may run at once.
  cp "$tmp_dir/pica" "$install_dir/.pica.new.$$"
  mv -f "$install_dir/.pica.new.$$" "$install_dir/pica"

  echo "pica $installed is installed at $install_dir/pica"
  case ":$PATH:" in
    *":$install_dir:"*) ;;
    *) echo "It is not on your PATH yet: export PATH=\"$install_dir:\$PATH\"" ;;
  esac
  if [ -n "$bun_dir" ]; then
    echo "Bun is not on your PATH yet: open a new shell, or export PATH=\"$bun_dir:\$PATH\""
  fi
  echo "Next: export FAL_KEY=… (https://fal.ai/dashboard/keys), then pica --help"
}

main "$@"
