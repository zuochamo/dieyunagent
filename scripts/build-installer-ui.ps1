param([string]$Version = '', [string]$SuggestedVersion = '', [switch]$SkipDeb, [switch]$SkipHeadless)

$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $Root

function Wait-Exit {
  Write-Host ''
  Write-Host 'Press Enter to close...'
  [void][System.Console]::ReadLine()
}

function Fail([string]$Message) {
  Write-Host ''
  Write-Host '========================================'
  Write-Host ' FAILED'
  Write-Host '========================================'
  Write-Host $Message
  Wait-Exit
  exit 1
}

function Invoke-Step([string]$Label, [scriptblock]$Action) {
  Write-Host ''
  Write-Host $Label
  & $Action
  if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { Fail "Step failed (exit $LASTEXITCODE): $Label" }
}

function Test-Env([string]$Name) {
  $v = [Environment]::GetEnvironmentVariable($Name, 'Process')
  if (-not $v) { $v = [Environment]::GetEnvironmentVariable($Name, 'User') }
  if (-not $v) { $v = [Environment]::GetEnvironmentVariable($Name, 'Machine') }
  return [string]$v
}

# 子进程只继承**本进程的环境块**：Test-Env 会回落到 User/Machine 层，于是
# 「前置检查通过」而真正干活的 node / cargo 子进程读不到值 —— 检查是绿的，步骤是死的。
# （2026-12-07 实测：COS 凭据只在用户级注册表里，第 6 步报 [cos] Missing COS_SECRET_ID。）
# 凡是**要传给子进程**的变量都走这个，别用 Test-Env：这里顺手把它导出到本进程。
function Import-Env([string]$Name) {
  $v = Test-Env $Name
  if ($v -and -not [Environment]::GetEnvironmentVariable($Name, 'Process')) {
    [Environment]::SetEnvironmentVariable($Name, $v, 'Process')
  }
  return $v
}

# Ubuntu 包只能在 Linux 构建机上打（deb 里是 Linux ELF core + Linux .node），走 pack:deb:remote。
# 「有没有构建机」的唯一判据与 pack-deb-remote.cjs 读的是同一对来源：
# 环境变量 DIEYUN_LINUX_CORE_SSH 或 dieyun-linux-build.local.json 的 ssh 字段。
function Test-DebHost {
  if (Import-Env 'DIEYUN_LINUX_CORE_SSH') { return $true }
  $cfg = Join-Path $Root 'dieyun-linux-build.local.json'
  if (-not (Test-Path $cfg)) { return $false }
  try {
    $json = Get-Content $cfg -Raw | ConvertFrom-Json
  } catch {
    return $false
  }
  return [bool]("$($json.ssh)".Trim())
}

$debHostReady = Test-DebHost

# headless（服务器版）的 apt 源发在「和消费版同一个站点」的子路径上（docs/HEADLESS.md §8.1）：
# 站点根 = Y:\client-electron\updates-published（:3099 的 ROOT），apt 目录是它的 apt/dieyun/pool/。
# 以前这一步在发版脚本里根本没有 —— 桌面/手机发了 16 个版本，服务器的 apt 源还停在 0.1.76
# （2026-11-08），服务器上 `apt policy` 于是永远说「已是最新 0.1.75」。见 docs/UPDATE-MODULE-REVIEW.md。
$aptSite = Join-Path 'Y:' 'client-electron\updates-published\apt\dieyun'

Clear-Host
Write-Host '========================================'
Write-Host ' Dieyun Agent - Full Build'
Write-Host '========================================'
Write-Host ''
Write-Host ' [1/7] Set PC + mobile version'
Write-Host ' [2/7] PC NSIS (Rust cargo + npm run build:nsis)'
if ($SkipDeb) {
  Write-Host ' [3/7] Ubuntu deb - skipped (-SkipDeb)'
} elseif ($debHostReady) {
  Write-Host ' [3/7] Ubuntu deb (npm run pack:deb:remote on the Linux build host)'
} else {
  Write-Host ' [3/7] Ubuntu deb - skipped (no Linux build host configured)'
}
Write-Host ' [4/7] Android APK (ANDROID_HOME required)'
Write-Host ' [5/7] Publish to Y drive'
Write-Host ' [6/7] Upload to Tencent COS'
if ($SkipHeadless) {
  Write-Host ' [7/7] Headless deb + apt source - skipped (-SkipHeadless)'
} elseif ($debHostReady) {
  Write-Host ' [7/7] Headless deb (npm run build:headless) + publish to <Y:>\apt\dieyun'
} else {
  Write-Host ' [7/7] Headless deb - skipped (no Linux build host); apt source will NOT be refreshed'
}
Write-Host ''

