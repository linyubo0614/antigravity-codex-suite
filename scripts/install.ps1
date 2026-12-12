& {
    $ErrorActionPreference = 'Stop'
    $git = Get-Command git -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $python = Get-Command python -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$git -or !$python) {
        throw 'Install Git and Python 3.10 or newer, add them to PATH, then retry.'
    }
    & $python.Source -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)'
    if ($LASTEXITCODE -ne 0) { throw 'Python 3.10 or newer is required.' }

    $remote = 'https://github.com/linyubo0614/antigravity-codex-suite.git'
    $checkout = Join-Path $env:USERPROFILE '.antigravity-codex-suite'
    if (!(Test-Path -LiteralPath $checkout)) {
        & $git.Source clone --branch main --single-branch $remote $checkout
        if ($LASTEXITCODE -ne 0) { throw "Git clone failed with exit code $LASTEXITCODE." }
    } else {
        if (!(Test-Path -LiteralPath (Join-Path $checkout '.git') -PathType Container)) {
            throw "Expected the suite checkout at $checkout. Move the existing path aside before retrying."
        }
        $origin = & $git.Source -C $checkout remote get-url origin
        if ($LASTEXITCODE -ne 0 -or $origin -ne $remote) { throw "Unexpected Git origin at $checkout." }
        $branch = & $git.Source -C $checkout branch --show-current
        if ($LASTEXITCODE -ne 0 -or $branch -ne 'main') { throw "Switch the suite checkout at $checkout to main." }
        & $git.Source -C $checkout pull --ff-only origin main
        if ($LASTEXITCODE -ne 0) { throw "Git update failed with exit code $LASTEXITCODE." }
    }

    $installerArgs = @('--all')
    if (![string]::IsNullOrWhiteSpace($env:AGY_SUITE_ARGS)) {
        $pattern = '("[^"]*"|''[^'']*''|[^\s"'']+)(?=\s|$)'
        $tokens = [regex]::Matches($env:AGY_SUITE_ARGS, $pattern)
        if (($env:AGY_SUITE_ARGS -replace $pattern, '') -match '\S') {
            throw 'AGY_SUITE_ARGS must contain whitespace-separated arguments. Quote arguments containing spaces.'
        }
        $installerArgs = @($tokens | ForEach-Object {
            $value = $_.Value
            if ($value.StartsWith('"') -or $value.StartsWith("'")) {
                $value.Substring(1, $value.Length - 2)
            } else {
                $value
            }
        })
    }
    $scriptPath = Join-Path $checkout 'scripts/install.py'
    $other = @($installerArgs | Where-Object { $_ -in @('--dry-run','--preflight','--versions','--version','--doctor','--fix','--uninstall','--help','-h') })
    if (!$other.Count) {
        & $python.Source -X utf8 $scriptPath --preflight @installerArgs
        if ($LASTEXITCODE -ne 0) { throw 'Preflight failed. No plugin files written.' }
    }
    & $python.Source -X utf8 $scriptPath @installerArgs
    if ($LASTEXITCODE -ne 0) { throw "Suite command failed with exit code $LASTEXITCODE." }
    if (!$other.Count) { Write-Host 'Restart Antigravity to load the plugins. Run scripts/doctor.py for full diagnostics.' }
}
