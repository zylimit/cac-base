#!/usr/bin/env pwsh
# # risk: high
# .cac/tests/ps1-shell.test.ps1 - End-to-end PowerShell smoke & contract test suite.
# Pure ASCII UTF-8 without BOM. Compatible with Windows PowerShell 5.1 and PowerShell 7+ (pwsh).
# Covers:
#   1. No-BOM, pure-ASCII, and PowerShell Language.Parser AST verification on setup.ps1, windows-host-probe.ps1, and self
#   2. Unknown flag (--dryrun) and Windows reserved segment (CON) rejection (exit 2, zero mkdir)
#   3. setup.ps1 -DryRun zero-write guarantee
#   4. Default lightweight install (zero root file intrusion: only .cac at root, non-empty .cac/rules/AGENTS.md) + doctor.mjs health verification
#   5. setup.ps1 -WithHarness optional bundle + doctor.mjs verification
#   6. 3-way conflict protection on .cac/rules/AGENTS.md & .cac/rules/file-structure.md (.cac-base-new sidecars, user edits and FEEDBACK-INDEX.md preserved)
#   7. setup.ps1 -Uninstall safe teardown (removes unmodified managed files, keeps user-modified .cac/rules/AGENTS.md & rules)
#   8. Multi-tool coexistence: install -> upgrade -Force -> -Uninstall -Force preserves external AGENTS.md, .claude/CLAUDE.md, .agents/rules/init.md, .cursor/rules/init.mdc byte-for-byte
#   9. scripts/windows-host-probe.ps1 -SetupOnly sandbox & redaction smoke check
#  10. External cwd setup.ps1 doctor -SourceCheck / --source-check
#  11. [Red-lock REQ-13] Mixed-case subcommand (setup.ps1 Doctor -DryRun / Doctor) must execute doctor or fail fast, never install into ./Doctor/.cac/

[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

$RepoRoot = [System.IO.Path]::GetFullPath((Join-Path (Join-Path $PSScriptRoot '..') '..'))
$SetupPs1 = Join-Path $RepoRoot 'setup.ps1'
$ProbePs1 = Join-Path (Join-Path $RepoRoot 'scripts') 'windows-host-probe.ps1'
$SelfPs1  = Join-Path (Join-Path (Join-Path $RepoRoot '.cac') 'tests') 'ps1-shell.test.ps1'

$PsExe = $null
try {
  $PsExe = (Get-Process -Id $PID).Path
} catch {
  $PsExe = $null
}
if (-not $PsExe) {
  $pwshCmd = Get-Command pwsh -ErrorAction SilentlyContinue
  if ($pwshCmd) {
    $PsExe = $pwshCmd.Source
  } else {
    $PsExe = 'powershell'
  }
}

$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
function Write-Utf8NoBom([string]$FilePath, [string]$Text) {
  $parent = Split-Path -Parent $FilePath
  if ($parent -and -not (Test-Path -LiteralPath $parent)) {
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
  }
  [System.IO.File]::WriteAllText($FilePath, $Text, $Utf8NoBom)
}

function Invoke-PsScript([string]$ScriptPath, [string[]]$ScriptArgs) {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $stdoutLines = & $PsExe -NoProfile -File $ScriptPath @ScriptArgs 2>$null
    $rc = $LASTEXITCODE
    $stdoutText = ($stdoutLines | Out-String).Trim()
    return @{ ExitCode = $rc; Stdout = $stdoutText }
  } finally {
    $ErrorActionPreference = $prev
  }
}

function Invoke-NodeJson([string]$ScriptPath, [string[]]$NodeArgs) {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $stdoutLines = & node $ScriptPath @NodeArgs 2>$null
    $rc = $LASTEXITCODE
    $stdoutText = ($stdoutLines | Out-String).Trim()
    return @{ ExitCode = $rc; Stdout = $stdoutText }
  } finally {
    $ErrorActionPreference = $prev
  }
}

