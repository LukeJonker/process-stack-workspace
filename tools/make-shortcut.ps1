# ============================================================
#  Creates a Desktop shortcut for Process Stack Workspace that
#  you can pin to the taskbar. Generates an app icon too.
#  Invoked by "Add to Taskbar.cmd" (run once).
# ============================================================
$ErrorActionPreference = 'Stop'

$appDir   = Split-Path $PSScriptRoot -Parent          # repo root (parent of \tools)
$launcher = Join-Path $appDir 'Launch Process Stack.vbs'
$icoPath  = Join-Path $appDir 'app-icon.ico'

# ── Generate an icon (dark rounded tile + amber "stack" bars). Best effort;
#    falls back to Electron's own icon if drawing isn't available. ──
function New-RoundedPath([single]$x, [single]$y, [single]$w, [single]$h, [single]$r) {
    $p = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $r * 2
    $p.AddArc($x,            $y,            $d, $d, 180, 90)
    $p.AddArc($x + $w - $d,  $y,            $d, $d, 270, 90)
    $p.AddArc($x + $w - $d,  $y + $h - $d,  $d, $d,   0, 90)
    $p.AddArc($x,            $y + $h - $d,  $d, $d,  90, 90)
    $p.CloseFigure()
    return $p
}

$iconOk = $false
try {
    Add-Type -AssemblyName System.Drawing
    $S   = 256
    $bmp = New-Object System.Drawing.Bitmap $S, $S
    $g   = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.Clear([System.Drawing.Color]::Transparent)

    # Dark rounded background tile.
    $bgBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 0x20, 0x19, 0x10))
    $bgPath  = New-RoundedPath 14 14 ($S-28) ($S-28) 46
    $g.FillPath($bgBrush, $bgPath)

    # Three amber stacked bars.
    $amber = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 0xE9, 0xC0, 0x2B))
    $barW = 132; $barH = 30; $barX = ($S - $barW) / 2
    foreach ($cy in 78, 124, 170) {
        $bar = New-RoundedPath $barX $cy $barW $barH 9
        $g.FillPath($amber, $bar)
    }
    $g.Dispose()

    # Encode PNG, then wrap it in a single-image .ico container (Vista+ PNG icon).
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $png = $ms.ToArray(); $ms.Dispose(); $bmp.Dispose()

    $out = New-Object System.IO.MemoryStream
    $bw  = New-Object System.IO.BinaryWriter $out
    $bw.Write([UInt16]0); $bw.Write([UInt16]1); $bw.Write([UInt16]1)          # ICONDIR (type=icon, 1 image)
    $bw.Write([Byte]0); $bw.Write([Byte]0); $bw.Write([Byte]0); $bw.Write([Byte]0)  # 256x256, 0 colors, reserved
    $bw.Write([UInt16]1); $bw.Write([UInt16]32)                               # planes, bpp
    $bw.Write([UInt32]$png.Length); $bw.Write([UInt32]22)                     # size, offset
    $bw.Write($png); $bw.Flush()
    [System.IO.File]::WriteAllBytes($icoPath, $out.ToArray()); $out.Dispose()
    $iconOk = $true
    Write-Host "Created icon:  $icoPath"
} catch {
    Write-Host "Could not generate a custom icon ($($_.Exception.Message)); using Electron's icon."
}

if (-not $iconOk) {
    $icoPath = Join-Path $appDir 'node_modules\electron\dist\electron.exe'
}

# ── Create the Desktop shortcut (targets wscript.exe + the .vbs, so it is
#    pinnable to the taskbar and runs windowless). ──
$desktop  = [Environment]::GetFolderPath('Desktop')
$lnkPath  = Join-Path $desktop 'Process Stack Workspace.lnk'

$ws  = New-Object -ComObject WScript.Shell
$lnk = $ws.CreateShortcut($lnkPath)
$lnk.TargetPath       = Join-Path $env:WINDIR 'System32\wscript.exe'
$lnk.Arguments        = '"' + $launcher + '"'
$lnk.WorkingDirectory = $appDir
$lnk.IconLocation     = "$icoPath,0"
$lnk.Description      = 'Process Stack Workspace'
$lnk.WindowStyle      = 7
$lnk.Save()

Write-Host ""
Write-Host "Shortcut created on your Desktop:"
Write-Host "    $lnkPath"
Write-Host ""
Write-Host "To put it on the taskbar:"
Write-Host "  - Drag the Desktop shortcut down onto the taskbar, OR"
Write-Host "  - Right-click it -> Show more options -> Pin to taskbar."
Write-Host ""

# Open Explorer with the shortcut selected for convenience.
Start-Process explorer.exe "/select,`"$lnkPath`""
