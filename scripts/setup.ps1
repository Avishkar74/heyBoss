# Set up the voice sidecar. Safe to re-run; works with Windows PowerShell 5.1.
#
#   powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
#
# It creates voice\.venv, installs voice\requirements.txt into it from wheels only (no
# package install scripts run), fetches the Piper voice and the Whisper model into
# voice\models if they are missing, then runs the sidecar's self-test. It does not change
# the shell profile, PATH, the global Python or any other virtual environment.
#
# Minimum release age: this repository does not install a package released less than
# 7 days earlier. piper-tts 1.9.2 is a recorded exception: it was 3 days old when first
# installed, is pinned by docs/voice-plan.md and comes from the same publisher as 1.9.0
# and 1.9.1. See HANDOFF.md. The exception covers that one pin only.
#
# voice\constraints.txt pins the transitive packages too, so a fresh install cannot resolve
# a newer release. Regenerating it is a deliberate, reviewed act.

$ErrorActionPreference = 'Continue'

$root = Split-Path -Parent $PSScriptRoot
$venv = Join-Path $root 'voice\.venv'
$venvPython = Join-Path $venv 'Scripts\python.exe'
$requirements = Join-Path $root 'voice\requirements.txt'
$constraints = Join-Path $root 'voice\constraints.txt'
$piperDir = Join-Path $root 'voice\models\piper'
$whisperDir = Join-Path $root 'voice\models\whisper'
$voiceName = 'en_US-lessac-medium'

function Stop-Setup([string]$step) {
    Write-Output "setup: FAILED $step"
    exit 1
}

function Test-NonEmpty([string]$file) {
    (Test-Path -LiteralPath $file -PathType Leaf) -and ((Get-Item -LiteralPath $file).Length -gt 0)
}

# 1. A Python 3.10 or newer: the py launcher first, then python.
$versionCheck = 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)'
$python = $null
$pythonArgs = @()
if (Get-Command py -ErrorAction SilentlyContinue) {
    & py -3 -c $versionCheck 2>$null
    if ($LASTEXITCODE -eq 0) {
        $python = 'py'
        $pythonArgs = @('-3')
    }
}
if (-not $python -and (Get-Command python -ErrorAction SilentlyContinue)) {
    & python -c $versionCheck 2>$null
    if ($LASTEXITCODE -eq 0) { $python = 'python' }
}
if (-not $python) {
    Write-Output 'Python 3.10 or newer was not found (tried "py -3" and "python"). Install it from python.org and run this again.'
    Stop-Setup 'python'
}

# 2. The virtual environment.
if (Test-Path -LiteralPath $venvPython) {
    Write-Output 'venv: voice\.venv already exists'
} else {
    Write-Output 'venv: creating voice\.venv (nothing downloaded)'
    & $python @pythonArgs -m venv $venv
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $venvPython)) { Stop-Setup 'venv' }
}

# 3. Packages, from wheels only.
if (-not (Test-Path -LiteralPath $constraints -PathType Leaf)) { Stop-Setup 'constraints' }
$before = (& $venvPython -m pip --disable-pip-version-check freeze) -join "`n"
& $venvPython -m pip --disable-pip-version-check --require-virtualenv install --only-binary ':all:' -r $requirements -c $constraints
if ($LASTEXITCODE -ne 0) { Stop-Setup 'pip install' }
$after = (& $venvPython -m pip --disable-pip-version-check freeze) -join "`n"
if ($before -eq $after) {
    Write-Output 'packages: already installed, nothing downloaded'
} else {
    Write-Output 'packages: DOWNLOADED from PyPI or taken from pip''s cache (about 200 MB on a first install)'
}

Push-Location $root
try {
    # 4. The Piper voice.
    $onnx = Join-Path $piperDir "$voiceName.onnx"
    if ((Test-NonEmpty $onnx) -and (Test-NonEmpty "$onnx.json")) {
        Write-Output 'piper voice: already present, nothing downloaded'
    } else {
        Write-Output "piper voice: DOWNLOADING $voiceName (about 63 MB)"
        New-Item -ItemType Directory -Force -Path $piperDir | Out-Null
        & $venvPython -m piper_tts.download_voices $voiceName --data-dir $piperDir
        if ($LASTEXITCODE -ne 0 -or -not (Test-NonEmpty $onnx) -or -not (Test-NonEmpty "$onnx.json")) {
            Stop-Setup 'piper voice download'
        }
    }

    # 5. The Whisper model.
    $snapshots = Join-Path $whisperDir 'models--Systran--faster-whisper-base.en\snapshots\*\model.bin'
    if (Test-Path -Path $snapshots) {
        Write-Output 'whisper model: already present, nothing downloaded'
    } else {
        Write-Output 'whisper model: DOWNLOADING base.en (about 145 MB)'
        New-Item -ItemType Directory -Force -Path $whisperDir | Out-Null
        # Single quotes only inside the code: 5.1 drops double quotes passed to a program.
        $fetch = 'import sys; from faster_whisper import download_model; download_model(''base.en'', cache_dir=sys.argv[1])'
        & $venvPython -c $fetch $whisperDir
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -Path $snapshots)) { Stop-Setup 'whisper model download' }
    }

    # 6. The self-test prints one JSON line.
    & $venvPython -m voice.main --self-test
    if ($LASTEXITCODE -ne 0) { Stop-Setup 'self-test' }
} finally {
    Pop-Location
}

Write-Output 'setup: OK'
exit 0
