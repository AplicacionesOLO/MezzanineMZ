# Mezzanine MZ – modelo 3D con datos en vivo del WMS

Modelo 3D del Mezzanine MZ de OLO. La ZP, los picks de 90 días, los usuarios y las acciones de picking
se leen directamente del WMS (eFlow, SQL Server `EFLOW_OLO`); ya no se cargan archivos de Excel.

## Arquitectura

```
 Red de OLO                                   Render (internet)                Navegador
┌──────────────────────────┐   HTTPS POST   ┌───────────────────────┐  SSE   ┌──────────────┐
│ SQL Server 10.17.224.20  │◀── agent/ ────▶│ server.js (Node)      │──────▶│ index.html   │
│ EFLOW_OLO (solo lectura) │ sync-agent.ps1 │ /api/ingest  /api/ping │ fetch │ (modelo 3D)  │
└──────────────────────────┘  cada 60 s      │ /api/snapshot /stream │◀──────│              │
                                             └───────────────────────┘        └──────────────┘
```

El SQL Server está en una IP privada, así que Render no puede conectarse a él. El **agente** corre en una máquina
dentro de la red, consulta el WMS cada 60 s y envía la foto (≈600 KB comprimidos) solo cuando cambió.
El servidor avisa a las páginas abiertas por SSE y estas se actualizan solas.

## Datos que se leen (tablas de `EFLOW_OLO`)

| Dato en la página | Antes (Excel) | Ahora (WMS) |
|---|---|---|
| ZP: artículo por ubicación, máx./mín. | `ZP_MZ_*.xlsx` | `ARTICULOSZONAPICKING` + `ALMACENAMIENTOSUBICACIONES.MASCARA` + `ARTICULOSGESTION.DESCRIPCIONLARGA` |
| Acciones de picking (simulador, animación, mapa de calor) | `Acciones_*_MZ.xlsx` / carpeta de Drive | `MONITORACCIONES` (`TPTRAB='PICK'`, `TPTRSI` TERM/PROB, últimos `MZ_DAYS` días) |
| Expediciones 90 días y clase ABC | incluido en la página | `MONITORACCIONES` (PICK TERM, 90 días); A ≤ 50 % acumulado, B ≤ 80 %, C resto |
| Nombres de usuarios | incluido en la página | `USUARIOS` (solo id, nombre y apellido) |

Las ubicaciones se filtran por `MASCARA` con formato `MZ0x-C000-N00-0` (MZ06 usa el prefijo interno `50MZ06`).
Las secuencias de picking (actual / propuesta) siguen cargándose desde archivo en *Simulación*, porque no existen en el WMS.

## Despliegue

### 1. Servicio en Render
Crear un **Web Service** (no Static Site) desde este repositorio, o usar `render.yaml` como Blueprint:
- Start command: `node server.js` · Health check: `/healthz`
- Variables: `INGEST_TOKEN` (secreto largo), opcionales `APP_USER` / `APP_PASS` para pedir usuario y clave al abrir la página.

### 2. Agente dentro de la red
En una máquina Windows que quede encendida y llegue al SQL Server (puerto 1433):
1. Copiar la carpeta `agent/` y un `.env` (ver `.env.example`) en la carpeta padre de `agent/`.
2. Probar: `powershell -ExecutionPolicy Bypass -File agent\sync-agent.ps1 -Once`
3. Dejarlo corriendo como tarea programada (como administrador): `powershell -ExecutionPolicy Bypass -File agent\instalar-tarea.ps1`

El agente no instala nada (usa `System.Data.SqlClient` de Windows) y abre la conexión con `ApplicationIntent=ReadOnly`.

## Desarrollo local
```
set INGEST_TOKEN=prueba && node server.js          # http://localhost:10000
set MZ_SERVER_URL=http://localhost:10000 && set MZ_INGEST_TOKEN=prueba && powershell -File agent\sync-agent.ps1 -Once
```
