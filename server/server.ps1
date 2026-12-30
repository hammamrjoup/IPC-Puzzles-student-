$port = 8080
$scriptDir = $PSScriptRoot
if (-not $scriptDir) { $scriptDir = (Get-Location).Path }
$root = Split-Path -Parent $scriptDir
if (-not (Test-Path -LiteralPath (Join-Path $root 'index.html'))) { $root = $scriptDir }

# Pick best local LAN IPv4 address (prefer Wi-Fi / Ethernet over virtual adapters)
function Get-LanIPv4 {
    try {
        $candidates = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object {
            $_.IPAddress -ne '127.0.0.1' -and
            $_.IPAddress -notlike '169.254.*' -and
            $_.InterfaceAlias -notlike '*Loopback*'
        }
        $preferred = $candidates | Where-Object {
            $_.InterfaceAlias -match 'Wi-Fi|WiFi|Wireless|Ethernet' -and
            $_.InterfaceAlias -notmatch 'vEthernet|WSL|Hyper-V|Virtual|VMware|Bluetooth'
        } | Select-Object -First 1
        if ($preferred) { return $preferred.IPAddress }

        $fallback = $candidates | Where-Object {
            $_.InterfaceAlias -notmatch 'vEthernet|WSL|Hyper-V|Virtual|VMware|Bluetooth'
        } | Select-Object -First 1
        if ($fallback) { return $fallback.IPAddress }

        $any = $candidates | Select-Object -First 1
        if ($any) { return $any.IPAddress }
    } catch {}
    return '127.0.0.1'
}

$ip = Get-LanIPv4

# Helper: convert PSCustomObject trees to Hashtables/ArrayLists (PowerShell 5.1 compatible)
function ConvertTo-DeepHashtable {
    param($InputObject)
    if ($null -eq $InputObject) { return $null }
    if ($InputObject -is [System.Collections.IDictionary]) {
        $ht = @{}
        foreach ($k in $InputObject.Keys) {
            $ht[$k] = ConvertTo-DeepHashtable $InputObject[$k]
        }
        return $ht
    }
    if ($InputObject -is [PSCustomObject]) {
        $ht = @{}
        foreach ($prop in $InputObject.PSObject.Properties) {
            $ht[$prop.Name] = ConvertTo-DeepHashtable $prop.Value
        }
        return $ht
    }
    if ($InputObject -is [System.Collections.IEnumerable] -and -not ($InputObject -is [string])) {
        $list = New-Object System.Collections.ArrayList
        foreach ($item in $InputObject) {
            [void]$list.Add((ConvertTo-DeepHashtable $item))
        }
        return ,$list
    }
    return $InputObject
}

# Persistent Solo Session Database
$dbPath = Join-Path $scriptDir 'solo_sessions_db.json'
$unifiedDbPath = Join-Path $scriptDir 'unified_results_db.json'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function New-EmptyUnifiedDb {
    return @{
        resultsShared = $false
        updatedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
        participants = (New-Object System.Collections.ArrayList)
    }
}

function Load-UnifiedDb {
    if (Test-Path -LiteralPath $unifiedDbPath -PathType Leaf) {
        try {
            $raw = [System.IO.File]::ReadAllText($unifiedDbPath, $utf8NoBom)
            if ($raw -and $raw.Trim().Length -gt 0) {
                $parsed = $raw | ConvertFrom-Json
                $db = ConvertTo-DeepHashtable $parsed
                if (-not $db.ContainsKey('resultsShared')) { $db.resultsShared = $false }
                if (-not $db.ContainsKey('participants') -or $null -eq $db.participants) {
                    $db.participants = New-Object System.Collections.ArrayList
                } elseif (-not ($db.participants -is [System.Collections.ArrayList])) {
                    $arr = New-Object System.Collections.ArrayList
                    foreach ($x in $db.participants) { [void]$arr.Add($x) }
                    $db.participants = $arr
                }
                return $db
            }
        } catch {
            Write-Host ("Warning: Failed to read unified_results_db.json, starting fresh: " + $_.Exception.Message) -ForegroundColor Yellow
        }
    }
    return (New-EmptyUnifiedDb)
}

function Save-UnifiedDb {
    param($Db)
    try {
        $Db.updatedAt = (Get-IsoNow)
        $json = $Db | ConvertTo-Json -Depth 20
        $tmpPath = "$unifiedDbPath.tmp"
        [System.IO.File]::WriteAllText($tmpPath, $json, $utf8NoBom)
        Move-Item -LiteralPath $tmpPath -Destination $unifiedDbPath -Force
    } catch {
        Write-Host ("Warning: Failed to save unified_results_db.json: " + $_.Exception.Message) -ForegroundColor Red
    }
}

function New-EmptyDb {
    return @{
        activeSessionId = $null
        sessions = (New-Object System.Collections.ArrayList)
        archivedSessions = (New-Object System.Collections.ArrayList)
    }
}

function Load-SoloDb {
    if (Test-Path -LiteralPath $dbPath -PathType Leaf) {
        try {
            $raw = [System.IO.File]::ReadAllText($dbPath, $utf8NoBom)
            if ($raw -and $raw.Trim().Length -gt 0) {
                $parsed = $raw | ConvertFrom-Json
                $db = ConvertTo-DeepHashtable $parsed
                if (-not $db.ContainsKey('sessions') -or $null -eq $db.sessions) {
                    $db.sessions = New-Object System.Collections.ArrayList
                } elseif (-not ($db.sessions -is [System.Collections.ArrayList])) {
                    $arr = New-Object System.Collections.ArrayList
                    foreach ($x in $db.sessions) { [void]$arr.Add($x) }
                    $db.sessions = $arr
                }
                if (-not $db.ContainsKey('archivedSessions') -or $null -eq $db.archivedSessions) {
                    $db.archivedSessions = New-Object System.Collections.ArrayList
                } elseif (-not ($db.archivedSessions -is [System.Collections.ArrayList])) {
                    $arr2 = New-Object System.Collections.ArrayList
                    foreach ($x in $db.archivedSessions) { [void]$arr2.Add($x) }
                    $db.archivedSessions = $arr2
                }
                return $db
            }
        } catch {
            Write-Host ("Warning: Failed to read solo_sessions_db.json, starting fresh: " + $_.Exception.Message) -ForegroundColor Yellow
        }
    }
    return (New-EmptyDb)
}

