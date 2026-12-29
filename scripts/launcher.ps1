# Study Copilot one-click launcher (Windows): the thorough one.
#
# A normal start doesn't come here: the shortcut runs launcher.pyw, a single
# Python process that is up faster than PowerShell (see launcher_backend.py).
# That hands over to this script when there is more to do:
#
#   * The interface source is newer than the last build: rebuild it first
#     (npm run build:web), with a small "Updating..." window.
#   * The app is already running: open another window.
#   * Edge and Chrome were not found: use the default browser.
#   * Another program holds the port, or the .venv is missing: say so.
#
# It then starts the backend on http://127.0.0.1:8767, opens the app window
# (Edge or Chrome "app mode") while that is still loading, and when the window
# is closed, stops the backend and runs one vault sync. It also puts a
# "Study Copilot" shortcut on the desktop.
#
# Logs: data\launcher.log, data\launcher-backend.log, data\launcher-build.log
#
# Start-up time matters here (measure it with scripts\bench_startup.py). Until
# the window is open this script calls .NET directly: the first use of cmdlets
# such as Start-Process or Get-ChildItem loads whole PowerShell modules.

$ErrorActionPreference = 'Stop'

$Port       = 8767
$Root       = [IO.Path]::GetDirectoryName($PSScriptRoot)
$AppUrl     = "http://127.0.0.1:$Port/"
$HealthUrl  = "http://127.0.0.1:$Port/health"
$Frontend   = "$Root\frontend"
$WebDir     = "$Frontend\dist-web"
$DataDir    = "$Root\data"
$ProfileDir = "$DataDir\app-window"
$LogFile    = "$DataDir\launcher.log"
$BackendLog = "$DataDir\launcher-backend.log"
$BuildLog   = "$DataDir\launcher-build.log"
$Python     = "$Root\.venv\Scripts\python.exe"
$PythonW    = "$Root\.venv\Scripts\pythonw.exe"
$SyncScript = "$Root\scripts\sync_standalone.py"
$Icon       = "$Frontend\src-tauri\icons\icon.ico"

[void][IO.Directory]::CreateDirectory($DataDir)

function Write-Log([string]$Message) {
    $line = "{0} {1}`r`n" -f [datetime]::Now.ToString('s'), $Message
    [IO.File]::AppendAllText($LogFile, $line)
}

# ---- small "Starting..." window -------------------------------------------
# Only shown when starting takes a while (see Wait-Backend) or the interface
# has to be rebuilt.

$splash = $null
$status = $null

function Show-Splash([string]$Text) {
    if ($script:splash) { $script:status.Text = $Text; Update-Splash; return }
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    [System.Windows.Forms.Application]::EnableVisualStyles()

    $form = New-Object System.Windows.Forms.Form
    $form.Text = 'Study Copilot'
    $form.FormBorderStyle = 'None'
    $form.StartPosition = 'CenterScreen'
    $form.Size = New-Object System.Drawing.Size(380, 118)
    $form.BackColor = [System.Drawing.Color]::FromArgb(250, 249, 245)
    $form.ShowInTaskbar = $true
    $form.TopMost = $true
    if (Test-Path $Icon) { $form.Icon = New-Object System.Drawing.Icon($Icon) }

    $accent = New-Object System.Windows.Forms.Panel
    $accent.Dock = 'Left'
    $accent.Width = 5
    $accent.BackColor = [System.Drawing.Color]::FromArgb(217, 119, 87)

    $title = New-Object System.Windows.Forms.Label
    $title.Text = 'Study Copilot'
    $title.Font = New-Object System.Drawing.Font('Georgia', 17)
    $title.ForeColor = [System.Drawing.Color]::FromArgb(31, 30, 29)
    $title.AutoSize = $true
    $title.Location = New-Object System.Drawing.Point(26, 22)

    $label = New-Object System.Windows.Forms.Label
    $label.Text = $Text
    $label.Font = New-Object System.Drawing.Font('Segoe UI', 10)
    $label.ForeColor = [System.Drawing.Color]::FromArgb(116, 114, 107)
    $label.AutoSize = $true
    $label.Location = New-Object System.Drawing.Point(28, 68)

    $form.Controls.Add($title)
    $form.Controls.Add($label)
    $form.Controls.Add($accent)
    $script:splash = $form
    $script:status = $label
    $form.Show()
    Update-Splash
}

function Update-Splash {
    if ($script:splash) { [System.Windows.Forms.Application]::DoEvents() }
}

function Close-Splash {
    if ($script:splash) { $script:splash.Close(); $script:splash = $null }
}

# ---- helpers ----------------------------------------------------------------

