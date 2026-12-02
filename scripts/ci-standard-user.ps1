# CI only, on GitHub's Windows runner. The rest of CI runs with admin rights, but most people run
# their apps without them. This runs each command twice: as the CI's admin user, and as a throwaway
# standard (non-admin) account signed in the way a person is (an interactive logon, through Windows'
# Secondary Logon service). It fails when the standard user's run crashes, or reports a reading as
# missing ("could not ...", "did not answer") that the admin run had.
# The account only ever exists on the runner, which is thrown away after the job.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/ci-standard-user.ps1 -Commands 'check|disk' [-KnownGaps 'pattern|pattern']
#
# KnownGaps: readings that are known to be missing in this background sign-in for a reason that is
# not the account's rights (see the comment where the CI step passes them). They are reported, not failed.
param([Parameter(Mandatory = $true)][string]$Commands, [string]$KnownGaps = '')
$ErrorActionPreference = 'Stop'

$user = 'cistandard'
$bytes = New-Object byte[] 24
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$plain = [Convert]::ToBase64String($bytes) + 'Aa1!'
Write-Output ('::add-mask::' + $plain)
$secure = ConvertTo-SecureString $plain -AsPlainText -Force
$plain = $null
New-LocalUser -Name $user -Password $secure -PasswordNeverExpires | Out-Null
Add-LocalGroupMember -Group 'Users' -Member $user
$cred = New-Object System.Management.Automation.PSCredential ($user, $secure)
Set-Service -Name seclogon -StartupType Manual
Start-Service -Name seclogon

$node = (Get-Command node).Source
$here = (Get-Location).Path
$out = Join-Path $env:RUNNER_TEMP 'standard-user'
New-Item -ItemType Directory -Force -Path $out | Out-Null
foreach ($dir in @($here, (Split-Path $node))) { & icacls.exe $dir /grant ($user + ':(OI)(CI)RX') /Q | Out-Null }
& icacls.exe $out /grant ($user + ':(OI)(CI)M') /Q | Out-Null

$ErrorActionPreference = 'Continue'
$script:n = 0
function AsUser([string]$file, [string[]]$arguments) {
  $script:n++
  $o = Join-Path $out ('run' + $script:n + '.out.txt')
  $e = Join-Path $out ('run' + $script:n + '.err.txt')
  $p = Start-Process -FilePath $file -ArgumentList $arguments -Credential $cred -LoadUserProfile -WorkingDirectory $here -RedirectStandardOutput $o -RedirectStandardError $e -Wait -PassThru
  # An empty file reads as null; "$()" makes it an empty string.
  [pscustomobject]@{ code = $p.ExitCode; out = "$(Get-Content -Raw $o)"; err = "$(Get-Content -Raw $e)" }
}

# Show that this really is a standard user with an interactive sign-in.
$who = AsUser 'whoami.exe' @('/groups')
$groups = @($who.out -split "`r?`n" | Where-Object { $_ -match 'INTERACTIVE|Mandatory Label|BUILTIN\\(Administrators|Users)' } | ForEach-Object { ($_ -split '\s{2,}')[0] })
Write-Output ('Standard user token: ' + ($groups -join '; '))
if (-not ($groups -match 'INTERACTIVE') -or ($groups -match 'Administrators')) { Write-Output '::error::The test account is not a standard user with an interactive sign-in.'; exit 1 }

$gap = '(could not|couldn.t|can.t tell|not available|did not answer|is not running)'
function Gaps([string]$text) { @($text -split "`r?`n" | Where-Object { $_ -match $gap } | ForEach-Object { ($_ -replace '\d+', '#').Trim() }) }

$bad = @()
foreach ($c in ($Commands -split '\|')) {
  $argv = @('src/index.js') + @($c -split ' ')
  $admin = (& $node @argv 2>&1 | Out-String)
  $std = AsUser $node $argv
  Write-Output ''
  Write-Output ('===== ' + $c + ' as the standard user (exit ' + $std.code + ')')
  Write-Output $std.out
  if ($std.err.Trim()) { Write-Output '--- error output'; Write-Output $std.err }
  if ($std.code -ne 0) { $bad += ($c + ': exit code ' + $std.code) }
  if ($std.err -match '(?m)^\s+at |Error:') { $bad += ($c + ': printed an error') }
  $a = Gaps $admin
  foreach ($x in (Gaps $std.out)) {
    if ($a -contains $x) { continue }
    if ($KnownGaps -and $x -match $KnownGaps) { Write-Output ('::notice::' + $c + ': known gap in this sign-in, not counted: ' + $x); continue }
    $bad += ($c + ': only the standard user got: ' + $x)
  }
}
Write-Output ''
if ($bad.Count) { foreach ($b in $bad) { Write-Output ('::error::' + $b) }; exit 1 }
Write-Output ('The standard user got the same readings as the admin user for: ' + ($Commands -replace '\|', ', '))