if ($SuggestedVersion) {
  $currentDev = ''
  try {
    $pkg = Get-Content (Join-Path $Root 'package.json') -Raw | ConvertFrom-Json
    if ($pkg.version) { $currentDev = "$($pkg.version)".Trim() }
  } catch { $currentDev = '' }
  if ($currentDev) { Write-Host " Current dev version (package.json): $currentDev" }
  Write-Host " Suggested release version (PC + mobile): $SuggestedVersion"
  Write-Host ''
}

# The suggestion is only a pre-fill: the operator still confirms before anything is written.
if (-not $Version) {
  $hint = 'Version (e.g. 0.0.47)'
  if ($SuggestedVersion) { $hint = "Version [$SuggestedVersion] (Enter = accept, or type another)" }
  $entered = Read-Host $hint
  $typed = ''
  if ($null -ne $entered) { $typed = $entered.Trim() }
  if ($typed) {
    $Version = $typed
  } elseif ($SuggestedVersion) {
    $Version = $SuggestedVersion
  }
}
$Version = $Version.Trim()
if (-not $Version) { Fail 'Version is empty.' }

if (-not (Import-Env 'ANDROID_HOME')) {
  Fail 'ANDROID_HOME is not set. Install Android Studio SDK (API 34, Build-Tools 34.0.0), set ANDROID_HOME, reopen terminal.'
}

if (-not (Import-Env 'COS_SECRET_ID')) { Fail 'COS_SECRET_ID is not set.' }
if (-not (Import-Env 'COS_SECRET_KEY')) { Fail 'COS_SECRET_KEY is not set.' }

if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
  Fail 'cargo not found. Install Rust from https://rustup.rs/ then reopen terminal.'
}

