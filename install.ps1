# Orkestra on a new machine in one line (ADR-0504), Windows PowerShell:
#   irm https://raw.githubusercontent.com/mertdurukan/orkestra-dist/main/install.ps1 | iex
# Installs what is missing (node 24+, git, gh with winget; Claude Code with its own installer), signs in to
# GitHub in the browser, installs the Claude Code plugin and runs `orkestra setup`: the sync repository of the
# GitHub sign-in, the path map and the `orkestra` command. Running it again only does what is still missing.
# A script block keeps its variables and settings out of the caller's session; `return` never closes the window.
& {
  $ErrorActionPreference = 'Stop'
  function Write-Step($text) { Write-Host "orkestra: $text" }
  function Test-Tool($name) { [bool](Get-Command $name -ErrorAction SilentlyContinue) }
  function Update-SessionPath {
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') + ";$HOME\.local\bin"
  }
  function Install-Tool($id) {
    winget install --id $id --exact --silent --accept-package-agreements --accept-source-agreements
    Update-SessionPath
  }
  function Invoke-Native($what) {
    if ($LASTEXITCODE -ne 0) { throw "$what başarısız (çıkış kodu $LASTEXITCODE)" }
  }
  function Test-Node {
    if (-not (Test-Tool node)) { return $false }
    node -e "process.exit(+process.versions.node.split('.')[0] >= 24 ? 0 : 1)"
    return $LASTEXITCODE -eq 0
  }

  if (-not (Test-Tool winget)) { Write-Step 'winget yok; Microsoft Store''dan "App Installer" kurup yeniden çalıştırın.'; return }
  if (-not (Test-Node)) { Write-Step 'node 24 kuruluyor'; Install-Tool OpenJS.NodeJS }
  if (-not (Test-Node)) { Write-Step 'node 24 kurulamadı; yeni bir PowerShell penceresinde yeniden çalıştırın.'; return }
  if (-not (Test-Tool git)) { Write-Step 'git kuruluyor'; Install-Tool Git.Git }
  if (-not (Test-Tool gh)) { Write-Step 'gh kuruluyor'; Install-Tool GitHub.cli }
  if (-not (Test-Tool claude)) {
    Write-Step 'Claude Code kuruluyor'
    Invoke-RestMethod https://claude.ai/install.ps1 | Invoke-Expression
    Update-SessionPath
  }

  # Windows PowerShell 5.1 turns redirected native stderr into a terminating error under 'Stop'.
  $signedIn = & { $ErrorActionPreference = 'Continue'; gh auth status *> $null; $LASTEXITCODE -eq 0 }
  if (-not $signedIn) {
    Write-Step 'GitHub girişi: tarayıcıda onaylayın'
    gh auth login --web --hostname github.com --git-protocol https; Invoke-Native 'gh auth login'
  }
  gh auth setup-git; Invoke-Native 'gh auth setup-git'

  claude plugin marketplace add mertdurukan/orkestra-dist; Invoke-Native 'claude plugin marketplace add'
  claude plugin install orkestra@orkestra; Invoke-Native 'claude plugin install orkestra'
  claude plugin install orkestra-devir@orkestra; Invoke-Native 'claude plugin install orkestra-devir'
  # An earlier install stays on its version; setup needs this one.
  claude plugin update orkestra@orkestra; Invoke-Native 'claude plugin update orkestra'
  claude plugin update orkestra-devir@orkestra; Invoke-Native 'claude plugin update orkestra-devir'

  $claudeDir = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $HOME '.claude' }
  $installed = Get-Content (Join-Path $claudeDir 'plugins\installed_plugins.json') -Raw | ConvertFrom-Json
  $package = $installed.plugins.'orkestra@orkestra'[0].installPath
  node (Join-Path $package 'entry.mjs') cli.mts setup; Invoke-Native 'orkestra setup'
  Write-Step 'kurulum bitti. Denetim: orkestra doctor (yeni pencerede). Claude Code''a giriş yapılmadıysa: claude'
}
