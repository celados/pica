#!/usr/bin/env sh
set -eu

repo="celados/pica"
version="${PICA_VERSION:-latest}"
install_dir="${PICA_INSTALL_DIR:-$HOME/.local/bin}"

usage() {
  cat <<'EOF'
Usage: install.sh [--version <tag>] [--dir <path>]

Installs or upgrades pica by overwriting the target file. pica ships as one Bun
bundle (`#!/usr/bin/env bun`), so it runs on any OS/arch that has Bun.
The repository is private: authenticate `gh` first (`gh auth login`).

Environment:
  PICA_VERSION       Release tag to install, for example v2.0.0. Defaults to latest.
  PICA_INSTALL_DIR   Install directory. Defaults to ~/.local/bin.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      if [ $# -lt 2 ]; then
        echo "install.sh: --version requires a value" >&2
        exit 2
      fi
      version="$2"
      shift 2
      ;;
    --dir)
      if [ $# -lt 2 ]; then
        echo "install.sh: --dir requires a value" >&2
        exit 2
      fi
      install_dir="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "install.sh: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

need() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "install.sh: missing required command: $1${2:+ ($2)}" >&2
    exit 1
  }
}

need gh "https://cli.github.com, then gh auth login"
need bun "pica runs on Bun: https://bun.sh"
need mktemp

if [ "$version" = "latest" ]; then
  version="$(gh release view --repo "$repo" --json tagName --jq '.tagName')"
  if [ -z "$version" ]; then
    echo "install.sh: could not resolve the latest release tag" >&2
    exit 1
  fi
else
  case "$version" in
    v*) ;;
    *) version="v${version}" ;;
  esac
fi

tmp_dir="$(mktemp -d)"
cleanup() {
  rm -rf "$tmp_dir"
}
trap cleanup EXIT INT TERM

echo "Downloading pica ${version} from ${repo}" >&2
gh release download "$version" \
  --repo "$repo" \
  --pattern pica \
  --pattern pica.sha256 \
  --dir "$tmp_dir" \
  --clobber >/dev/null

expected="$(awk '{ print $1; exit }' "${tmp_dir}/pica.sha256")"
if command -v sha256sum >/dev/null 2>&1; then
  actual="$(sha256sum "${tmp_dir}/pica" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  actual="$(shasum -a 256 "${tmp_dir}/pica" | awk '{print $1}')"
else
  echo "install.sh: sha256sum or shasum is required for checksum verification" >&2
  exit 1
fi
if [ -z "$expected" ] || [ "$actual" != "$expected" ]; then
  echo "install.sh: checksum mismatch for pica ${version}" >&2
  echo "  expected ${expected:-<missing>}" >&2
  echo "  actual   ${actual}" >&2
  exit 1
fi

mkdir -p "$install_dir"
cp "${tmp_dir}/pica" "${install_dir}/pica"
chmod 755 "${install_dir}/pica"

echo "pica $("${install_dir}/pica" --version) installed to ${install_dir}/pica"
case ":$PATH:" in
  *":$install_dir:"*) ;;
  *) echo "Add ${install_dir} to PATH if pica is not found." >&2 ;;
esac