function Save-SoloDb {
    param($Db)
    try {
        $json = $Db | ConvertTo-Json -Depth 20
        $tmpPath = "$dbPath.tmp"
        [System.IO.File]::WriteAllText($tmpPath, $json, $utf8NoBom)
        Move-Item -LiteralPath $tmpPath -Destination $dbPath -Force
    } catch {
        Write-Host ("Warning: Failed to save solo_sessions_db.json: " + $_.Exception.Message) -ForegroundColor Red
    }
}

function New-RandomCode {
    param([int]$Length = 10)
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $bytes = New-Object byte[] 16
    $rng.GetBytes($bytes)
    $hex = ([System.BitConverter]::ToString($bytes) -replace '-', '').ToLower()
    return $hex.Substring(0, [Math]::Min($Length, $hex.Length))
}

function Get-IsoNow {
    return (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
}

function Parse-QueryString {
    param([string]$QueryPart)
    $map = @{}
    if (-not $QueryPart) { return $map }
    $q = $QueryPart.TrimStart('?')
    if (-not $q) { return $map }
    foreach ($pair in $q.Split('&')) {
        if (-not $pair) { continue }
        $kv = $pair.Split('=', 2)
        $k = [System.Uri]::UnescapeDataString(($kv[0] -replace '\+', ' '))
        $v = if ($kv.Length -gt 1) { [System.Uri]::UnescapeDataString(($kv[1] -replace '\+', ' ')) } else { '' }
        $map[$k] = $v
    }
    return $map
}

function Find-SessionById {
    param($Db, [string]$SessionId)
    if (-not $SessionId) { $SessionId = $Db.activeSessionId }
    if (-not $SessionId) { return $null }
    foreach ($s in $Db.sessions) {
        if ($s.id -eq $SessionId) { return $s }
    }
    return $null
}

function Build-SessionSummary {
    param($Session)
    if ($null -eq $Session) { return $null }
    $attemptsList = New-Object System.Collections.ArrayList
    if ($Session.attempts) {
        foreach ($tokKey in $Session.attempts.Keys) {
            $att = $Session.attempts[$tokKey]
            [void]$attemptsList.Add(@{
                token = $att.token
                label = $att.label
                status = $att.status
                studentName = $att.studentName
                gameId = $Session.gameId
                gameTitle = $Session.gameTitle
                score = $att.score
                maxScore = $att.maxScore
                percentage = $att.percentage
                progressText = $att.progressText
                durationSeconds = $att.durationSeconds
                createdAt = $att.createdAt
                startedAt = $att.startedAt
                updatedAt = $att.updatedAt
                submittedAt = $att.submittedAt
                details = $att.details
            })
        }
    }
    return @{
        id = $Session.id
        gameId = $Session.gameId
        gameTitle = $Session.gameTitle
        title = $Session.title
        status = $Session.status
        createdAt = $Session.createdAt
        archivedAt = $Session.archivedAt
        attempts = @($attemptsList.ToArray())
    }
}

function Send-HttpResponse {
    param(
        [System.IO.BinaryWriter]$Writer,
        [int]$StatusCode,
        [string]$StatusText,
        [string]$ContentType,
        [byte[]]$BodyBytes
    )
    if ($null -eq $BodyBytes) { $BodyBytes = [byte[]]@() }
    $hdr = "HTTP/1.1 $StatusCode $StatusText`r`nContent-Type: $ContentType`r`nContent-Length: " + $BodyBytes.Length + "`r`nAccess-Control-Allow-Origin: *`r`nAccess-Control-Allow-Methods: GET, POST, OPTIONS`r`nAccess-Control-Allow-Headers: *`r`nCache-Control: no-store`r`nConnection: close`r`n`r`n"
    $hdrBytes = [System.Text.Encoding]::UTF8.GetBytes($hdr)
    $Writer.Write($hdrBytes)
    if ($BodyBytes.Length -gt 0) {
        $Writer.Write($BodyBytes)
    }
    $Writer.Flush()
}

function Send-JsonResponse {
    param(
        [System.IO.BinaryWriter]$Writer,
        $Payload,
        [int]$StatusCode = 200,
        [string]$StatusText = 'OK'
    )
    $json = $Payload | ConvertTo-Json -Depth 20
    $bytes = $utf8NoBom.GetBytes($json)
    Send-HttpResponse -Writer $Writer -StatusCode $StatusCode -StatusText $StatusText -ContentType 'application/json; charset=utf-8' -BodyBytes $bytes
}

function Read-HttpRequest {
    param([System.Net.Sockets.NetworkStream]$Stream)
    $mem = New-Object System.IO.MemoryStream
    $chunk = New-Object byte[] 4096
    $headerEndIndex = -1

    while ($true) {
        $read = $Stream.Read($chunk, 0, $chunk.Length)
        if ($read -le 0) { break }
        $mem.Write($chunk, 0, $read)
        $allBytes = $mem.ToArray()
        # Scan for \r\n\r\n (13,10,13,10)
        for ($i = 0; $i -le ($allBytes.Length - 4); $i++) {
            if ($allBytes[$i] -eq 13 -and $allBytes[$i+1] -eq 10 -and $allBytes[$i+2] -eq 13 -and $allBytes[$i+3] -eq 10) {
                $headerEndIndex = $i
                break
            }
        }
        if ($headerEndIndex -ge 0) { break }
        if ($allBytes.Length -gt 65536) { break }
    }

    if ($headerEndIndex -lt 0) { return $null }

    $allBytes = $mem.ToArray()
    $headerText = [System.Text.Encoding]::ASCII.GetString($allBytes, 0, $headerEndIndex)
    $headerLines = $headerText -split "`r`n"
    if ($headerLines.Length -eq 0) { return $null }

    $tokens = $headerLines[0].Split(' ')
    if ($tokens.Length -lt 2) { return $null }

    $headers = @{}
    for ($i = 1; $i -lt $headerLines.Length; $i++) {
        $line = $headerLines[$i]
        if (-not $line) { continue }
        $parts = $line.Split(':', 2)
        if ($parts.Length -eq 2) {
            $headers[$parts[0].Trim().ToLower()] = $parts[1].Trim()
        }
    }

    $cLen = 0
    if ($headers.ContainsKey('content-length')) {
        [int]::TryParse($headers['content-length'], [ref]$cLen) | Out-Null
    }

    $bodyStart = $headerEndIndex + 4
    $bodyBytes = New-Object byte[] $cLen
    $alreadyHave = [Math]::Min($cLen, $allBytes.Length - $bodyStart)
    if ($alreadyHave -gt 0) {
        [System.Array]::Copy($allBytes, $bodyStart, $bodyBytes, 0, $alreadyHave)
    }

    $totalRead = $alreadyHave
    while ($totalRead -lt $cLen) {
        $n = $Stream.Read($bodyBytes, $totalRead, $cLen - $totalRead)
        if ($n -le 0) { break }
        $totalRead += $n
    }

    $bodyText = ''
    if ($totalRead -gt 0) {
        $bodyText = $utf8NoBom.GetString($bodyBytes, 0, $totalRead)
    }

    $rawUrl = $tokens[1]
    $urlParts = $rawUrl.Split('?', 2)
    $path = $urlParts[0]
    $queryStr = if ($urlParts.Length -gt 1) { $urlParts[1] } else { '' }

    return @{
        Method = $tokens[0].ToUpper()
        RawUrl = $rawUrl
        Path = $path
        Query = (Parse-QueryString $queryStr)
        Headers = $headers
        Body = $bodyText
    }
}

$soloDb = Load-SoloDb
$unifiedDb = Load-UnifiedDb

# Start TCP Listener (allow overriding port via IPC_PORT env var for testing)
if ($env:IPC_PORT -and [int]::TryParse($env:IPC_PORT, [ref]$port)) {
    # use custom port
} else {
    $port = 8080
}

$listener = New-Object System.Net.Sockets.TcpListener ([System.Net.IPAddress]::Any, $port)
try {
    $listener.Start()
} catch {
    Write-Host "Port $port is busy, trying 8085..." -ForegroundColor Yellow
    $port = 8085
    $listener = New-Object System.Net.Sockets.TcpListener ([System.Net.IPAddress]::Any, $port)
    $listener.Start()
}

Write-Host '========================================================' -ForegroundColor Cyan
Write-Host '  SERVER ACTIVE - READY FOR SMARTPHONE SCANNING!' -ForegroundColor Green
Write-Host '========================================================' -ForegroundColor Cyan
Write-Host ("  Trainer / Screen:   http://localhost:$port/index.html?view=portal") -ForegroundColor Yellow
Write-Host ("  LAN Origin (QR):    http://" + $ip + ":" + $port) -ForegroundColor Cyan
Write-Host ("  Student Phone URL:  http://" + $ip + ":" + $port + "/index.html?mode=student&view=portal") -ForegroundColor White
Write-Host ("  Solo Database:      " + $dbPath) -ForegroundColor Gray
Write-Host '--------------------------------------------------------'
Write-Host 'Students connected to the same Wi-Fi can now scan QR code!' -ForegroundColor Green
Write-Host 'Keep this window OPEN while running your training class.' -ForegroundColor Gray
Write-Host 'Press Ctrl+C to close server when finished.' -ForegroundColor Gray
Write-Host '========================================================' -ForegroundColor Cyan

# Launch All-Puzzles Portal unless suppressed by IPC_NO_BROWSER=1
if ($env:IPC_NO_BROWSER -ne '1') {
    Start-Process "http://localhost:$port/index.html?view=portal"
}

# State storage for live Wi-Fi sync
$sessionState = '{"isPaused":false,"stage":1,"timeRemaining":240,"status":"stopped"}'

$mimeTypes = @{
    '.html' = 'text/html; charset=utf-8'
    '.htm'  = 'text/html; charset=utf-8'
    '.js'   = 'application/javascript; charset=utf-8'
    '.css'  = 'text/css; charset=utf-8'
    '.json' = 'application/json; charset=utf-8'
    '.png'  = 'image/png'
    '.jpg'  = 'image/jpeg'
    '.jpeg' = 'image/jpeg'
    '.svg'  = 'image/svg+xml'
    '.ico'  = 'image/x-icon'
}

$resolvedRoot = [System.IO.Path]::GetFullPath($root)

while ($listener.Server.IsBound) {
    $client = $null
    try {
        $client = $listener.AcceptTcpClient()
        $client.ReceiveTimeout = 5000
        $client.SendTimeout = 5000
        $stream = $client.GetStream()
        $writer = New-Object System.IO.BinaryWriter($stream)

        $req = Read-HttpRequest -Stream $stream
        if ($null -eq $req) { $client.Close(); continue }

        $method = $req.Method
        $path = $req.Path
        $query = $req.Query

        if ($method -eq 'OPTIONS') {
            Send-HttpResponse -Writer $writer -StatusCode 200 -StatusText 'OK' -ContentType 'text/plain' -BodyBytes ([byte[]]@())
            $client.Close()
            continue
        }

        # 1. Server Info (LAN IP + Port for automatic QR generation)
        if ($path -eq '/api/server-info') {
            $lanIp = Get-LanIPv4
            Send-JsonResponse -Writer $writer -Payload @{
                ok = $true
                ip = $lanIp
                port = $port
                lanOrigin = ("http://" + $lanIp + ":" + $port)
                serverTime = (Get-IsoNow)
            }
            $client.Close()
            continue
        }

        # 2. Existing Classroom Timer / Stage Sync
        if ($path -eq '/api/session') {
            if ($method -eq 'POST' -and $req.Body) {
                $sessionState = $req.Body
            }
            $respBytes = $utf8NoBom.GetBytes($sessionState)
            Send-HttpResponse -Writer $writer -StatusCode 200 -StatusText 'OK' -ContentType 'application/json; charset=utf-8' -BodyBytes $respBytes
            $client.Close()
            continue
        }

        # 3. Solo Sessions API: List all sessions & archive
        if ($path -eq '/api/solo/sessions' -and $method -eq 'GET') {
            $sessOut = New-Object System.Collections.ArrayList
            foreach ($s in $soloDb.sessions) {
                [void]$sessOut.Add((Build-SessionSummary $s))
            }
            Send-JsonResponse -Writer $writer -Payload @{
                ok = $true
                activeSessionId = $soloDb.activeSessionId
                sessions = @($sessOut.ToArray())
                archivedSessions = @($soloDb.archivedSessions.ToArray())
            }
            $client.Close()
            continue
        }

        # 4. Solo Session API: Get single session details
        if ($path -eq '/api/solo/session' -and $method -eq 'GET') {
            $sid = $query['sessionId']
            $sess = Find-SessionById -Db $soloDb -SessionId $sid
            if ($null -eq $sess) {
                Send-JsonResponse -Writer $writer -StatusCode 404 -StatusText 'Not Found' -Payload @{ ok = $false; error = 'session_not_found' }
            } else {
                Send-JsonResponse -Writer $writer -Payload @{
                    ok = $true
                    session = (Build-SessionSummary $sess)
                }
            }
            $client.Close()
            continue
        }

        # 5. Solo Session API: Create a new individual session
        if ($path -eq '/api/solo/session/create' -and $method -eq 'POST') {
            $body = ConvertTo-DeepHashtable ($req.Body | ConvertFrom-Json)
            $gameId = if ($body.gameId) { [string]$body.gameId } else { 'puzzle' }
            $gameTitle = if ($body.gameTitle) { [string]$body.gameTitle } else { $gameId }
            $title = if ($body.title) { [string]$body.title } else { "$gameTitle - " + (Get-Date -Format 'yyyy-MM-dd HH:mm') }
            $count = 1
            if ($null -ne $body.count) {
                $count = [Math]::Max(0, [Math]::Min(100, [int]$body.count))
            }

            $sid = 'solo_' + (Get-Date -Format 'yyyyMMdd_HHmmss') + '_' + (New-RandomCode 6)
            $newSession = @{
                id = $sid
                gameId = $gameId
                gameTitle = $gameTitle
                title = $title
                status = 'active'
                createdAt = (Get-IsoNow)
                archivedAt = $null
                attempts = @{}
            }

            $createdTokens = New-Object System.Collections.ArrayList
            for ($i = 1; $i -le $count; $i++) {
                $tok = 'tok_' + (New-RandomCode 12)
                $att = @{
                    token = $tok
                    label = "طالب #$i"
                    status = 'unused'
                    studentName = ''
                    boundDeviceId = ''
                    score = 0
                    maxScore = 0
                    percentage = 0
                    progressText = ''
                    durationSeconds = 0
                    createdAt = (Get-IsoNow)
                    startedAt = $null
                    updatedAt = $null
                    submittedAt = $null
                    details = $null
                    gameState = $null
                }
                $newSession.attempts[$tok] = $att
                [void]$createdTokens.Add($att)
            }

            [void]$soloDb.sessions.Insert(0, $newSession)
            $soloDb.activeSessionId = $sid
            Save-SoloDb -Db $soloDb

            Send-JsonResponse -Writer $writer -Payload @{
                ok = $true
                session = (Build-SessionSummary $newSession)
                createdTokens = @($createdTokens.ToArray())
            }
            $client.Close()
            continue
        }

        # 6. Solo Session API: Generate additional unique single-use tokens
        if ($path -eq '/api/solo/tokens/generate' -and $method -eq 'POST') {
            $body = ConvertTo-DeepHashtable ($req.Body | ConvertFrom-Json)
            $sid = if ($body.sessionId) { [string]$body.sessionId } else { $soloDb.activeSessionId }
            $sess = Find-SessionById -Db $soloDb -SessionId $sid
            if ($null -eq $sess) {
                Send-JsonResponse -Writer $writer -StatusCode 404 -StatusText 'Not Found' -Payload @{ ok = $false; error = 'session_not_found' }
                $client.Close()
                continue
            }
            $count = if ($null -ne $body.count) { [Math]::Max(1, [Math]::Min(100, [int]$body.count)) } else { 1 }
            $prefix = if ($body.labelPrefix) { [string]$body.labelPrefix } else { 'طالب' }
            $existingCount = $sess.attempts.Count
            $created = New-Object System.Collections.ArrayList

            for ($i = 1; $i -le $count; $i++) {
                $num = $existingCount + $i
                $tok = 'tok_' + (New-RandomCode 12)
                $att = @{
                    token = $tok
                    label = "$prefix #$num"
                    status = 'unused'
                    studentName = ''
                    boundDeviceId = ''
                    score = 0
                    maxScore = 0
                    percentage = 0
                    progressText = ''
                    durationSeconds = 0
                    createdAt = (Get-IsoNow)
                    startedAt = $null
                    updatedAt = $null
                    submittedAt = $null
                    details = $null
                    gameState = $null
                }
                $sess.attempts[$tok] = $att
                [void]$created.Add($att)
            }

            Save-SoloDb -Db $soloDb
            Send-JsonResponse -Writer $writer -Payload @{
                ok = $true
                tokens = @($created.ToArray())
                session = (Build-SessionSummary $sess)
            }
            $client.Close()
            continue
        }

        # 7. Solo Student API: Validate token & resume state if same device
        if ($path -eq '/api/solo/token' -and $method -eq 'GET') {
            $sid = $query['sessionId']
            $tok = $query['token']
            $devId = $query['deviceId']
            $sess = Find-SessionById -Db $soloDb -SessionId $sid

            if ($null -eq $sess) {
                Send-JsonResponse -Writer $writer -StatusCode 404 -StatusText 'Not Found' -Payload @{ ok = $false; allowed = $false; reason = 'session_not_found' }
                $client.Close()
                continue
            }
            if (-not $tok -or -not $sess.attempts.ContainsKey($tok)) {
                Send-JsonResponse -Writer $writer -StatusCode 404 -StatusText 'Not Found' -Payload @{ ok = $false; allowed = $false; reason = 'token_not_found' }
                $client.Close()
                continue
            }

            $att = $sess.attempts[$tok]
            if ($att.status -eq 'submitted') {
                Send-JsonResponse -Writer $writer -Payload @{
                    ok = $true
                    allowed = $false
                    reason = 'already_submitted'
                    status = 'submitted'
                    gameId = $sess.gameId
                    gameTitle = $sess.gameTitle
                    sessionTitle = $sess.title
                    attemptSummary = @{
                        studentName = $att.studentName
                        score = $att.score
                        maxScore = $att.maxScore
                        percentage = $att.percentage
                        progressText = $att.progressText
                        submittedAt = $att.submittedAt
                    }
                }
            } elseif ($att.status -eq 'in_progress') {
                if ($devId -and $att.boundDeviceId -and ($att.boundDeviceId -eq $devId)) {
                    Send-JsonResponse -Writer $writer -Payload @{
                        ok = $true
                        allowed = $true
                        resume = $true
                        status = 'in_progress'
                        gameId = $sess.gameId
                        gameTitle = $sess.gameTitle
                        sessionTitle = $sess.title
                        label = $att.label
                        studentName = $att.studentName
                        score = $att.score
                        maxScore = $att.maxScore
                        startedAt = $att.startedAt
                        gameState = $att.gameState
                    }
                } else {
                    Send-JsonResponse -Writer $writer -Payload @{
                        ok = $true
                        allowed = $false
                        reason = 'claimed_by_other_device'
                        status = 'in_progress'
                        gameId = $sess.gameId
                        gameTitle = $sess.gameTitle
                        sessionTitle = $sess.title
                    }
                }
            } else {
                if ($sess.status -eq 'closed' -or $sess.status -eq 'archived') {
                    Send-JsonResponse -Writer $writer -Payload @{
                        ok = $true
                        allowed = $false
                        reason = 'session_closed'
                        status = $sess.status
                        gameId = $sess.gameId
                        gameTitle = $sess.gameTitle
                    }
                } else {
                    Send-JsonResponse -Writer $writer -Payload @{
                        ok = $true
                        allowed = $true
                        resume = $false
                        status = 'unused'
                        gameId = $sess.gameId
                        gameTitle = $sess.gameTitle
                        sessionTitle = $sess.title
                        label = $att.label
                    }
                }
            }
            $client.Close()
            continue
        }

        # 8. Solo Student API: Start attempt (binds token to device & student name)
        if ($path -eq '/api/solo/start' -and $method -eq 'POST') {
            $body = ConvertTo-DeepHashtable ($req.Body | ConvertFrom-Json)
            $sid = [string]$body.sessionId
            $tok = [string]$body.token
            $devId = [string]$body.deviceId
            $studentName = ([string]$body.studentName).Trim()

            $sess = Find-SessionById -Db $soloDb -SessionId $sid
            if ($null -eq $sess -or -not $sess.attempts.ContainsKey($tok)) {
                Send-JsonResponse -Writer $writer -StatusCode 404 -StatusText 'Not Found' -Payload @{ ok = $false; error = 'token_not_found' }
                $client.Close()
                continue
            }
            if (-not $studentName) {
                Send-JsonResponse -Writer $writer -StatusCode 400 -StatusText 'Bad Request' -Payload @{ ok = $false; error = 'name_required' }
                $client.Close()
                continue
            }
            if (-not $devId) {
                Send-JsonResponse -Writer $writer -StatusCode 400 -StatusText 'Bad Request' -Payload @{ ok = $false; error = 'device_required' }
                $client.Close()
                continue
            }

            $att = $sess.attempts[$tok]
            if ($att.status -eq 'submitted') {
                Send-JsonResponse -Writer $writer -StatusCode 403 -StatusText 'Forbidden' -Payload @{ ok = $false; error = 'already_submitted' }
                $client.Close()
                continue
            }
            if ($att.status -eq 'in_progress' -and $att.boundDeviceId -and ($att.boundDeviceId -ne $devId)) {
                Send-JsonResponse -Writer $writer -StatusCode 403 -StatusText 'Forbidden' -Payload @{ ok = $false; error = 'claimed_by_other_device' }
                $client.Close()
                continue
            }

            if ($att.status -eq 'unused') {
                $att.status = 'in_progress'
                $att.studentName = $studentName
                $att.boundDeviceId = $devId
                $att.startedAt = (Get-IsoNow)
            }
            $att.updatedAt = (Get-IsoNow)
            Save-SoloDb -Db $soloDb

            Send-JsonResponse -Writer $writer -Payload @{
                ok = $true
                attempt = @{
                    token = $att.token
                    label = $att.label
                    status = $att.status
                    studentName = $att.studentName
                    startedAt = $att.startedAt
                    gameState = $att.gameState
                }
            }
            $client.Close()
            continue
        }

        # 9. Solo Student API: Save mid-game progress for page reload recovery
        if ($path -eq '/api/solo/progress' -and $method -eq 'POST') {
            $body = ConvertTo-DeepHashtable ($req.Body | ConvertFrom-Json)
            $sid = [string]$body.sessionId
            $tok = [string]$body.token
            $devId = [string]$body.deviceId

            $sess = Find-SessionById -Db $soloDb -SessionId $sid
            if ($null -eq $sess -or -not $sess.attempts.ContainsKey($tok)) {
                Send-JsonResponse -Writer $writer -StatusCode 404 -StatusText 'Not Found' -Payload @{ ok = $false; error = 'token_not_found' }
                $client.Close()
                continue
            }

            $att = $sess.attempts[$tok]
            if ($att.status -eq 'submitted') {
                Send-JsonResponse -Writer $writer -StatusCode 409 -StatusText 'Conflict' -Payload @{ ok = $false; error = 'already_submitted' }
                $client.Close()
                continue
            }
            if ($att.boundDeviceId -and ($att.boundDeviceId -ne $devId)) {
                Send-JsonResponse -Writer $writer -StatusCode 403 -StatusText 'Forbidden' -Payload @{ ok = $false; error = 'device_mismatch' }
                $client.Close()
                continue
            }

            if ($null -ne $body.score) { $att.score = $body.score }
            if ($null -ne $body.maxScore) { $att.maxScore = $body.maxScore }
            if ($null -ne $body.percentage) { $att.percentage = $body.percentage }
            if ($null -ne $body.progressText) { $att.progressText = [string]$body.progressText }
            if ($null -ne $body.durationSeconds) { $att.durationSeconds = $body.durationSeconds }
            if ($null -ne $body.gameState) { $att.gameState = $body.gameState }
            $att.updatedAt = (Get-IsoNow)
            Save-SoloDb -Db $soloDb

            Send-JsonResponse -Writer $writer -Payload @{ ok = $true; updatedAt = $att.updatedAt }
            $client.Close()
            continue
        }

        # 10. Solo Student API: Final Submit (locks token permanently)
        if ($path -eq '/api/solo/submit' -and $method -eq 'POST') {
            $body = ConvertTo-DeepHashtable ($req.Body | ConvertFrom-Json)
            $sid = [string]$body.sessionId
            $tok = [string]$body.token
            $devId = [string]$body.deviceId

            $sess = Find-SessionById -Db $soloDb -SessionId $sid
            if ($null -eq $sess -or -not $sess.attempts.ContainsKey($tok)) {
                Send-JsonResponse -Writer $writer -StatusCode 404 -StatusText 'Not Found' -Payload @{ ok = $false; error = 'token_not_found' }
                $client.Close()
                continue
            }

            $att = $sess.attempts[$tok]
            if ($att.boundDeviceId -and ($att.boundDeviceId -ne $devId)) {
                Send-JsonResponse -Writer $writer -StatusCode 403 -StatusText 'Forbidden' -Payload @{ ok = $false; error = 'device_mismatch' }
                $client.Close()
                continue
            }

            if ($att.status -eq 'submitted') {
                Send-JsonResponse -Writer $writer -Payload @{
                    ok = $true
                    alreadySubmitted = $true
                    attempt = @{
                        token = $att.token
                        studentName = $att.studentName
                        status = $att.status
                        score = $att.score
                        maxScore = $att.maxScore
                        percentage = $att.percentage
                        progressText = $att.progressText
                        durationSeconds = $att.durationSeconds
                        submittedAt = $att.submittedAt
                    }
                }
                $client.Close()
                continue
            }

            $att.status = 'submitted'
            if ($body.studentName -and -not $att.studentName) { $att.studentName = ([string]$body.studentName).Trim() }
            if (-not $att.boundDeviceId) { $att.boundDeviceId = $devId }
            if ($null -ne $body.score) { $att.score = $body.score }
            if ($null -ne $body.maxScore) { $att.maxScore = $body.maxScore }
            if ($null -ne $body.percentage) { $att.percentage = $body.percentage }
            if ($null -ne $body.progressText) { $att.progressText = [string]$body.progressText }
            if ($null -ne $body.durationSeconds) { $att.durationSeconds = $body.durationSeconds }
            if ($null -ne $body.details) { $att.details = $body.details }
            if ($null -ne $body.gameState) { $att.gameState = $body.gameState }
            $att.submittedAt = (Get-IsoNow)
            $att.updatedAt = $att.submittedAt
            Save-SoloDb -Db $soloDb

            Send-JsonResponse -Writer $writer -Payload @{
                ok = $true
                alreadySubmitted = $false
                attempt = @{
                    token = $att.token
                    studentName = $att.studentName
                    status = $att.status
                    score = $att.score
                    maxScore = $att.maxScore
                    percentage = $att.percentage
                    progressText = $att.progressText
                    durationSeconds = $att.durationSeconds
                    submittedAt = $att.submittedAt
                }
            }
            $client.Close()
            continue
        }

        # 11. Solo Trainer API: Archive Session Results into Session Log
        if ($path -eq '/api/solo/session/archive' -and $method -eq 'POST') {
            $body = ConvertTo-DeepHashtable ($req.Body | ConvertFrom-Json)
            $sid = if ($body.sessionId) { [string]$body.sessionId } else { $soloDb.activeSessionId }
            $closeAfter = if ($null -ne $body.closeAfterArchive) { [bool]$body.closeAfterArchive } else { $true }
            $sess = Find-SessionById -Db $soloDb -SessionId $sid

            if ($null -eq $sess) {
                Send-JsonResponse -Writer $writer -StatusCode 404 -StatusText 'Not Found' -Payload @{ ok = $false; error = 'session_not_found' }
                $client.Close()
                continue
            }

            $summary = Build-SessionSummary $sess
            $submittedCount = 0
            $totalScore = 0
            foreach ($a in $summary.attempts) {
                if ($a.status -eq 'submitted') {
                    $submittedCount++
                    $totalScore += [double]$a.score
                }
            }
            $avgScore = if ($submittedCount -gt 0) { [Math]::Round($totalScore / $submittedCount, 1) } else { 0 }

            $archiveRecord = @{
                archiveId = 'arch_' + (Get-Date -Format 'yyyyMMdd_HHmmss') + '_' + (New-RandomCode 4)
                sessionId = $sess.id
                gameId = $sess.gameId
                gameTitle = $sess.gameTitle
                title = $sess.title
                createdAt = $sess.createdAt
                archivedAt = (Get-IsoNow)
                totalTokens = $summary.attempts.Count
                submittedCount = $submittedCount
                averageScore = $avgScore
                attempts = $summary.attempts
            }

            [void]$soloDb.archivedSessions.Insert(0, $archiveRecord)
            if ($closeAfter) {
                $sess.status = 'archived'
                $sess.archivedAt = $archiveRecord.archivedAt
                if ($soloDb.activeSessionId -eq $sess.id) {
                    $soloDb.activeSessionId = $null
                }
            }
            Save-SoloDb -Db $soloDb

            Send-JsonResponse -Writer $writer -Payload @{
                ok = $true
                archiveRecord = $archiveRecord
                archivedSessions = @($soloDb.archivedSessions.ToArray())
                activeSessionId = $soloDb.activeSessionId
            }
            $client.Close()
            continue
        }

        # 12. Solo Trainer API: Delete an archive entry
        if ($path -eq '/api/solo/session/delete-archive' -and $method -eq 'POST') {
            $body = ConvertTo-DeepHashtable ($req.Body | ConvertFrom-Json)
            $archId = [string]$body.archiveId
            $kept = New-Object System.Collections.ArrayList
            foreach ($rec in $soloDb.archivedSessions) {
                if ($rec.archiveId -ne $archId) {
                    [void]$kept.Add($rec)
                }
            }
            $soloDb.archivedSessions = $kept
            Save-SoloDb -Db $soloDb
            Send-JsonResponse -Writer $writer -Payload @{
                ok = $true
                archivedSessions = @($soloDb.archivedSessions.ToArray())
            }
            $client.Close()
            continue
        }

        # =====================================================================
        # 13. UNIFIED INDIVIDUAL & GROUPS RESULTS BOARD API (ALL 5 GAMES)
        # =====================================================================
        if ($path -eq '/api/results/state' -and $method -eq 'GET') {
            Send-JsonResponse -Writer $writer -Payload @{
                ok = $true
                resultsShared = [bool]$unifiedDb.resultsShared
                updatedAt = $unifiedDb.updatedAt
                participants = @($unifiedDb.participants.ToArray())
            }
            $client.Close()
            continue
        }

        if ($path -eq '/api/results/register' -and $method -eq 'POST') {
            $body = ConvertTo-DeepHashtable ($req.Body | ConvertFrom-Json)
            $partId = if ($body.id) { [string]$body.id } else { 'p_' + (New-RandomCode 10) }
            $mode = if ($body.mode -eq 'group') { 'group' } else { 'individual' }
            $name = if ($body.name) { ([string]$body.name).Trim() } else { '' }
            $dept = if ($body.department) { ([string]$body.department).Trim() } else { '' }
            $members = @()
            if ($body.members) {
                $mList = New-Object System.Collections.ArrayList
                foreach ($m in $body.members) {
                    $ms = ([string]$m).Trim()
                    if ($ms) { [void]$mList.Add($ms) }
                }
                $members = @($mList.ToArray())
            }
            if (-not $name) {
                Send-JsonResponse -Writer $writer -StatusCode 400 -StatusText 'Bad Request' -Payload @{ ok = $false; error = 'name_required' }
                $client.Close()
                continue
            }

            $existing = $null
            foreach ($p in $unifiedDb.participants) {
                if ($p.id -eq $partId) { $existing = $p; break }
            }
            $nowIso = Get-IsoNow
            if ($null -eq $existing) {
                $existing = @{
                    id = $partId
                    mode = $mode
                    name = $name
                    department = $dept
                    members = $members
                    registeredAt = $nowIso
                    updatedAt = $nowIso
                    games = @{}
                }
                [void]$unifiedDb.participants.Add($existing)
            } else {
                $existing.mode = $mode
                $existing.name = $name
                $existing.department = $dept
                $existing.members = $members
                $existing.updatedAt = $nowIso
                if (-not $existing.ContainsKey('games') -or $null -eq $existing.games) {
                    $existing.games = @{}
                }
            }
            Save-UnifiedDb -Db $unifiedDb
            Send-JsonResponse -Writer $writer -Payload @{
                ok = $true
                participant = $existing
                resultsShared = [bool]$unifiedDb.resultsShared
            }
            $client.Close()
            continue
        }

        if ($path -eq '/api/results/submit' -and $method -eq 'POST') {
            $body = ConvertTo-DeepHashtable ($req.Body | ConvertFrom-Json)
            $partId = if ($body.participantId) { [string]$body.participantId } else { '' }
            $gameId = if ($body.gameId) { [string]$body.gameId } else { '' }
            if (-not $partId -or -not $gameId) {
                Send-JsonResponse -Writer $writer -StatusCode 400 -StatusText 'Bad Request' -Payload @{ ok = $false; error = 'missing_fields' }
                $client.Close()
                continue
            }

            $existing = $null
            foreach ($p in $unifiedDb.participants) {
                if ($p.id -eq $partId) { $existing = $p; break }
            }
            $nowIso = Get-IsoNow
            if ($null -eq $existing) {
                $mode = if ($body.mode -eq 'group') { 'group' } else { 'individual' }
                $name = if ($body.name) { ([string]$body.name).Trim() } else { 'مشترك' }
                $members = @()
                if ($body.members) {
                    $mList = New-Object System.Collections.ArrayList
                    foreach ($m in $body.members) {
                        $ms = ([string]$m).Trim()
                        if ($ms) { [void]$mList.Add($ms) }
                    }
                    $members = @($mList.ToArray())
                }
                $existing = @{
                    id = $partId
                    mode = $mode
                    name = $name
                    department = if ($body.department) { [string]$body.department } else { '' }
                    members = $members
                    registeredAt = $nowIso
                    updatedAt = $nowIso
                    games = @{}
                }
                [void]$unifiedDb.participants.Add($existing)
            }
            if (-not $existing.ContainsKey('games') -or $null -eq $existing.games) {
                $existing.games = @{}
            }

            $incomingStatus = if ($body.status) { [string]$body.status } else { 'completed' }
            $prevGame = if ($existing.games.ContainsKey($gameId)) { $existing.games[$gameId] } else { $null }
            # Preserve completed status if a late progress ping arrives
            if ($prevGame -and $prevGame.status -eq 'completed' -and $incomingStatus -eq 'in_progress') {
                Send-JsonResponse -Writer $writer -Payload @{ ok = $true; skipped = $true; participant = $existing }
                $client.Close()
                continue
            }

            $gameEntry = @{
                gameId = $gameId
                status = $incomingStatus
                score = if ($null -ne $body.score) { [double]$body.score } else { 0 }
                maxScore = if ($null -ne $body.maxScore) { [double]$body.maxScore } else { 100 }
                percentage = if ($null -ne $body.percentage) { [double]$body.percentage } else { 0 }
                durationSeconds = if ($null -ne $body.durationSeconds) { [int]$body.durationSeconds } else { 0 }
                progressText = if ($body.progressText) { [string]$body.progressText } else { '' }
                updatedAt = $nowIso
                completedAt = if ($incomingStatus -eq 'completed') { $nowIso } elseif ($prevGame) { $prevGame.completedAt } else { $null }
            }
            $existing.games[$gameId] = $gameEntry
            $existing.updatedAt = $nowIso
            Save-UnifiedDb -Db $unifiedDb

            Send-JsonResponse -Writer $writer -Payload @{
                ok = $true
                participant = $existing
                resultsShared = [bool]$unifiedDb.resultsShared
            }
            $client.Close()
            continue
        }

        if ($path -eq '/api/results/share' -and $method -eq 'POST') {
            $body = ConvertTo-DeepHashtable ($req.Body | ConvertFrom-Json)
            $unifiedDb.resultsShared = [bool]$body.shared
            Save-UnifiedDb -Db $unifiedDb
            Send-JsonResponse -Writer $writer -Payload @{
                ok = $true
                resultsShared = [bool]$unifiedDb.resultsShared
                updatedAt = $unifiedDb.updatedAt
            }
            $client.Close()
            continue
        }

        if ($path -eq '/api/results/delete' -and $method -eq 'POST') {
            $body = ConvertTo-DeepHashtable ($req.Body | ConvertFrom-Json)
            $partId = [string]$body.participantId
            $kept = New-Object System.Collections.ArrayList
            foreach ($p in $unifiedDb.participants) {
                if ($p.id -ne $partId) { [void]$kept.Add($p) }
            }
            $unifiedDb.participants = $kept
            Save-UnifiedDb -Db $unifiedDb
            Send-JsonResponse -Writer $writer -Payload @{
                ok = $true
                participants = @($unifiedDb.participants.ToArray())
            }
            $client.Close()
            continue
        }

        if ($path -eq '/api/results/clear' -and $method -eq 'POST') {
            $unifiedDb.participants = New-Object System.Collections.ArrayList
            $unifiedDb.resultsShared = $false
            Save-UnifiedDb -Db $unifiedDb
            Send-JsonResponse -Writer $writer -Payload @{
                ok = $true
                resultsShared = $false
                participants = @()
            }
            $client.Close()
            continue
        }

        # Static file handling (with path traversal guard)
        if ($path -eq '/' -or $path -eq '') { $path = '/index.html' }
        $relPath = [System.Uri]::UnescapeDataString($path).TrimStart('/').Replace('/', '\')
        $fullPath = [System.IO.Path]::GetFullPath((Join-Path $resolvedRoot $relPath))

        if ($fullPath.StartsWith($resolvedRoot, [System.StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $fullPath -PathType Leaf)) {
            $ext = [System.IO.Path]::GetExtension($fullPath).ToLower()
            $mime = if ($mimeTypes.ContainsKey($ext)) { $mimeTypes[$ext] } else { 'application/octet-stream' }
            $bytes = [System.IO.File]::ReadAllBytes($fullPath)
            Send-HttpResponse -Writer $writer -StatusCode 200 -StatusText 'OK' -ContentType $mime -BodyBytes $bytes
        } else {
            $msgBytes = $utf8NoBom.GetBytes('404 Not Found')
            Send-HttpResponse -Writer $writer -StatusCode 404 -StatusText 'Not Found' -ContentType 'text/plain; charset=utf-8' -BodyBytes $msgBytes
        }
        $client.Close()
    } catch {
        try { if ($client) { $client.Close() } } catch {}
    }
}