function Test-PortInUse {
    # Reads the system's table of listeners. Connecting to a closed port instead
    # takes Windows about two seconds to refuse.
    foreach ($listener in [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()) {
        if ($listener.Port -eq $Port) { return $true }
    }
    return $false
}

function Test-Backend([int]$TimeoutSeconds, $Process, [switch]$Splash) {
    # True only when Study Copilot answers on our port (not some other program).
    # A backend that is still loading answers as soon as it is done.
    $clock = [Diagnostics.Stopwatch]::StartNew()
    try {
        $request = [Net.WebRequest]::Create($HealthUrl)
        $request.Proxy = $null
        $pending = $request.BeginGetResponse($null, $null)
        while (-not $pending.IsCompleted) {
            if ($clock.Elapsed.TotalSeconds -gt $TimeoutSeconds -or ($Process -and $Process.HasExited)) {
                $request.Abort()
                return $false
            }
            if ($Splash -and $clock.ElapsedMilliseconds -gt 2000) { Show-Splash 'Starting...' }
            Update-Splash
            [Threading.Thread]::Sleep(30)
        }
        $response = $request.EndGetResponse($pending)
        try {
            $reader = [IO.StreamReader]::new($response.GetResponseStream())
            return ($reader.ReadToEnd() -match '"vault_root"')
        } finally {
            $response.Close()
        }
    } catch {
        return $false
    }
}

function Get-NewestWriteTime([string[]]$Paths) {
    $newest = [datetime]::MinValue
    foreach ($path in $Paths) {
        if ([IO.Directory]::Exists($path)) {
            $files = [IO.DirectoryInfo]::new($path).EnumerateFiles('*', [IO.SearchOption]::AllDirectories)
        } elseif ([IO.File]::Exists($path)) {
            $files = @([IO.FileInfo]::new($path))
        } else { continue }
        foreach ($file in $files) {
            if ($file.LastWriteTimeUtc -gt $newest) { $newest = $file.LastWriteTimeUtc }
        }
    }
    return $newest
}

function Update-InterfaceIfNeeded {
    $builtIndex = "$WebDir\index.html"
    $sources = @(
        "$Frontend\src",
        "$Frontend\public",
        "$Frontend\index.html",
        "$Frontend\package.json",
        "$Frontend\vite.config.ts"
    )
    if ([IO.File]::Exists($builtIndex)) {
        $builtAt = [IO.File]::GetLastWriteTimeUtc($builtIndex)
        if ((Get-NewestWriteTime $sources) -le $builtAt) { return }
    }
    $npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if (-not $npm) {
        if (Test-Path $builtIndex) {
            Write-Log 'Interface source changed but npm was not found; using the existing build.'
            return
        }
        throw "Node.js (npm) was not found, so the interface can't be built. Install Node.js, then try again."
    }
    Show-Splash 'Updating the interface (can take a minute)...'
    Write-Log 'Building the interface (npm run build:web)'
    $command = '/c ""{0}" run build:web > "{1}" 2>&1"' -f $npm.Source, $BuildLog
    $build = Start-Process -FilePath $env:ComSpec -ArgumentList $command `
        -WorkingDirectory $Frontend -WindowStyle Hidden -PassThru
    while (-not $build.HasExited) { Update-Splash; Start-Sleep -Milliseconds 50 }
    if ($build.ExitCode -ne 0 -or -not (Test-Path $builtIndex)) {
        throw 'Building the interface failed. Details: data\launcher-build.log'
    }
    Show-Splash 'Starting...'
}

function Start-Hidden([string]$Program, [string]$Arguments) {
    $info = [Diagnostics.ProcessStartInfo]::new($Program, $Arguments)
    $info.WorkingDirectory = $Root
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    return [Diagnostics.Process]::Start($info)
}

function Start-Backend {
    if (-not [IO.File]::Exists($Python)) {
        throw "Python environment not found (.venv). Set it up first, see README.md."
    }
    $env:STUDY_COPILOT_WEB_DIR = $WebDir
    $process = Start-Hidden $Python ('"{0}\launcher_backend.py" {1} "{2}"' -f $PSScriptRoot, $Port, $BackendLog)
    Write-Log "Started backend (pid $($process.Id)) on port $Port"
    return $process
}

function Get-BackendError {
    $tail = ''
    if (Test-Path $BackendLog) { $tail = (Get-Content $BackendLog -Tail 12) -join "`n" }
    return "The backend stopped while starting.`n`n$tail"
}

function Stop-Backend($Process) {
    if ($null -eq $Process -or $Process.HasExited) { return }
    & taskkill.exe /PID $Process.Id /T /F | Out-Null
    Write-Log 'Stopped backend'
}

function Find-AppBrowser {
    $candidates = @()
    foreach ($base in @(${env:ProgramFiles(x86)}, $env:ProgramFiles, $env:LOCALAPPDATA)) {
        if ($base) {
            $candidates += "$base\Microsoft\Edge\Application\msedge.exe"
            $candidates += "$base\Google\Chrome\Application\chrome.exe"
        }
    }
    foreach ($candidate in $candidates) {
        if ([IO.File]::Exists($candidate)) { return $candidate }
    }
    foreach ($name in @('msedge.exe', 'chrome.exe')) {
        try {
            $key = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$name"
            $path = (Get-ItemProperty -Path $key -ErrorAction Stop).'(default)'
            if ($path -and (Test-Path $path)) { return $path }
        } catch { }
    }
    return $null
}

function Get-AppWindowProcesses {
    # Browser processes that belong to our app window's own profile folder.
    $marker = $ProfileDir.ToLowerInvariant()
    $all = Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" `
        -ErrorAction SilentlyContinue
    return @($all | Where-Object { $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains($marker) })
}

function Open-AppWindow {
    $browser = Find-AppBrowser
    if (-not $browser) {
        Write-Log 'Edge/Chrome not found; opening the default browser'
        Start-Process $AppUrl
        return $false
    }
    [void][IO.Directory]::CreateDirectory($ProfileDir)
    $arguments = '--app={0} --user-data-dir="{1}" --no-first-run --no-default-browser-check --window-size=1400,900' -f `
        $AppUrl, $ProfileDir
    [void](Start-Hidden $browser $arguments)
    Write-Log "Opened app window with $browser"
    return $true
}

function Install-DesktopShortcut {
    $shortcutPath = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Study Copilot.lnk'
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($shortcutPath)  # opens it when it exists
    if (Test-Path $shortcutPath) {
        # Shortcuts made before launcher.pyw start this script, which is slower.
        # Leave any other shortcut of that name (the installed app) alone.
        if ($shortcut.Arguments.IndexOf($PSCommandPath, [StringComparison]::OrdinalIgnoreCase) -lt 0) { return }
    }
    $shortcut.TargetPath = $PythonW
    $shortcut.Arguments = '"{0}\launcher.pyw"' -f $PSScriptRoot
    $shortcut.WorkingDirectory = $Root
    if (Test-Path $Icon) { $shortcut.IconLocation = $Icon }
    $shortcut.WindowStyle = 1
    $shortcut.Description = 'Open Study Copilot'
    $shortcut.Save()
    Write-Log "Desktop shortcut now starts launcher.pyw: $shortcutPath"
}

# ---- main -------------------------------------------------------------------

$backend = $null
$tracked = $false
try {
    Write-Log 'Launcher started'

    if (Test-PortInUse) {
        # Already running or still starting (opened earlier): just show another window.
        if (Test-Backend 20) {
            Write-Log 'Backend already running; opening a window only'
            [void](Open-AppWindow)
            return
        }
        throw "Another program is using port $Port. Close it, then try again."
    }

    Update-InterfaceIfNeeded

    $backend = Start-Backend
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while (-not (Test-PortInUse)) {
        if ($backend.HasExited) { throw (Get-BackendError) }
        if ($clock.Elapsed.TotalSeconds -gt 30) { throw 'Python did not start within 30 seconds.' }
        [Threading.Thread]::Sleep(10)
    }
    # The port is claimed, so the window can open while the backend loads.
    $tracked = Open-AppWindow

    if (-not (Test-Backend 90 $backend -Splash)) {
        if ($backend.HasExited) { throw (Get-BackendError) }
        throw 'The backend did not start within 90 seconds. Details: data\launcher-backend.log'
    }
    Write-Log 'Backend ready'
    Close-Splash

    try { Install-DesktopShortcut } catch { Write-Log "Could not create the desktop shortcut: $($_.Exception.Message)" }

    if (-not $tracked) {
        # A normal browser tab: we can't tell when it closes, so leave the
        # backend running (the next launch reuses it).
        $backend = $null
        return
    }

    # Wait for the window to appear, then for every window of it to close.
    $appeared = $false
    $until = (Get-Date).AddSeconds(30)
    while ((Get-Date) -lt $until) {
        if ((Get-AppWindowProcesses).Count -gt 0) { $appeared = $true; break }
        Start-Sleep -Milliseconds 500
    }
    if (-not $appeared) {
        Write-Log 'Could not track the app window; leaving the backend running'
        $backend = $null
        return
    }
    while ((Get-AppWindowProcesses).Count -gt 0) { Start-Sleep -Seconds 2 }
    Write-Log 'App window closed'

    Stop-Backend $backend
    $backend = $null

    # Same as the packaged app: one vault sync after closing.
    if ((Test-Path $PythonW) -and (Test-Path $SyncScript)) {
        Start-Process -FilePath $PythonW -ArgumentList ('"{0}" --on-close' -f $SyncScript) `
            -WorkingDirectory $Root -WindowStyle Hidden | Out-Null
        Write-Log 'Started sync-on-close'
    }
} catch {
    Write-Log "ERROR $($_.Exception.Message)"
    Close-Splash
    # A window without a backend is no use.
    if ($tracked) { Get-AppWindowProcesses | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } }
    Add-Type -AssemblyName System.Windows.Forms
    [void][System.Windows.Forms.MessageBox]::Show(
        "Study Copilot could not start.`n`n$($_.Exception.Message)",
        'Study Copilot', 'OK', 'Error')
    Stop-Backend $backend
} finally {
    Close-Splash
}
