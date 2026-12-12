#!/bin/sh
# Orkestra on a new machine in one line (ADR-0504), macOS:
#   curl -fsSL https://raw.githubusercontent.com/mertdurukan/orkestra-dist/main/install.sh | sh
# Installs what is missing (node 24+, git, gh with Homebrew; Claude Code with its own installer), signs in to
# GitHub in the browser, installs the Claude Code plugin and runs `orkestra setup`: the sync repository of the
# GitHub sign-in, the path map and the `orkestra` command. Running it again only does what is still missing.
set -eu

say() { printf 'orkestra: %s\n' "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }
# The script itself comes on stdin; questions go to the terminal.
tty() { if [ -r /dev/tty ]; then "$@" </dev/tty; else "$@"; fi; }

if [ "$(uname -s)" = Darwin ]; then
  for brew in /opt/homebrew/bin/brew /usr/local/bin/brew; do
    if ! have brew && [ -x "$brew" ]; then eval "$("$brew" shellenv)"; fi
  done
  if ! have brew; then
    say "Homebrew yok. Yönetici parolası ister; önce bunu çalıştırın, sonra bu satırı yeniden:"
    say '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"'
    exit 1
  fi
  node_ok() { have node && node -e 'process.exit(+process.versions.node.split(".")[0] >= 24 ? 0 : 1)'; }
  node_ok || { say "node 24 kuruluyor"; brew install node || brew upgrade node; }
  node_ok || { say "node 24 kurulamadı (node -v: $(node -v 2>/dev/null || echo yok))"; exit 1; }
  # Without the developer tools /usr/bin/git is a stub that fails.
  git --version >/dev/null 2>&1 || { say "git kuruluyor"; brew install git; }
  have gh || { say "gh kuruluyor"; brew install gh; }
else
  for tool in node git gh; do
    have "$tool" || { say "$tool yok; bu betik araçları yalnız macOS'ta kurar. Kurup yeniden çalıştırın."; exit 1; }
  done
fi

if ! have claude; then
  say "Claude Code kuruluyor"
  curl -fsSL https://claude.ai/install.sh | bash
  PATH="$HOME/.local/bin:$PATH"; export PATH
fi

if ! gh auth status >/dev/null 2>&1; then
  say "GitHub girişi: tarayıcıda onaylayın"
  tty gh auth login --web --hostname github.com --git-protocol https
fi
gh auth setup-git

claude plugin marketplace add mertdurukan/orkestra-dist
claude plugin install orkestra@orkestra
claude plugin install orkestra-devir@orkestra
# An earlier install stays on its version; setup needs this one.
claude plugin update orkestra@orkestra
claude plugin update orkestra-devir@orkestra

claude_dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
package=$(node -e 'const p = require("path").join(process.argv[1], "plugins", "installed_plugins.json"); console.log(JSON.parse(require("fs").readFileSync(p, "utf8")).plugins["orkestra@orkestra"][0].installPath)' "$claude_dir")
node "$package/entry.mjs" cli.mts setup
say "kurulum bitti. Denetim: orkestra doctor (yeni terminalde). Claude Code'a giriş yapılmadıysa: claude"
