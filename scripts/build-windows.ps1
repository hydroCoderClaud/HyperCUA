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
  throw "HyperCUA Windows helper requires the .NET 10 SDK. Found '$sdkVersion'."
}

& $dotnet publish (Join-Path $repositoryRoot 'native/windows/HyperCUA.Windows.csproj') `
  --configuration Release `
  --runtime win-x64 `
  --self-contained true `
  -p:PublishSingleFile=true `
  -p:IncludeNativeLibrariesForSelfExtract=true `
  -p:DebugType=None `
  --output (Join-Path $repositoryRoot 'dist/windows-x64')
if ($LASTEXITCODE -ne 0) {
  throw 'Windows helper publish failed.'
}
