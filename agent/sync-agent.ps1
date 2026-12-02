<#
  Agente de sincronización Mezzanine MZ  (WMS eFlow / SQL Server  ->  Render)

  Corre DENTRO de la red de OLO (donde se alcanza el SQL Server 10.17.224.20),
  consulta el WMS en modo solo lectura y envía la foto al servidor en Render.
  No necesita instalar nada: usa System.Data.SqlClient de Windows / .NET.

  Uso:
    powershell -ExecutionPolicy Bypass -File sync-agent.ps1            # ciclo continuo
    powershell -ExecutionPolicy Bypass -File sync-agent.ps1 -Once      # una sola vuelta
    powershell -ExecutionPolicy Bypass -File sync-agent.ps1 -Once -DryRun -OutFile foto.json   # probar sin enviar

  Configuración (archivo .env, por defecto el de la carpeta padre):
    PRAC_PROD_CR_HOST, EPRAC_PROD_CR_USER, EPRAC_PROD_CR_PASS   conexión al WMS
    MZ_SERVER_URL    p. ej. https://mezzaninemz.onrender.com
    MZ_INGEST_TOKEN  el mismo valor que INGEST_TOKEN en Render
    MZ_DB            base de datos (por defecto EFLOW_OLO)
    MZ_INTERVAL_SEC  segundos entre consultas (por defecto 60)
    MZ_DAYS          días de acciones que se envían (por defecto 31)
#>
param(
  [string]$EnvFile = (Join-Path (Split-Path -Parent $PSScriptRoot) '.env'),
  [switch]$Once,
  [switch]$DryRun,
  [string]$OutFile
)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Add-Type -AssemblyName System.Web
$IC = [Globalization.CultureInfo]::InvariantCulture

