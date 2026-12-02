<#
  Registra el agente de sincronización como tarea programada de Windows:
  arranca al iniciar el equipo, corre en segundo plano y se reinicia si falla.
  Ejecutar en PowerShell como administrador, en la máquina que queda encendida dentro de la red de OLO:

    powershell -ExecutionPolicy Bypass -File agent\instalar-tarea.ps1
    powershell -ExecutionPolicy Bypass -File agent\instalar-tarea.ps1 -Quitar
#>
param([switch]$Quitar, [string]$Nombre = 'MezzanineMZ-Sync')
$ErrorActionPreference = 'Stop'
if ($Quitar) { Unregister-ScheduledTask -TaskName $Nombre -Confirm:$false; "Tarea $Nombre eliminada."; return }

$script = Join-Path $PSScriptRoot 'sync-agent.ps1'
$log    = Join-Path $PSScriptRoot 'sync-agent.log'
$arg    = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command `"& '$script' *>> '$log'`""
$action   = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg -WorkingDirectory $PSScriptRoot
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -DontStopIfGoingOnBatteries -AllowStartIfOnBatteries
$esAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($esAdmin) {
  # Como servicio del sistema: corre al encender el equipo, aunque nadie inicie sesión
  $trigger   = New-ScheduledTaskTrigger -AtStartup
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
} else {
  # Sin permisos de administrador: corre con el usuario actual al iniciar sesión
  $yo = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  $trigger   = New-ScheduledTaskTrigger -AtLogOn -User $yo
  $principal = New-ScheduledTaskPrincipal -UserId $yo -LogonType Interactive -RunLevel Limited
  "Sin permisos de administrador: la tarea correrá con $yo mientras tenga la sesión iniciada."
}
Register-ScheduledTask -TaskName $Nombre -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $Nombre
"Tarea $Nombre registrada y en marcha. Registro: $log"