try {
  Invoke-Step "[1/7] Set version: $Version" { node scripts/set-app-version.cjs $Version }

  $npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
  if (-not $npm) { $npm = Get-Command npm -ErrorAction SilentlyContinue }
  if (-not $npm) { Fail 'npm not found. Install Node.js.' }

  Invoke-Step '[2/7] Build PC NSIS installer' {
    Write-Host "      cmd: $($npm.Name) run build:nsis"
    & $npm.Source run build:nsis
  }

  $Version = ([string]((Get-Content (Join-Path $Root 'package.json') -Raw | ConvertFrom-Json).version)).Trim()
  $distRoot = (& node (Join-Path $Root 'scripts\resolve-build-dist.cjs')).Trim()
  $pcExe = Join-Path $distRoot "dieyunagent-Setup-$Version.exe"
  $pcMap = Join-Path $distRoot "dieyunagent-Setup-$Version.exe.blockmap"
  $latestYml = Join-Path $distRoot 'latest.yml'
  foreach ($f in @($pcExe, $pcMap, $latestYml)) {
    if (-not (Test-Path $f)) {
      $found = @(Get-ChildItem $distRoot -Filter 'dieyunagent-Setup-*.exe' -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
      Fail "Missing: $f`nFound: $(if ($found.Count) { $found -join ', ' } else { '(none)' })"
    }
  }
  Write-Host "      PC installer: $pcExe ($((Get-Item $pcExe).Length) bytes)"

  # 产物名来自 package.json build.deb.artifactName（dieyunagent_${version}_amd64.deb）
  $debPath = Join-Path $distRoot "dieyunagent_${Version}_amd64.deb"
  if ($SkipDeb) {
    Write-Host ''
    Write-Host ' [3/7] Build Ubuntu deb - skipped (-SkipDeb)'
  } elseif (-not $debHostReady) {
    Write-Host ''
    Write-Host ' [3/7] Build Ubuntu deb - skipped (no Linux build host)'
    Write-Host '       Configure dieyun-linux-build.local.json (ssh) or DIEYUN_LINUX_CORE_SSH to enable.'
  } else {
    Invoke-Step '[3/7] Build Ubuntu deb (pack:deb:remote)' {
      Write-Host "      cmd: $($npm.Name) run pack:deb:remote"
      & $npm.Source run pack:deb:remote
    }
    if (-not (Test-Path $debPath)) { Fail "Missing: $debPath" }
    Write-Host "      Ubuntu deb: $debPath ($((Get-Item $debPath).Length) bytes)"
  }

  Invoke-Step '[4/7] Build Android APK' {
    $s = Join-Path $Root 'mobile-app\android\build-manual.ps1'
    & powershell -NoProfile -ExecutionPolicy Bypass -File $s
  }

  $mobileApk = Join-Path $Root "dist\mobile\dieyun-mobile-$Version.apk"
  $mobileJson = Join-Path $Root 'dist\mobile\mobile-latest.json'
  foreach ($f in @($mobileApk, $mobileJson)) { if (-not (Test-Path $f)) { Fail "Missing: $f" } }
  Write-Host "      Android APK: $mobileApk ($((Get-Item $mobileApk).Length) bytes)"

  Invoke-Step '[5/7] Publish to Y drive' { cmd /c 'scripts\publish-updates-to-y.bat' }
  Invoke-Step '[6/7] Upload to Tencent COS' { node scripts/upload-updates-cos.mjs }

  # [7/7] 服务器（headless）包：打 deb → 追加进站点的 apt 源 → 索引自检。
  #
  # 为什么必须在发版脚本里（而不是靠人记得手敲）：服务器版不走桌面自动更新通道，
  # 它的「有没有新版本」完全等于「apt 源里有没有更新的 deb」。这条链一断，服务器上
  # `apt-cache policy` 会一直报旧版本，网页「关于 → 检查更新」也如实说「已是最新」——
  # 看起来像没发版，其实是源没刷新（2026-11-08 起停了 16 个版本就是这个）。
  # 「跳过」必须显式且说清楚：不许静默不发。
  if ($SkipHeadless) {
    Write-Host ''
    Write-Host ' [7/7] Headless deb + apt source - skipped (-SkipHeadless)'
    Write-Host '       The server-side apt source will NOT get this release.'
  } elseif (-not $debHostReady) {
    Write-Host ''
    Write-Host ' [7/7] Headless deb - skipped (no Linux build host)'
    Write-Host '       pack:dieyun-core:linux needs a Linux core binary: configure'
    Write-Host '       dieyun-linux-build.local.json (ssh) or DIEYUN_LINUX_CORE_SRC, then rerun.'
    Write-Host '       THE SERVER-SIDE APT SOURCE IS NOT REFRESHED.'
  } else {
    Invoke-Step '[7/7] Build headless deb (build:headless)' {
      Write-Host "      cmd: $($npm.Name) run build:headless"
      & $npm.Source run build:headless
    }
    $headlessDeb = Join-Path $distRoot "dieyun-headless_${Version}_amd64.deb"
    if (-not (Test-Path $headlessDeb)) { Fail "Missing: $headlessDeb" }
    Write-Host "      Headless deb: $headlessDeb ($((Get-Item $headlessDeb).Length) bytes)"

    # build:headless 只写本仓 release\headless-apt\；服务器读的是站点目录，必须显式 --out。
    if (Test-Path 'Y:\') {
      Invoke-Step "[7/7] Publish apt source to $aptSite" {
        node (Join-Path $Root 'scripts\publish-headless-apt.cjs') --out $aptSite
      }
      Invoke-Step '[7/7] Verify apt index' {
        node (Join-Path $Root 'scripts\publish-headless-apt.cjs') --verify (Join-Path $aptSite 'pool')
      }
    } else {
      Write-Host ''
      Write-Host ' [WARN] Y: is not mapped: refreshed only release\headless-apt\. Publish it later:'
      Write-Host "        node scripts\publish-headless-apt.cjs --out `"$aptSite`""
    }
  }

  Write-Host ''
  Write-Host '========================================'
  Write-Host ' ALL DONE'
  Write-Host '========================================'
  Write-Host " PC: $pcExe"
  if ($debHostReady -and -not $SkipDeb) {
    Write-Host " DEB: $debPath"
  } else {
    Write-Host ' DEB: skipped (not built, not published)'
  }
  Write-Host " APK: $mobileApk"
  Write-Host (' Y: ' + (Join-Path 'Y:' 'client-electron\updates-published'))
  if ($SkipHeadless -or -not $debHostReady) {
    Write-Host ' HEADLESS: skipped (apt source NOT refreshed for this release)'
  } else {
    Write-Host " HEADLESS: $(Join-Path $distRoot "dieyun-headless_${Version}_amd64.deb") -> $aptSite"
  }
  Wait-Exit
  exit 0
} catch {
  Fail ($_.Exception.Message)
}