$PassCount = 0
function Assert-True([bool]$Condition, [string]$Message) {
  if (-not $Condition) {
    throw "ASSERTION FAILED: $Message"
  }
}

function Step-Pass([string]$Label) {
  $script:PassCount++
  Write-Host ("ok {0} - {1}" -f $script:PassCount, $Label)
}

# 1. PowerShell AST, No-BOM, and Pure-ASCII check
$PsFiles = @(
  @{ Name = 'setup.ps1'; Path = $SetupPs1 },
  @{ Name = 'scripts/windows-host-probe.ps1'; Path = $ProbePs1 },
  @{ Name = '.cac/tests/ps1-shell.test.ps1'; Path = $SelfPs1 }
)

foreach ($item in $PsFiles) {
  Assert-True (Test-Path -LiteralPath $item.Path) ("Missing PowerShell script: " + $item.Name)
  $bytes = [System.IO.File]::ReadAllBytes($item.Path)
  $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
  Assert-True (-not $hasBom) ("UTF-8 BOM detected in " + $item.Name)

  for ($idx = 0; $idx -lt $bytes.Length; $idx++) {
    Assert-True ($bytes[$idx] -lt 0x80) ("Non-ASCII byte 0x{0:X2} at offset {1} in {2}" -f $bytes[$idx], $idx, $item.Name)
  }

  $tokens = $null
  $parseErrors = $null
  [void][System.Management.Automation.Language.Parser]::ParseFile($item.Path, [ref]$tokens, [ref]$parseErrors)
  if ($parseErrors -and $parseErrors.Count -gt 0) {
    throw ("PowerShell AST parse error in {0}: {1}" -f $item.Name, $parseErrors[0].Message)
  }
}
Step-Pass 'AST parse, no-BOM, and pure-ASCII check passed for setup.ps1, windows-host-probe.ps1, and ps1-shell.test.ps1'

$TmpBase = Join-Path ([System.IO.Path]::GetTempPath()) ('cac-ps1-test-' + [Guid]::NewGuid().ToString('N').Substring(0, 12))
$ProbeSandboxToClean = $null

