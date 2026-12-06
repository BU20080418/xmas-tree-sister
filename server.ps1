# Static file server for Windows without Python.
# Uses built-in .NET HttpListener so the friend needs to install nothing.
# This file contains Chinese text, so it MUST stay UTF-8 with BOM: Windows PowerShell 5.1 decodes a BOM-less UTF-8 script as ANSI (GBK) and then fails to parse it.

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root
# 末尾补分隔符，避免 "礼物2" 这类同级目录绕过前缀校验
$rootFull = [IO.Path]::GetFullPath($root).TrimEnd([char]'\') + [IO.Path]::DirectorySeparatorChar

$mime = @{
    '.html' = 'text/html; charset=utf-8'
    '.htm'  = 'text/html; charset=utf-8'
    '.js'   = 'text/javascript'
    '.mjs'  = 'text/javascript'
    '.css'  = 'text/css'
    '.json' = 'application/json'
    '.map'  = 'application/json'
    '.wasm' = 'application/wasm'
    '.task' = 'application/octet-stream'
    '.png'  = 'image/png'
    '.jpg'  = 'image/jpeg'
    '.jpeg' = 'image/jpeg'
    '.webp' = 'image/webp'
    '.gif'  = 'image/gif'
    '.svg'  = 'image/svg+xml'
    '.ico'  = 'image/x-icon'
    '.woff2'= 'font/woff2'
    '.woff' = 'font/woff'
    '.txt'  = 'text/plain; charset=utf-8'
}

function Start-Listener([int]$start) {
    # 直接尝试 HttpListener.Start：http.sys 会拒绝已被独占的端口，
    # 比"先用 TcpListener 探测"更准（探测和绑定之间没有空窗期）。
    for ($p = $start; $p -lt ($start + 40); $p++) {
        try {
            $l = [System.Net.HttpListener]::new()
            $l.Prefixes.Add("http://localhost:$p/")
            $l.Start()
            return @{ Listener = $l; Port = $p }
        } catch { }
    }
    return $null
}

$bound = Start-Listener 8000
if (-not $bound) {
    Write-Host "Ports 8000-8039 are all busy. Close the other server window and try again."
    exit 1
}
$port = $bound.Port
$listener = $bound.Listener
$url  = "http://localhost:$port/"

Write-Host "=============================================="
Write-Host "  Christmas tree is running: $url"
Write-Host "  Closing this window stops the server."
Write-Host "=============================================="
# 自动化验收时设 XM_NO_BROWSER=1 可跳过自动开浏览器
if (-not $env:XM_NO_BROWSER) { Start-Process $url }

while ($listener.IsListening) {
    try { $ctx = $listener.GetContext() } catch { break }
    $res = $ctx.Response
    try {
        $rel = [System.Uri]::UnescapeDataString($ctx.Request.Url.AbsolutePath)
        if ($rel -eq '/' -or $rel -eq '') { $rel = '/index.html' }
        $path = Join-Path $root ($rel.TrimStart('/') -replace '/', [IO.Path]::DirectorySeparatorChar)
        $full = [IO.Path]::GetFullPath($path)
        if (-not $full.StartsWith($rootFull, [StringComparison]::OrdinalIgnoreCase) -and
            -not $full.Equals($rootFull.TrimEnd([char]'\'), [StringComparison]::OrdinalIgnoreCase)) {
            $res.StatusCode = 403
        } elseif (Test-Path -LiteralPath $full -PathType Leaf) {
            $ext = [IO.Path]::GetExtension($full).ToLower()
            $ct  = $mime[$ext]
            if (-not $ct) { $ct = 'application/octet-stream' }
            $bytes = [IO.File]::ReadAllBytes($full)
            $res.ContentType = $ct
            $res.ContentLength64 = $bytes.Length
            $res.Headers.Add('Cache-Control', 'no-store')
            $res.OutputStream.Write($bytes, 0, $bytes.Length)
        } else {
            $res.StatusCode = 404
        }
    } catch {
        try { $res.StatusCode = 500 } catch { }
    } finally {
        try { $res.Close() } catch { }
    }
}
