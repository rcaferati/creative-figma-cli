# Only for GitHub's disposable Windows VMs. Hosted runners start as elevated
# administrators, which can assign BUILTIN\Administrators as the file owner.
# Keep both test processes unelevated and never pass them a runner credential.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:CF_CI_RUNNER -ne 'github-hosted' -or
    $env:RUNNER_OS -ne 'Windows' -or $env:CF_CI_ARCH -notin @('x64','arm64')) {
    throw 'This test needs an ephemeral GitHub-hosted Windows runner.'
}
if ((Get-Service -Name seclogon).StartType -eq 'Disabled') {
    throw 'The hosted image has disabled Secondary Logon. Cannot run the standard-user checks.'
}
$source = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$id = [guid]::NewGuid().ToString('N').Substring(0,10)
$stage = Join-Path ($env:SystemDrive + '\') ('cf-ci-' + $id)
$created = @()
$jobs = @{}
$node = (Get-Command node.exe -CommandType Application).Source
$nodeDir = Split-Path -Parent $node
$users = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
$roles = @('owner','visitor')

function Start-TestUser([string] $Role, [pscredential] $Credential) {
    # Fixed, short, space-free arguments. The package test itself uses paths
    # with spaces. Leave the repository, npm configuration and tokens behind.
    $argsForNode = @('.github\scripts\windows.mjs', $Role, $env:CF_CI_ARCH, $env:SystemRoot)
    $process = Start-Process -FilePath (Join-Path $stage 'tools\node.exe') -ArgumentList $argsForNode `
        -WorkingDirectory (Join-Path $stage 'source') -Credential $Credential -LoadUserProfile -UseNewEnvironment `
        -RedirectStandardOutput (Join-Path $stage "$Role.out") `
        -RedirectStandardError (Join-Path $stage "$Role.err") -PassThru
    $null = $process.Handle
    return $process
}

try {
    $credentials = @{}
    $accountIds = @{}
    foreach ($role in $roles) {
        $name = 'cf' + $role.Substring(0,1) + $id
        $secret = ConvertTo-SecureString ('C9!' + [guid]::NewGuid().ToString('N') + 'a') -AsPlainText -Force
        $account = New-LocalUser -Name $name -Password $secret -Description 'Ephemeral Creative Figma test'
        $created += $account
        $accountIds[$role] = $account.SID
        Add-LocalGroupMember -SID $users -Member $account
        $credentials[$role] = [pscredential]::new("$env:COMPUTERNAME\$name", $secret)
    }

    # The owner and visitor can read the fixtures, but write only their own
    # scratch directories. Production code creates the private home inside one.
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sid in @('S-1-5-18','S-1-5-32-544')) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.SecurityIdentifier]::new($sid), 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    }
    foreach ($account in $created) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $account.SID, 'ReadAndExecute', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    }
    if (Test-Path -LiteralPath $stage) { throw 'Unexpected staging directory.' }
    [void][IO.Directory]::CreateDirectory($stage, $acl)
    foreach ($role in $roles) {
        $folder = [IO.Directory]::CreateDirectory((Join-Path $stage $role))
        $rights = $folder.GetAccessControl()
        $rights.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $accountIds[$role], 'Modify', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
        $folder.SetAccessControl($rights)
    }
    $copy = [IO.Directory]::CreateDirectory((Join-Path $stage 'source')).FullName
    foreach ($part in @(
        'bin','src','bridge','desktop','docs','examples','skills','test','package.json','package-lock.json','README.md','AGENTS.md','CHANGELOG.md','PRIVACY.md','LICENSE',
        '.agents','.claude-plugin','.cursor-plugin','plugin.json'
    )) {
        Copy-Item -LiteralPath (Join-Path $source $part) -Destination $copy -Recurse
    }
    # Stage only the locked runtime. No npm credentials or writable checkout
    # is shared with the standard users, whose npm commands remain offline.
    $modules = [IO.Directory]::CreateDirectory((Join-Path $copy 'node_modules')).FullName
    [void][IO.Directory]::CreateDirectory((Join-Path $modules '@jitl'))
    foreach ($name in @('cape-render','pngjs','quickjs-emscripten-core','@jitl/quickjs-ffi-types','@jitl/quickjs-wasmfile-release-sync')) {
        $part = Join-Path (Join-Path $source 'node_modules') $name
        Copy-Item -LiteralPath $part -Destination (Join-Path $modules $name) -Recurse
    }
    $scriptDir = [IO.Directory]::CreateDirectory((Join-Path $copy '.github\scripts')).FullName
    foreach ($scriptName in @('windows.mjs','chrome.mjs')) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $scriptName) -Destination $scriptDir
    }
    $tools = [IO.Directory]::CreateDirectory((Join-Path $stage 'tools')).FullName
    [void][IO.Directory]::CreateDirectory((Join-Path $tools 'node_modules'))
    foreach ($part in @('node.exe','npm.cmd','node_modules\npm')) {
        Copy-Item -LiteralPath (Join-Path $nodeDir $part) -Destination (Join-Path $tools $part) -Recurse
    }
    foreach ($role in $roles) {
        $jobs[$role] = Start-TestUser $role $credentials[$role]
    }
    foreach ($role in @('visitor','owner')) {
        $process = $jobs[$role]
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) { throw "$role checks failed (exit $($process.ExitCode))." }
    }
} finally {
    try {
        foreach ($role in $jobs.Keys) {
            $process = $jobs[$role]
            if (-not $process.HasExited) { $process.Kill() }
            $process.WaitForExit()
            $process.Dispose()
            Write-Output "Output from $role"
            Get-Content -LiteralPath (Join-Path $stage "$role.out") -Encoding UTF8
            Get-Content -LiteralPath (Join-Path $stage "$role.err") -Encoding UTF8
        }
    } finally {
        foreach ($account in $created) {
            Remove-LocalUser -SID $account.SID -ErrorAction Continue
        }
    }
    # GitHub discards the machine and test files at job end. Avoid privileged
    # recursive cleanup of directories that were writable by the test accounts.
}