try {
  New-Item -ItemType Directory -Path $TmpBase -Force | Out-Null

  # 2. Reject unknown option --dryrun and Windows reserved device name CON (exit 2, zero mkdir)
  $workCwd = Join-Path $TmpBase 'cwd-guard'
  New-Item -ItemType Directory -Path $workCwd -Force | Out-Null

  Push-Location -LiteralPath $workCwd
  try {
    $rTypo = Invoke-PsScript $SetupPs1 @('--dryrun')
    $rCase = Invoke-PsScript $SetupPs1 @('--Dry-Run')
  } finally {
    Pop-Location
  }
  Assert-True ($rTypo.ExitCode -eq 2) ("Expected setup.ps1 --dryrun to exit 2, got " + $rTypo.ExitCode)
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $workCwd '--dryrun'))) 'setup.ps1 must NOT create directory --dryrun'
  Assert-True ($rCase.ExitCode -eq 2) ("Expected setup.ps1 --Dry-Run to exit 2, got " + $rCase.ExitCode)
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $workCwd '--Dry-Run'))) 'setup.ps1 must NOT create directory --Dry-Run'

  $conTarget = Join-Path $TmpBase 'CON'
  $rCon = Invoke-PsScript $SetupPs1 @($conTarget)
  Assert-True ($rCon.ExitCode -eq 2) ("Expected setup.ps1 CON path rejection exit 2, got " + $rCon.ExitCode)
  Assert-True (-not (Test-Path -LiteralPath $conTarget)) 'setup.ps1 must NOT create reserved CON directory'
  Step-Pass 'Unknown option (--dryrun) and reserved segment (CON) rejected with exit 2 and zero filesystem side effects'

  # 3. setup.ps1 -DryRun leaves zero files on disk
  $dryTarget = Join-Path $TmpBase 'dry-target'
  $rDry = Invoke-PsScript $SetupPs1 @($dryTarget, '-DryRun', '-WithHarness', '-WithTests')
  Assert-True ($rDry.ExitCode -eq 0) ("setup.ps1 -DryRun failed with exit " + $rDry.ExitCode)
  Assert-True (-not (Test-Path -LiteralPath $dryTarget)) 'setup.ps1 -DryRun must not create target directory'
  Step-Pass 'setup.ps1 -DryRun succeeded with zero writes'

  # 4. Default lightweight install (zero root file intrusion) + doctor.mjs
  $lightTarget = Join-Path $TmpBase 'light-target'
  $rLight = Invoke-PsScript $SetupPs1 @('-Target', $lightTarget)
  Assert-True ($rLight.ExitCode -eq 0) ("setup.ps1 lightweight install failed with exit " + $rLight.ExitCode)

  $topNames = @(Get-ChildItem -LiteralPath $lightTarget -Force | Select-Object -ExpandProperty Name | Sort-Object)
  Assert-True (($topNames -join ',') -eq '.cac') ("Expected only .cac at root (zero root intrusion), got: " + ($topNames -join ','))
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $lightTarget 'AGENTS.md'))) 'Root AGENTS.md must NOT exist after install'
  $lightCacAgents = Join-Path $lightTarget '.cac/rules/AGENTS.md'
  Assert-True (Test-Path -LiteralPath $lightCacAgents) 'Expected .cac/rules/AGENTS.md to exist'
  Assert-True ((Get-Item -LiteralPath $lightCacAgents).Length -gt 0) 'Expected .cac/rules/AGENTS.md to be non-empty'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $lightTarget '.cac/harness/ext'))) 'Lightweight install must omit .cac/harness/ext'

  $lightDoctor = Join-Path (Join-Path (Join-Path $lightTarget '.cac') 'scripts') 'doctor.mjs'
  $rDocLight = Invoke-NodeJson $lightDoctor @($lightTarget, '--json')
  Assert-True ($rDocLight.ExitCode -eq 0) ("doctor.mjs failed on lightweight target: " + $rDocLight.Stdout)
  $docLightObj = $rDocLight.Stdout | ConvertFrom-Json
  Assert-True ([bool]$docLightObj.ok) 'doctor.mjs JSON ok must be true on lightweight target'
  Step-Pass 'Default lightweight install and doctor.mjs --json passed with zero root file intrusion'

  # 5. Install with -WithHarness + doctor.mjs
  $fullTarget = Join-Path $TmpBase 'full-target'
  $rFull = Invoke-PsScript $SetupPs1 @('install', '-Target', $fullTarget, '-WithHarness')
  Assert-True ($rFull.ExitCode -eq 0) ("setup.ps1 -WithHarness install failed with exit " + $rFull.ExitCode)
  Assert-True (Test-Path -LiteralPath (Join-Path $fullTarget '.cac/FRAMEWORK-MANIFEST.json')) 'Missing FRAMEWORK-MANIFEST.json'
  Assert-True (Test-Path -LiteralPath (Join-Path $fullTarget '.cac/FRAMEWORK-MANIFEST-OPTIONAL.json')) 'Missing FRAMEWORK-MANIFEST-OPTIONAL.json'
  Assert-True (Test-Path -LiteralPath (Join-Path $fullTarget '.cac/rules/harness-large-repo.md')) 'Missing synced .cac/rules/harness-large-repo.md'

  $fullDoctor = Join-Path (Join-Path (Join-Path $fullTarget '.cac') 'scripts') 'doctor.mjs'
  $rDocFull = Invoke-NodeJson $fullDoctor @($fullTarget, '--json')
  Assert-True ($rDocFull.ExitCode -eq 0) ("doctor.mjs failed on -WithHarness target: " + $rDocFull.Stdout)
  Step-Pass 'setup.ps1 -WithHarness install and doctor.mjs --json passed'

  # 6. Conflict protection (.cac-base-new sidecar) on .cac/rules/AGENTS.md & .cac/rules/file-structure.md and FEEDBACK-INDEX.md preservation
  $agentsFile = Join-Path $fullTarget '.cac/rules/AGENTS.md'
  $origAgents = [System.IO.File]::ReadAllText($agentsFile)
  Write-Utf8NoBom $agentsFile ($origAgents + "`n# Local Windows Team Rule`n")

  $ruleFile = Join-Path $fullTarget '.cac/rules/file-structure.md'
  $origRule = [System.IO.File]::ReadAllText($ruleFile)
  Write-Utf8NoBom $ruleFile ($origRule + "`n<!-- custom-ps1-rule -->`n")

  $fbIndex = Join-Path $fullTarget '.cac/feedback/FEEDBACK-INDEX.md'
  $customFb = "# FEEDBACK-INDEX`n- fb-win-001: keep me`n"
  Write-Utf8NoBom $fbIndex $customFb

  $rUpg = Invoke-PsScript $SetupPs1 @('upgrade', '-Target', $fullTarget, '-WithHarness')
  Assert-True ($rUpg.ExitCode -eq 0) ("setup.ps1 upgrade failed with exit " + $rUpg.ExitCode)
  Assert-True (Test-Path -LiteralPath ($agentsFile + '.cac-base-new')) 'Expected .cac/rules/AGENTS.md.cac-base-new'
  Assert-True (Test-Path -LiteralPath ($ruleFile + '.cac-base-new')) 'Expected file-structure.md.cac-base-new'
  Assert-True ([System.IO.File]::ReadAllText($agentsFile).Contains('Local Windows Team Rule')) '.cac/rules/AGENTS.md user edit was overwritten'
  Assert-True ([System.IO.File]::ReadAllText($ruleFile).Contains('custom-ps1-rule')) 'file-structure.md user edit was overwritten'
  Assert-True ([System.IO.File]::ReadAllText($fbIndex) -eq $customFb) 'FEEDBACK-INDEX.md was overwritten on upgrade'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $fullTarget 'AGENTS.md'))) 'upgrade must not create root AGENTS.md'
  Step-Pass '3-way upgrade preserved user edits in .cac/rules/AGENTS.md & rules via .cac-base-new and left FEEDBACK-INDEX.md untouched'

  # 7. Uninstall removes unmodified managed files while keeping user-modified .cac/rules/AGENTS.md and rule
  Remove-Item -LiteralPath ($agentsFile + '.cac-base-new'), ($ruleFile + '.cac-base-new') -Force
  $rUninst = Invoke-PsScript $SetupPs1 @('-Uninstall', '-Target', $fullTarget)
  Assert-True ($rUninst.ExitCode -eq 0) ("setup.ps1 -Uninstall failed with exit " + $rUninst.ExitCode)
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $fullTarget '.cac/FRAMEWORK-MANIFEST.json'))) 'FRAMEWORK-MANIFEST.json must be removed on uninstall'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $fullTarget '.cac/scripts/doctor.mjs'))) 'Unmodified doctor.mjs must be removed on uninstall'
  Assert-True (Test-Path -LiteralPath $agentsFile) 'User-modified .cac/rules/AGENTS.md must be preserved on non-force uninstall'
  Assert-True (Test-Path -LiteralPath $ruleFile) 'User-modified file-structure.md must be preserved on non-force uninstall'
  Step-Pass 'setup.ps1 -Uninstall removed unmodified framework files and preserved user-modified .cac/rules/AGENTS.md + rule'

  # 8. Multi-tool zero-conflict coexistence (install -> upgrade -Force -> -Uninstall -Force)
  $coexistTarget = Join-Path $TmpBase 'coexist-target'
  $extFiles = @{
    'AGENTS.md'              = "# External Codex / agy-base Root AGENTS.md`r`nKeep exact bytes!`r`n"
    '.claude/CLAUDE.md'      = "# External cc-base CLAUDE.md`n"
    '.agents/rules/init.md'  = "---`ntrigger: always_on`n---`n# agy-base rule`r`n"
    '.cursor/rules/init.mdc' = "---`ndescription: cursor`nalwaysApply: true`n---`n"
  }
  $extExpectedB64 = @{}
  foreach ($relKey in $extFiles.Keys) {
    $fullExt = Join-Path $coexistTarget $relKey
    Write-Utf8NoBom $fullExt $extFiles[$relKey]
    $extExpectedB64[$relKey] = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($fullExt))
  }

  $rCoInst = Invoke-PsScript $SetupPs1 @('install', '-Target', $coexistTarget)
  Assert-True ($rCoInst.ExitCode -eq 0) ("coexist install failed: " + $rCoInst.ExitCode)
  $rCoUpg = Invoke-PsScript $SetupPs1 @('upgrade', '-Target', $coexistTarget, '-Force')
  Assert-True ($rCoUpg.ExitCode -eq 0) ("coexist upgrade -Force failed: " + $rCoUpg.ExitCode)
  $rCoUn = Invoke-PsScript $SetupPs1 @('-Uninstall', '-Force', '-Target', $coexistTarget)
  Assert-True ($rCoUn.ExitCode -eq 0) ("coexist -Uninstall -Force failed: " + $rCoUn.ExitCode)
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $coexistTarget '.cac/rules/AGENTS.md'))) 'Managed .cac/rules/AGENTS.md must be removed after -Uninstall -Force'

  foreach ($relKey in $extFiles.Keys) {
    $fullExt = Join-Path $coexistTarget $relKey
    Assert-True (Test-Path -LiteralPath $fullExt) ("External file missing after lifecycle: " + $relKey)
    $actualB64 = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($fullExt))
    Assert-True ($actualB64 -eq $extExpectedB64[$relKey]) ("External file mutated during lifecycle: " + $relKey)
    Assert-True (-not (Test-Path -LiteralPath ($fullExt + '.bak'))) ("Unexpected .bak next to " + $relKey)
    Assert-True (-not (Test-Path -LiteralPath ($fullExt + '.cac-base-new'))) ("Unexpected .cac-base-new next to " + $relKey)
  }
  Step-Pass 'Multi-tool coexistence preserved external AGENTS.md, .claude/CLAUDE.md, .agents/rules/init.md, and .cursor/rules/init.mdc byte-for-byte'

  # 9. windows-host-probe.ps1 -SetupOnly sandbox & redaction smoke check
  $probeOutFile = Join-Path $TmpBase 'probe-out.json'
  $env:CAC_DUMMY_SECRET_TOKEN = 'super-secret-probe-token-do-not-print'
  try {
    $rProbe = Invoke-PsScript $ProbePs1 @('-SetupOnly', '-OutFile', $probeOutFile)
    Assert-True ($rProbe.ExitCode -eq 0) ("windows-host-probe.ps1 -SetupOnly failed with exit " + $rProbe.ExitCode)
  } finally {
    Remove-Item Env:CAC_DUMMY_SECRET_TOKEN -ErrorAction SilentlyContinue
  }

  Assert-True (-not $rProbe.Stdout.Contains('super-secret-probe-token-do-not-print')) 'windows-host-probe.ps1 leaked sensitive env token!'
  $probeObj = $rProbe.Stdout | ConvertFrom-Json
  $ProbeSandboxToClean = $probeObj.sandboxRoot
  Assert-True ($probeObj.schemaVersion -eq 1) 'Expected schemaVersion = 1 from windows-host-probe.ps1'
  Assert-True ([bool]$probeObj.setupOnly) 'Expected setupOnly = true'
  Assert-True ([string]$probeObj.hostEnv.CAC_DUMMY_SECRET_TOKEN -match '^\[REDACTED len=') 'Expected redacted CAC_DUMMY_SECRET_TOKEN'
  Assert-True (Test-Path -LiteralPath (Join-Path $ProbeSandboxToClean '.cac/hooks/probe-hook.mjs')) 'Probe sandbox missing probe-hook.mjs'
  Step-Pass 'windows-host-probe.ps1 -SetupOnly verified sandbox creation and strict token redaction'

  # 10. External cwd doctor -SourceCheck / --source-check
  $extCwd = Join-Path $TmpBase 'ext-doctor-cwd'
  New-Item -ItemType Directory -Path $extCwd -Force | Out-Null
  Push-Location -LiteralPath $extCwd
  try {
    $rDocPs = Invoke-PsScript $SetupPs1 @('doctor', '-SourceCheck', '-Json')
    $rDocPosix = Invoke-PsScript $SetupPs1 @('doctor', '--source-check', '--json')
  } finally {
    Pop-Location
  }
  Assert-True ($rDocPs.ExitCode -eq 0) ("setup.ps1 doctor -SourceCheck from external cwd failed with exit " + $rDocPs.ExitCode + ": " + $rDocPs.Stdout)
  $docPsObj = $rDocPs.Stdout | ConvertFrom-Json
  Assert-True ([bool]$docPsObj.ok) 'setup.ps1 doctor -SourceCheck JSON ok must be true'
  Assert-True ($rDocPosix.ExitCode -eq 0) ("setup.ps1 doctor --source-check from external cwd failed with exit " + $rDocPosix.ExitCode + ": " + $rDocPosix.Stdout)
  $docPosixObj = $rDocPosix.Stdout | ConvertFrom-Json
  Assert-True ([bool]$docPosixObj.ok) 'setup.ps1 doctor --source-check JSON ok must be true'
  Step-Pass 'setup.ps1 doctor -SourceCheck and --source-check passed from external cwd'

  # 11. [Red-lock REQ-13] Mixed-case subcommand Doctor must NOT be misparsed as install target ./Doctor/.cac/
  Push-Location -LiteralPath $lightTarget
  try {
    $rCapDry = Invoke-PsScript $SetupPs1 @('Doctor', '-DryRun')
  } finally {
    Pop-Location
  }
  $looksLikeInstallDryRun = ($rCapDry.Stdout -match 'dry-run:') -and ($rCapDry.Stdout -match 'Doctor')
  Assert-True (-not $looksLikeInstallDryRun) ("setup.ps1 Doctor -DryRun misparsed Doctor as install target dir! stdout=" + $rCapDry.Stdout)
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $lightTarget 'Doctor'))) 'setup.ps1 Doctor -DryRun must NOT create ./Doctor directory'
  $validCapDry = ($rCapDry.ExitCode -eq 2) -or (($rCapDry.ExitCode -eq 0) -and ($rCapDry.Stdout -match 'doctor:'))
  Assert-True $validCapDry ("setup.ps1 Doctor -DryRun must either run doctor or exit 2, got exit=" + $rCapDry.ExitCode + " stdout=" + $rCapDry.Stdout)
  Step-Pass '[Red-lock REQ-13] setup.ps1 Doctor -DryRun executes doctor or exits 2 without treating Doctor as an install target'

  Write-Host ("1..{0} ALL PASSED" -f $PassCount)
  exit 0
}
finally {
  if ($ProbeSandboxToClean -and (Test-Path -LiteralPath $ProbeSandboxToClean)) {
    Remove-Item -LiteralPath $ProbeSandboxToClean -Recurse -Force -ErrorAction SilentlyContinue
  }
  if (Test-Path -LiteralPath $TmpBase) {
    Remove-Item -LiteralPath $TmpBase -Recurse -Force -ErrorAction SilentlyContinue
  }
}
