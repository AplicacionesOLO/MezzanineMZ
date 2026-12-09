<#
  Agente de sincronización Mezzanine MZ  (WMS eFlow / SQL Server  ->  Render)   v2: tiempo real

  Corre DENTRO de la red de OLO (donde se alcanza el SQL Server 10.17.224.20), lee el WMS
  en modo solo lectura y envía los datos al servidor en Render:
    - Cada segundo: lee las acciones "calientes" del mezzanine (las de hoy y las abiertas) y envía
      solo las que cambiaron (nuevas, cambios de situación DISP -> ATEN -> TERM/PROB, cantidades, anuladas).
    - Cada 30 s: ZP (artículo por ubicación); se envía solo si cambió.
    - Cada 10 min (y al arrancar): foto completa de 31 días, picks de 90 días y usuarios, para corregir cualquier desfase.
  No instala nada: usa System.Data.SqlClient de Windows / .NET.

  Uso:
    powershell -ExecutionPolicy Bypass -File sync-agent.ps1                 # ciclo continuo
    powershell -ExecutionPolicy Bypass -File sync-agent.ps1 -Once           # una foto completa y termina
    powershell -ExecutionPolicy Bypass -File sync-agent.ps1 -Once -DryRun -OutFile foto.json   # probar sin enviar

  Configuración (archivo .env, por defecto el de la carpeta padre):
    PRAC_PROD_CR_HOST, EPRAC_PROD_CR_USER, EPRAC_PROD_CR_PASS   conexión al WMS
    MZ_SERVER_URL     p. ej. https://mezzanine-mz.onrender.com
    MZ_INGEST_TOKEN   el mismo valor que INGEST_TOKEN en Render
    MZ_DB             base de datos (por defecto EFLOW_OLO)
    MZ_TICK_MS        milisegundos entre lecturas de lo que cambia (por defecto 1000)
    MZ_ZP_SEC         segundos entre lecturas de la ZP (por defecto 30)
    MZ_FULL_SEC       segundos entre fotos completas (por defecto 600)
    MZ_DAYS           días de acciones que se mantienen (por defecto 31)
#>
param(
  [string]$EnvFile = (Join-Path (Split-Path -Parent $PSScriptRoot) '.env'),
  [switch]$Once,
  [switch]$DryRun,
  [string]$OutFile
)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
[Net.ServicePointManager]::DefaultConnectionLimit = 8
[Net.ServicePointManager]::Expect100Continue = $false
Add-Type -AssemblyName System.Web
$IC = [Globalization.CultureInfo]::InvariantCulture

