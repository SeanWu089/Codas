# Return an existing source installation when upgrading, or a free default
# directory for a fresh clone. Never pull into an unrelated Codas directory.
function Resolve-CodasCheckout {
  $default = Join-Path $env:USERPROFILE "Codas"
  foreach ($name in @("Codas", "Codas-Router", "CodasSol-Router")) {
    $path = Join-Path $env:USERPROFILE $name
    $manifest = Join-Path $path "package.json"
    if ((Test-Path -LiteralPath (Join-Path $path ".git")) -and
        (Test-Path -LiteralPath (Join-Path $path "src\agent.js") -PathType Leaf) -and
        (Test-Path -LiteralPath $manifest -PathType Leaf)) {
      try {
        $pkg = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json -ErrorAction Stop
        if ($pkg.name -in @("codas", "codas-router", "codassol-router")) { return $path }
      } catch {
        continue
      }
    }
  }
  if (Test-Path -LiteralPath $default) {
    throw "The Codas directory is occupied. Choose the existing checkout or move the unrelated folder first."
  }
  return $default
}
