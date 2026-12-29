# No installation, enrollment, task registration or network access.
$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "../scripts/windows/resolve-checkout.ps1")
$original = $env:USERPROFILE
$root = Join-Path ([IO.Path]::GetTempPath()) ("codas-checkout-" + [guid]::NewGuid().ToString("N"))
function Assert-Checkout([string]$Name) {
  $found = Resolve-CodasCheckout
  if ($found -ne (Join-Path $root $Name)) { throw "Unexpected checkout selection for $Name" }
}
function Add-Fixture([string]$Name, [string]$Package) {
  $path = Join-Path $root $Name
  New-Item -Path (Join-Path $path "src") -ItemType Directory -Force | Out-Null
  New-Item -Path (Join-Path $path ".git") -ItemType Directory -Force | Out-Null
  Set-Content -LiteralPath (Join-Path $path "src/agent.js") -Value ""
  Set-Content -LiteralPath (Join-Path $path "package.json") -Value (@{name=$Package} | ConvertTo-Json)
}
New-Item -Path $root -ItemType Directory | Out-Null
try {
  $env:USERPROFILE = $root
  Assert-Checkout "Codas"
  Add-Fixture "Codas" "another-project"
  $blocked = $false
  try { Resolve-CodasCheckout | Out-Null } catch { $blocked = $_.Exception.Message.Contains("occupied") }
  if (-not $blocked) { throw "Unrelated checkout was selected" }
  Add-Fixture "CodasSol-Router" "codassol-router"
  Assert-Checkout "CodasSol-Router"
  Add-Fixture "Codas-Router" "codas-router"
  Assert-Checkout "Codas-Router"
  Add-Fixture "Codas" "codas"
  Assert-Checkout "Codas"
} finally {
  $env:USERPROFILE = $original
  if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