function Read-EnvFile([string]$file) {
  $h = @{}
  if (Test-Path $file) {
    Get-Content $file | ForEach-Object { if ($_ -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$') { $h[$matches[1]] = $matches[2].Trim('"') } }
  }
  # Las variables de entorno del sistema tienen prioridad
  foreach ($k in 'PRAC_PROD_CR_HOST','EPRAC_PROD_CR_USER','EPRAC_PROD_CR_PASS','MZ_SERVER_URL','MZ_INGEST_TOKEN','MZ_DB','MZ_INTERVAL_SEC','MZ_DAYS') {
    $v = [Environment]::GetEnvironmentVariable($k); if ($v) { $h[$k] = $v }
  }
  return $h
}
$cfg = Read-EnvFile $EnvFile
function Get-Cfg($k, $def) { if ($cfg.ContainsKey($k) -and $cfg[$k]) { $cfg[$k] } else { $def } }

$DbHost   = Get-Cfg 'PRAC_PROD_CR_HOST' $null
$DbUser   = Get-Cfg 'EPRAC_PROD_CR_USER' $null
$DbPass   = Get-Cfg 'EPRAC_PROD_CR_PASS' $null
$DbName   = Get-Cfg 'MZ_DB' 'EFLOW_OLO'
$Server   = (Get-Cfg 'MZ_SERVER_URL' '').TrimEnd('/')
$Token    = Get-Cfg 'MZ_INGEST_TOKEN' ''
$Interval = [int](Get-Cfg 'MZ_INTERVAL_SEC' 60)
$Days     = [int](Get-Cfg 'MZ_DAYS' 31)
if (-not $DbHost -or -not $DbUser -or -not $DbPass) { throw "Faltan PRAC_PROD_CR_HOST / EPRAC_PROD_CR_USER / EPRAC_PROD_CR_PASS en $EnvFile" }
if (-not $DryRun -and (-not $Server -or -not $Token)) { throw "Faltan MZ_SERVER_URL / MZ_INGEST_TOKEN en $EnvFile (o use -DryRun)" }

$ConnStr = "Server=$DbHost,1433;Database=$DbName;User ID=$DbUser;Password=$DbPass;Connection Timeout=15;ApplicationIntent=ReadOnly;Application Name=MezzanineMZ-sync"

function Log($m) { Write-Host ('[' + (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + '] ' + $m) }

# ------------------------------------------------------------------ Consultas (solo lectura)
# Ubicaciones del mezzanine: MASCARA con formato MZ01-C001-N01-1 (MZ06 usa el prefijo interno 50MZ06, por eso se filtra por MASCARA)
$MZ_MASK = "u.MASCARA LIKE 'MZ0[1-9]-C[0-9][0-9][0-9]-N[0-9][0-9]-[0-9]'"

# ZP: artículo asignado a cada ubicación de picking (reemplaza el Excel ZP_MZ)
$SQL_ZP = @"
SELECT u.MASCARA AS loc, z.IDARTICULO AS id, ISNULL(g.DESCRIPCIONLARGA,'') AS d,
       z.UNIDADESMAXIMASPICKING AS mx, z.UNIDADESMINIMASPICKING AS mn
FROM ARTICULOSZONAPICKING z WITH (NOLOCK)
JOIN ALMACENAMIENTOSUBICACIONES u WITH (NOLOCK) ON u.IDUBICACION = z.IDUBICACION AND u.IDALMACEN = z.IDALMACEN
LEFT JOIN ARTICULOSGESTION g WITH (NOLOCK) ON g.IDARTICULO = z.IDARTICULO AND g.IDCOMPANIA = z.IDCOMPANIA
WHERE $MZ_MASK
ORDER BY u.MASCARA, z.IDARTICULO
"@

# Picks de 90 días por artículo (clase ABC y expediciones)
$SQL_PK = @"
SELECT m.IDARTICULO AS id, COUNT(DISTINCT m.IDEXPEDICION) AS e, COUNT(*) AS l, SUM(m.ORIGENUNIDADES) AS q
FROM MONITORACCIONES m WITH (NOLOCK)
JOIN ALMACENAMIENTOSUBICACIONES u WITH (NOLOCK) ON u.IDUBICACION = m.ORIGENIDUBICACION AND u.IDALMACEN = m.ORIGENIDALMACEN
WHERE $MZ_MASK AND m.TPTRAB = 'PICK' AND m.TPTRSI = 'TERM'
  AND m.FECHAFINALIZACION >= DATEADD(day, -90, CAST(GETDATE() AS date))
GROUP BY m.IDARTICULO
"@

# Acciones de picking TERM/PROB del periodo (reemplaza el Excel Acciones_*_MZ)
$SQL_ACC = @"
SELECT m.IDACCION AS a, m.IDCONFIRMACION AS c, m.IDUSUARIO AS u, m.FECHAATENCION AS ta, m.FECHAFINALIZACION AS tf,
       u.MASCARA AS loc, m.IDARTICULO AS art, m.ORIGENUNIDADES AS q, m.TPTRSI AS st, m.IDEXPEDICION AS ex
FROM MONITORACCIONES m WITH (NOLOCK)
JOIN ALMACENAMIENTOSUBICACIONES u WITH (NOLOCK) ON u.IDUBICACION = m.ORIGENIDUBICACION AND u.IDALMACEN = m.ORIGENIDALMACEN
WHERE $MZ_MASK AND m.TPTRAB = 'PICK' AND m.TPTRSI IN ('TERM','PROB')
  AND m.FECHAATENCION IS NOT NULL
  AND m.FECHAATENCION >= DATEADD(day, -@days, CAST(GETDATE() AS date))
ORDER BY m.FECHAATENCION, m.IDACCION
"@

# Nombres de usuarios (nunca se lee la columna de clave)
$SQL_USERS = "SELECT IDUSUARIO AS id, NOMBRE AS n, APELLIDO AS a FROM USUARIOS WITH (NOLOCK)"

function Invoke-Query([System.Data.SqlClient.SqlConnection]$cn, [string]$sql, [hashtable]$params) {
  $cmd = $cn.CreateCommand(); $cmd.CommandTimeout = 120; $cmd.CommandText = $sql
  if ($params) { foreach ($k in $params.Keys) { [void]$cmd.Parameters.AddWithValue('@' + $k, $params[$k]) } }
  $dt = New-Object System.Data.DataTable
  $rd = $cmd.ExecuteReader(); try { $dt.Load($rd) } finally { $rd.Close() }
  return ,$dt
}

# ------------------------------------------------------------------ JSON compacto
# Convierte la tabla a un arreglo JSON de filas. $types: una letra por columna (s = texto, n = número, d = fecha)
function Rows-ToJson([System.Data.DataTable]$dt, [string]$types) {
  $sb = New-Object System.Text.StringBuilder ($dt.Rows.Count * 64)
  $nc = $types.Length
  [void]$sb.Append('[')
  for ($ri = 0; $ri -lt $dt.Rows.Count; $ri++) {
    if ($ri) { [void]$sb.Append(',') }
    [void]$sb.Append('[')
    $row = $dt.Rows[$ri].ItemArray
    for ($i = 0; $i -lt $nc; $i++) {
      if ($i) { [void]$sb.Append(',') }
      $v = $row[$i]
      if ($v -is [DBNull]) { [void]$sb.Append('null'); continue }
      switch ($types[$i]) {
        's' { [void]$sb.Append('"').Append([System.Web.HttpUtility]::JavaScriptStringEncode(([string]$v).Trim())).Append('"') }
        'n' { [void]$sb.Append(([double]$v).ToString('R', $IC)) }
        'd' { [void]$sb.Append('"').Append(([datetime]$v).ToString('yyyy-MM-ddTHH:mm:ss', $IC)).Append('"') }
      }
    }
    [void]$sb.Append(']')
  }
  [void]$sb.Append(']')
  return $sb.ToString()
}

function Get-Snapshot {
  $cn = New-Object System.Data.SqlClient.SqlConnection $ConnStr
  $cn.Open()
  try {
    $t0 = Get-Date
    $zp    = Invoke-Query $cn $SQL_ZP
    $pk    = Invoke-Query $cn $SQL_PK
    $acc   = Invoke-Query $cn $SQL_ACC @{ days = $Days }
    $users = Invoke-Query $cn $SQL_USERS
    $ms = [int]((Get-Date) - $t0).TotalMilliseconds
  } finally { $cn.Close() }

  $body = '"days":' + $Days +
    ',"zp":'    + (Rows-ToJson $zp    'sssnn') +       # [ubicación, artículo, descripción, máx, mín]
    ',"pk":'    + (Rows-ToJson $pk    'snnn') +        # [artículo, expediciones, líneas, unidades]
    ',"users":' + (Rows-ToJson $users 'sss') +         # [id, nombre, apellido]
    ',"acc":'   + (Rows-ToJson $acc   'sssddssnss')    # [acción, confirmación, usuario, atención, finalización, ubicación, artículo, cantidad, situación, expedición]
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $hash = -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($body)) | ForEach-Object { $_.ToString('x2') })
  $now = (Get-Date).ToString('yyyy-MM-ddTHH:mm:ss', $IC)
  $json = '{"v":"' + $now + '","gen":"' + $now + '","src":"' + $DbName + '","hash":"' + $hash + '",' + $body + '}'
  return [pscustomobject]@{ json = $json; hash = $hash; ms = $ms; n = "zp=$($zp.Rows.Count) pk=$($pk.Rows.Count) users=$($users.Rows.Count) acc=$($acc.Rows.Count)" }
}

# ------------------------------------------------------------------ Envío
function Invoke-Post([string]$url, [byte[]]$bytes, [bool]$gzip) {
  $req = [System.Net.HttpWebRequest]::Create($url)
  $req.Method = 'POST'; $req.Timeout = 120000; $req.ReadWriteTimeout = 120000
  $req.ContentType = 'application/json'
  $req.Headers.Add('Authorization', 'Bearer ' + $Token)
  if ($gzip) { $req.Headers.Add('Content-Encoding', 'gzip') }
  $req.ContentLength = $bytes.Length
  $s = $req.GetRequestStream(); $s.Write($bytes, 0, $bytes.Length); $s.Close()
  $resp = $req.GetResponse()
  try { $sr = New-Object IO.StreamReader($resp.GetResponseStream()); return ($sr.ReadToEnd() | ConvertFrom-Json) } finally { $resp.Close() }
}
function Compress-Gzip([string]$text) {
  $raw = [Text.Encoding]::UTF8.GetBytes($text)
  $ms = New-Object IO.MemoryStream
  $gz = New-Object IO.Compression.GZipStream($ms, [IO.Compression.CompressionMode]::Compress)
  $gz.Write($raw, 0, $raw.Length); $gz.Close()
  return ,$ms.ToArray()
}

function Invoke-Cycle {
  $snap = Get-Snapshot
  Log ("WMS leído en " + $snap.ms + " ms (" + $snap.n + ")")
  if ($OutFile) { [IO.File]::WriteAllText($OutFile, $snap.json, (New-Object Text.UTF8Encoding($false))); Log "Foto guardada en $OutFile" }
  if ($DryRun) { return }
  # Pregunta primero si el servidor ya tiene esta misma foto (ahorra subir varios MB sin cambios)
  $need = (Invoke-Post ($Server + '/api/ping') ([Text.Encoding]::UTF8.GetBytes('{"hash":"' + $snap.hash + '"}')) $false).need
  if (-not $need) { Log 'Sin cambios; servidor al día.'; return }
  $gz = Compress-Gzip $snap.json
  $r = Invoke-Post ($Server + '/api/ingest') $gz $true
  Log ("Foto enviada (" + [math]::Round($gz.Length / 1KB) + " KB comprimidos). ok=" + $r.ok)
}

Log "Agente Mezzanine MZ: $DbHost/$DbName -> $(if($DryRun){'(sin enviar)'}else{$Server}) cada $Interval s, $Days días de acciones."
do {
  try { Invoke-Cycle }
  catch { Log ("ERROR: " + $_.Exception.Message) ; if ($Once) { exit 1 } }
  if (-not $Once) { Start-Sleep -Seconds $Interval }
} while (-not $Once)