function Read-EnvFile([string]$file) {
  $h = @{}
  if (Test-Path $file) {
    Get-Content $file | ForEach-Object { if ($_ -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$') { $h[$matches[1]] = $matches[2].Trim('"') } }
  }
  foreach ($k in 'PRAC_PROD_CR_HOST','EPRAC_PROD_CR_USER','EPRAC_PROD_CR_PASS','MZ_SERVER_URL','MZ_INGEST_TOKEN','MZ_DB','MZ_TICK_MS','MZ_ZP_SEC','MZ_FULL_SEC','MZ_DAYS') {
    $v = [Environment]::GetEnvironmentVariable($k); if ($v) { $h[$k] = $v }
  }
  return $h
}
$cfg = Read-EnvFile $EnvFile
function Get-Cfg($k, $def) { if ($cfg.ContainsKey($k) -and $cfg[$k]) { $cfg[$k] } else { $def } }

$DbHost  = Get-Cfg 'PRAC_PROD_CR_HOST' $null
$DbUser  = Get-Cfg 'EPRAC_PROD_CR_USER' $null
$DbPass  = Get-Cfg 'EPRAC_PROD_CR_PASS' $null
$DbName  = Get-Cfg 'MZ_DB' 'EFLOW_OLO'
$Server  = (Get-Cfg 'MZ_SERVER_URL' '').TrimEnd('/')
$Token   = Get-Cfg 'MZ_INGEST_TOKEN' ''
$TickMs  = [int](Get-Cfg 'MZ_TICK_MS' 1000)
$ZpSec   = [int](Get-Cfg 'MZ_ZP_SEC' 30)
$FullSec = [int](Get-Cfg 'MZ_FULL_SEC' 600)
$Days    = [int](Get-Cfg 'MZ_DAYS' 31)
if (-not $DbHost -or -not $DbUser -or -not $DbPass) { throw "Faltan PRAC_PROD_CR_HOST / EPRAC_PROD_CR_USER / EPRAC_PROD_CR_PASS en $EnvFile" }
if (-not $DryRun -and (-not $Server -or -not $Token)) { throw "Faltan MZ_SERVER_URL / MZ_INGEST_TOKEN en $EnvFile (o use -DryRun)" }

$ConnStr = "Server=$DbHost,1433;Database=$DbName;User ID=$DbUser;Password=$DbPass;Connection Timeout=15;ApplicationIntent=ReadOnly;Application Name=MezzanineMZ-sync"

function Log($m) { Write-Host ('[' + (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + '] ' + $m) }
function Now-Iso { (Get-Date).ToString('yyyy-MM-ddTHH:mm:ss', $IC) }

# ------------------------------------------------------------------ Consultas (solo lectura)
$MZ = "'MZ[0-9][0-9]-C[0-9][0-9][0-9]-N[0-9][0-9]-[0-9]'"

# Acciones de trabajo que tocan el mezzanine (origen o destino), de cualquier tipo (PICK, UBCO, REPI, EXES…).
# Fila: [id, tipo, situación, usuario, creación, atención, finalización, ubic. origen MZ, ubic. destino MZ,
#        artículo, unidades origen (solicitadas), unidades destino (confirmadas), expedición, confirmación,
#        referencia 1 (p. ej. "Se preparó de menos" en las PROB)]
$ROW_TYPES = 'nsssdddsssnnsss'
$FROM_MZ = @"
FROM MONITORACCIONES m WITH (NOLOCK)
LEFT JOIN ALMACENAMIENTOSUBICACIONES uo WITH (NOLOCK) ON uo.IDUBICACION = m.ORIGENIDUBICACION AND uo.IDALMACEN = m.ORIGENIDALMACEN
LEFT JOIN ALMACENAMIENTOSUBICACIONES ud WITH (NOLOCK) ON ud.IDUBICACION = m.DESTINOIDUBICACION AND ud.IDALMACEN = m.DESTINOIDALMACEN
"@
# Huella de cada fila: si cambia cualquier dato que usa la página, cambia la huella
$CKS = "BINARY_CHECKSUM(m.TPTRAB, m.TPTRSI, m.IDUSUARIO, m.FECHACREACION, m.FECHAATENCION, m.FECHAFINALIZACION, uo.MASCARA, ud.MASCARA, m.IDARTICULO, m.ORIGENUNIDADES, m.DESTINOUNIDADES, m.IDEXPEDICION, m.IDCONFIRMACION, m.REF1)"
$SELECT_ROWS = @"
SELECT m.IDACCION, m.TPTRAB, m.TPTRSI, m.IDUSUARIO, m.FECHACREACION, m.FECHAATENCION, m.FECHAFINALIZACION,
       CASE WHEN uo.MASCARA LIKE $MZ THEN uo.MASCARA END,
       CASE WHEN ud.MASCARA LIKE $MZ THEN ud.MASCARA END,
       m.IDARTICULO, m.ORIGENUNIDADES, m.DESTINOUNIDADES, m.IDEXPEDICION, m.IDCONFIRMACION, m.REF1, $CKS
$FROM_MZ
"@
$WHERE_MZ = "(uo.MASCARA LIKE $MZ OR ud.MASCARA LIKE $MZ)"
# Foto completa: todo desde el piso de la ventana de días
$SQL_ROWS = "$SELECT_ROWS WHERE m.IDACCION >= @floor AND $WHERE_MZ"
# Cada segundo: solo id, situación y huella de lo "caliente" (liviano); luego se piden completas solo las que cambiaron
$SQL_HOT = "SELECT m.IDACCION, m.TPTRSI, $CKS $FROM_MZ WHERE m.IDACCION >= @floor AND $WHERE_MZ"
# Hora del servidor de base de datos (la de esta PC puede estar desfasada)
$SQL_NOW = "SELECT CONVERT(varchar(19), GETDATE(), 126)"

# Piso de la foto completa: primera acción creada dentro de la ventana de días
$SQL_FLOOR_FULL = @"
SELECT ISNULL(MIN(IDACCION), (SELECT MAX(IDACCION) FROM MONITORACCIONES)) FROM MONITORACCIONES WITH (NOLOCK)
WHERE IDACCION > (SELECT MAX(IDACCION) - 600000 FROM MONITORACCIONES) AND FECHACREACION >= DATEADD(day, -@days, CAST(GETDATE() AS date))
"@
# Piso de la lectura de cada segundo: lo creado hoy y cualquier acción del MZ todavía abierta (DISP / ATEN / BLOQ)
$SQL_FLOOR_HOT = @"
DECLARE @hoy bigint, @abiertas bigint;
SELECT @hoy = MIN(IDACCION) FROM MONITORACCIONES WITH (NOLOCK)
WHERE IDACCION > (SELECT MAX(IDACCION) - 100000 FROM MONITORACCIONES) AND FECHACREACION >= CAST(GETDATE() AS date);
SELECT @abiertas = MIN(m.IDACCION) FROM MONITORACCIONES m WITH (NOLOCK)
LEFT JOIN ALMACENAMIENTOSUBICACIONES uo WITH (NOLOCK) ON uo.IDUBICACION = m.ORIGENIDUBICACION AND uo.IDALMACEN = m.ORIGENIDALMACEN
LEFT JOIN ALMACENAMIENTOSUBICACIONES ud WITH (NOLOCK) ON ud.IDUBICACION = m.DESTINOIDUBICACION AND ud.IDALMACEN = m.DESTINOIDALMACEN
WHERE m.TPTRSI IN ('DISP','ATEN','BLOQ') AND (uo.MASCARA LIKE $MZ OR ud.MASCARA LIKE $MZ);
SELECT COALESCE(CASE WHEN @abiertas < @hoy THEN @abiertas ELSE @hoy END, @abiertas, @hoy, (SELECT MAX(IDACCION) FROM MONITORACCIONES));
"@

# ZP: artículo asignado a cada ubicación de picking del MZ
$SQL_ZP = @"
SELECT u.MASCARA, z.IDARTICULO, ISNULL(g.DESCRIPCIONLARGA,''), z.UNIDADESMAXIMASPICKING, z.UNIDADESMINIMASPICKING
FROM ARTICULOSZONAPICKING z WITH (NOLOCK)
JOIN ALMACENAMIENTOSUBICACIONES u WITH (NOLOCK) ON u.IDUBICACION = z.IDUBICACION AND u.IDALMACEN = z.IDALMACEN
LEFT JOIN ARTICULOSGESTION g WITH (NOLOCK) ON g.IDARTICULO = z.IDARTICULO AND g.IDCOMPANIA = z.IDCOMPANIA
WHERE u.MASCARA LIKE $MZ
ORDER BY u.MASCARA, z.IDARTICULO
"@
# Picks de 90 días por artículo: [artículo, expediciones, líneas, unidades confirmadas]
$SQL_PK = @"
SELECT m.IDARTICULO, COUNT(DISTINCT m.IDEXPEDICION), COUNT(*), SUM(ISNULL(m.DESTINOUNIDADES, m.ORIGENUNIDADES))
FROM MONITORACCIONES m WITH (NOLOCK)
JOIN ALMACENAMIENTOSUBICACIONES u WITH (NOLOCK) ON u.IDUBICACION = m.ORIGENIDUBICACION AND u.IDALMACEN = m.ORIGENIDALMACEN
WHERE u.MASCARA LIKE $MZ AND m.TPTRAB = 'PICK' AND m.TPTRSI = 'TERM'
  AND m.FECHAFINALIZACION >= DATEADD(day, -90, CAST(GETDATE() AS date))
GROUP BY m.IDARTICULO
"@
# Nombres de usuarios (nunca se lee la columna de clave)
$SQL_USERS = "SELECT IDUSUARIO, NOMBRE, APELLIDO FROM USUARIOS WITH (NOLOCK)"

# ------------------------------------------------------------------ Base de datos
$script:cn = $null
function Get-Conn {
  if ($script:cn -and $script:cn.State -eq 'Open') { return $script:cn }
  if ($script:cn) { try { $script:cn.Dispose() } catch {} }
  $script:cn = New-Object System.Data.SqlClient.SqlConnection $ConnStr
  $script:cn.Open()
  return $script:cn
}
function Close-Conn { if ($script:cn) { try { $script:cn.Dispose() } catch {}; $script:cn = $null } }
function New-Cmd([string]$sql, [hashtable]$params) {
  $cmd = (Get-Conn).CreateCommand(); $cmd.CommandTimeout = 60; $cmd.CommandText = $sql
  if ($params) { foreach ($k in $params.Keys) { [void]$cmd.Parameters.AddWithValue('@' + $k, $params[$k]) } }
  return $cmd
}
function Get-Scalar([string]$sql, [hashtable]$params) { return (New-Cmd $sql $params).ExecuteScalar() }

# Convierte una fila a JSON. $types: una letra por columna (s = texto, n = número, d = fecha)
function Row-Json([object[]]$row, [string]$types) {
  $sb = New-Object System.Text.StringBuilder 160
  [void]$sb.Append('[')
  for ($i = 0; $i -lt $types.Length; $i++) {
    if ($i) { [void]$sb.Append(',') }
    $v = $row[$i]
    if ($v -is [DBNull] -or $null -eq $v) { [void]$sb.Append('null'); continue }
    switch ($types[$i]) {
      's' { [void]$sb.Append('"').Append([System.Web.HttpUtility]::JavaScriptStringEncode(([string]$v).Trim())).Append('"') }
      'n' { [void]$sb.Append(([double]$v).ToString('R', $IC)) }
      'd' { [void]$sb.Append('"').Append(([datetime]$v).ToString('yyyy-MM-ddTHH:mm:ss', $IC)).Append('"') }
    }
  }
  [void]$sb.Append(']')
  return $sb.ToString()
}
# Lee una consulta y devuelve una lista de [id, json, situación] (para acciones) o solo json (otras tablas)
function Read-Rows([string]$sql, [hashtable]$params, [string]$types, [switch]$Actions) {
  $out = New-Object System.Collections.Generic.List[object]
  $rd = (New-Cmd $sql $params).ExecuteReader()
  try {
    $vals = New-Object object[] $rd.FieldCount
    while ($rd.Read()) {
      [void]$rd.GetValues($vals)
      $j = Row-Json $vals $types
      if ($Actions) { $out.Add(@([long]$vals[0], $j, [string]$vals[2], [int]$vals[15])) } else { $out.Add($j) }
    }
  } finally { $rd.Close() }
  return ,$out
}
function Join-Json($list) { return '[' + [string]::Join(',', [string[]]$list.ToArray()) + ']' }

# ------------------------------------------------------------------ Envío
function Compress-Gzip([string]$text) {
  $raw = [Text.Encoding]::UTF8.GetBytes($text)
  $ms = New-Object IO.MemoryStream
  $gz = New-Object IO.Compression.GZipStream($ms, [IO.Compression.CompressionMode]::Compress)
  $gz.Write($raw, 0, $raw.Length); $gz.Close()
  return ,$ms.ToArray()
}
function Invoke-Post([string]$path, [string]$json) {
  $bytes = if ($json.Length -gt 20000) { Compress-Gzip $json } else { [Text.Encoding]::UTF8.GetBytes($json) }
  $req = [System.Net.HttpWebRequest]::Create($Server + $path)
  $req.Method = 'POST'; $req.Timeout = 60000; $req.ReadWriteTimeout = 60000; $req.KeepAlive = $true
  $req.ContentType = 'application/json'
  $req.Headers.Add('Authorization', 'Bearer ' + $Token)
  if ($json.Length -gt 20000) { $req.Headers.Add('Content-Encoding', 'gzip') }
  $req.ContentLength = $bytes.Length
  $s = $req.GetRequestStream(); $s.Write($bytes, 0, $bytes.Length); $s.Close()
  $resp = $req.GetResponse()
  try { $sr = New-Object IO.StreamReader($resp.GetResponseStream()); return ($sr.ReadToEnd() | ConvertFrom-Json) } finally { $resp.Close() }
}

# ------------------------------------------------------------------ Estado del agente
$script:rows   = New-Object 'System.Collections.Generic.Dictionary[long,string]'  # id -> json de lo que tiene el servidor
$script:cks    = New-Object 'System.Collections.Generic.Dictionary[long,int]'     # id -> huella de esa fila
$script:baseId = $null
$script:zpJson = $null
$script:hotFloor = $null
$script:lastFull = [datetime]::MinValue
$script:lastZp = [datetime]::MinValue
$script:lastFloor = [datetime]::MinValue
$script:needFull = $true
$script:tickStats = New-Object System.Collections.Generic.List[int]

function Send-Full {
  $t0 = Get-Date
  $floor = [long](Get-Scalar $SQL_FLOOR_FULL @{ days = $Days })
  $acts = Read-Rows $SQL_ROWS @{ floor = $floor } $ROW_TYPES -Actions
  $zp = Read-Rows $SQL_ZP $null 'sssnn'
  $pk = Read-Rows $SQL_PK $null 'snnn'
  $us = Read-Rows $SQL_USERS $null 'sss'
  $ms = [int]((Get-Date) - $t0).TotalMilliseconds
  $dbNow = [string](Get-Scalar $SQL_NOW $null)
  $dict = New-Object 'System.Collections.Generic.Dictionary[long,string]'
  $cks  = New-Object 'System.Collections.Generic.Dictionary[long,int]'
  $list = New-Object System.Collections.Generic.List[string]
  foreach ($a in $acts) { if ($a[2] -ne 'ANUL') { $dict[$a[0]] = $a[1]; $cks[$a[0]] = $a[3]; $list.Add($a[1]) } }
  $baseId = (Get-Date).ToString('yyyyMMddHHmmssfff', $IC)
  $zpJ = Join-Json $zp; $pkJ = Join-Json $pk; $usJ = Join-Json $us
  $json = '{"baseId":"' + $baseId + '","gen":"' + $dbNow + '","src":"' + $DbName + '","days":' + $Days +
          ',"zp":' + $zpJ + ',"pk":' + $pkJ + ',"users":' + $usJ + ',"rows":' + (Join-Json $list) + '}'
  Log ("Foto completa: WMS leído en $ms ms (acciones=" + $list.Count + " zp=" + $zp.Count + " pk=" + $pk.Count + " usuarios=" + $us.Count + ")")
  if ($OutFile) { [IO.File]::WriteAllText($OutFile, $json, (New-Object Text.UTF8Encoding($false))); Log "Guardada en $OutFile" }
  if (-not $DryRun) {
    $r = Invoke-Post '/api/full' $json
    if (-not $r.ok) { throw "El servidor rechazó la foto completa" }
    Log ("Foto completa enviada (" + [math]::Round($json.Length / 1KB) + " KB sin comprimir).")
  }
  $script:rows = $dict; $script:cks = $cks; $script:baseId = $baseId; $script:zpJson = $zpJ; $script:pkJson = $pkJ; $script:usJson = $usJ
  $script:lastFull = Get-Date; $script:lastZp = Get-Date; $script:needFull = $false
  $script:lastFloor = [datetime]::MinValue
}

# Cada segundo revisa lo caliente (hoy y abiertas). Con -Reconcile revisa los 31 días completos comparando huellas:
# corrige cualquier fila vieja que haya cambiado, quita las que salieron de la ventana y refresca picks 90 días y usuarios.
function Send-Tick([switch]$Reconcile) {
  $now = Get-Date
  if (($now - $script:lastFloor).TotalSeconds -ge 30 -or $null -eq $script:hotFloor) {
    $script:hotFloor = [long](Get-Scalar $SQL_FLOOR_HOT $null); $script:lastFloor = $now
  }
  $floor = if ($Reconcile) { [long](Get-Scalar $SQL_FLOOR_FULL @{ days = $Days }) } else { $script:hotFloor }
  $seen = if ($Reconcile) { New-Object 'System.Collections.Generic.HashSet[long]' } else { $null }
  $dbNow = [string](Get-Scalar $SQL_NOW $null)
  # 1) Huellas de lo caliente: solo 3 columnas por fila
  $up = New-Object System.Collections.Generic.List[string]
  $rm = New-Object System.Collections.Generic.List[string]
  $pendingUp = @{}; $pendingRm = @{}; $pendingCks = @{}
  $changed = New-Object System.Collections.Generic.List[long]
  $rd = (New-Cmd $SQL_HOT @{ floor = $floor }).ExecuteReader()
  try {
    while ($rd.Read()) {
      $id = $rd.GetInt64(0); $st = if ($rd.IsDBNull(1)) { '' } else { $rd.GetString(1).Trim() }; $ck = $rd.GetInt32(2)
      if ($seen) { [void]$seen.Add($id) }
      if ($st -eq 'ANUL') { if ($script:rows.ContainsKey($id)) { $rm.Add([string]$id); $pendingRm[$id] = 1 } }
      else { $old = 0; if (-not $script:cks.TryGetValue($id, [ref]$old) -or $old -ne $ck) { $changed.Add($id) } }
    }
  } finally { $rd.Close() }
  # 2) Filas completas solo de las que cambiaron (por lotes)
  for ($i = 0; $i -lt $changed.Count; $i += 500) {
    $ids = [string]::Join(',', ($changed.GetRange($i, [math]::Min(500, $changed.Count - $i)).ToArray() | ForEach-Object { [string]$_ }))
    $acts = Read-Rows "$SELECT_ROWS WHERE m.IDACCION IN ($ids) AND $WHERE_MZ" $null $ROW_TYPES -Actions
    foreach ($a in $acts) {
      if ($a[2] -eq 'ANUL') { if ($script:rows.ContainsKey($a[0])) { $rm.Add([string]$a[0]); $pendingRm[$a[0]] = 1 } }
      else { $up.Add($a[1]); $pendingUp[$a[0]] = $a[1]; $pendingCks[$a[0]] = $a[3] }
    }
  }
  $extra = ''; $newZp = $null; $pkJ = $null; $usJ = $null
  if ($Reconcile) {
    # Filas que el servidor tiene pero ya no están en la ventana de días (o se borraron): quitarlas
    foreach ($k in @($script:rows.Keys)) { if (-not $seen.Contains($k) -and -not $pendingRm.ContainsKey($k)) { $rm.Add([string]$k); $pendingRm[$k] = 1 } }
    $pkJ = Join-Json (Read-Rows $SQL_PK $null 'snnn'); if ($pkJ -ne $script:pkJson) { $extra += ',"pk":' + $pkJ }
    $usJ = Join-Json (Read-Rows $SQL_USERS $null 'sss'); if ($usJ -ne $script:usJson) { $extra += ',"users":' + $usJ }
  }
  $zpPart = $extra
  if (($now - $script:lastZp).TotalSeconds -ge $ZpSec) {
    $script:lastZp = $now
    $zj = Join-Json (Read-Rows $SQL_ZP $null 'sssnn')
    if ($zj -ne $script:zpJson) { $zpPart += ',"zp":' + $zj; $newZp = $zj; Log 'La ZP cambió en el WMS.' }
  }
  $json = '{"baseId":"' + $script:baseId + '","gen":"' + $dbNow + '","up":' + (Join-Json $up) + ',"rm":[' + [string]::Join(',', [string[]]$rm.ToArray()) + ']' + $zpPart + '}'
  if ($DryRun) { return }
  $r = Invoke-Post '/api/delta' $json
  if ($r.need -eq 'full') { Log 'El servidor pidió una foto completa (se reinició o cambió de versión).'; $script:needFull = $true; return }
  # Confirmado por el servidor: actualizar lo que sabemos que tiene
  foreach ($k in $pendingUp.Keys) { $script:rows[$k] = $pendingUp[$k]; $script:cks[$k] = $pendingCks[$k] }
  foreach ($k in $pendingRm.Keys) { [void]$script:rows.Remove($k); [void]$script:cks.Remove($k) }
  $script:tickStats.Add([int]((Get-Date) - $now).TotalMilliseconds)
  if ($script:tickStats.Count -ge 60) { $s = ($script:tickStats | Measure-Object -Average -Maximum); Log ("Ritmo: 60 lecturas, promedio " + [int]$s.Average + " ms, máximo " + $s.Maximum + " ms por lectura."); $script:tickStats.Clear() }
  if ($newZp) { $script:zpJson = $newZp }
  if ($Reconcile) {
    $script:pkJson = $pkJ; $script:usJson = $usJ; $script:lastFull = Get-Date
    Log ("Conciliación de $Days días en " + [int]((Get-Date) - $now).TotalMilliseconds + " ms: " + $up.Count + " filas corregidas, " + $rm.Count + " quitadas.")
  } elseif ($up.Count -or $rm.Count) { Log ("Cambios enviados: " + $up.Count + " acciones nuevas o modificadas, " + $rm.Count + " quitadas/anuladas.") }
}

# ------------------------------------------------------------------ Ciclo
Log "Agente Mezzanine MZ v2: $DbHost/$DbName -> $(if($DryRun){'(sin enviar)'}else{$Server}); cambios cada $TickMs ms, ZP cada $ZpSec s, foto completa cada $FullSec s, $Days días."
$sw = New-Object System.Diagnostics.Stopwatch
$fallos = 0
while ($true) {
  $sw.Restart()
  try {
    if ($script:needFull) { Send-Full }
    elseif (-not $Once) { Send-Tick -Reconcile:(((Get-Date) - $script:lastFull).TotalSeconds -ge $FullSec) }
    if ($fallos) { Log "Conexión recuperada después de $fallos intentos fallidos."; $fallos = 0 }
  } catch {
    $fallos++
    if ($fallos -le 3 -or $fallos % 60 -eq 0) { Log ("ERROR ($fallos): " + $_.Exception.Message) }
    Close-Conn
    if ($Once) { exit 1 }
    Start-Sleep -Milliseconds ([math]::Min(10000, 1000 * $fallos))   # espera creciente si la red o la base no responden
    continue
  }
  if ($Once) { break }
  $rest = $TickMs - [int]$sw.ElapsedMilliseconds
  if ($rest -gt 0) { Start-Sleep -Milliseconds $rest }
}
