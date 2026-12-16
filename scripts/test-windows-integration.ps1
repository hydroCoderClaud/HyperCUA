$ErrorActionPreference = 'Stop'

$repositoryRoot = Split-Path -Parent $PSScriptRoot
$localDotnet = Join-Path $repositoryRoot '.tools/dotnet/dotnet.exe'
$dotnet = if (Test-Path -LiteralPath $localDotnet) {
  $localDotnet
} else {
  (Get-Command dotnet -ErrorAction Stop).Source
}

$sdkVersion = & $dotnet --version
if ($LASTEXITCODE -ne 0 -or $sdkVersion -notmatch '^10\.') {
  throw "HyperCUA Windows integration tests require the .NET 10 SDK. Found '$sdkVersion'."
}

if ($env:HYPERCUA_RUN_WINDOWS_INTERACTIVE_TESTS -eq '1') {
  & $dotnet publish (Join-Path $repositoryRoot 'native/windows/fixture/HyperCUA.Windows.Fixture.csproj') `
    --configuration Release `
    --runtime win-x64 `
    --output (Join-Path $repositoryRoot '.artifacts/windows/fixture/publish') `
    -p:PublishSingleFile=true
  if ($LASTEXITCODE -ne 0) {
    throw 'Windows integration fixture publish failed.'
  }
}

& npm run build:windows
if ($LASTEXITCODE -ne 0) {
  throw 'Windows helper build failed.'
}

& npm run build
if ($LASTEXITCODE -ne 0) {
  throw 'HyperCUA TypeScript build failed.'
}

& npm exec vitest run -- tests/windows-provider.integration.spec.ts tests/windows-provider.e2e.spec.ts
if ($LASTEXITCODE -ne 0) {
  throw 'Windows native integration test failed.'
}
