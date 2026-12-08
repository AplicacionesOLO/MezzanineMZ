# Mezzanine MZ – modelo 3D con datos en vivo del WMS

Modelo 3D del Mezzanine MZ de OLO. La ZP, los picks de 90 días, los usuarios y las acciones de picking
se leen directamente del WMS (eFlow, SQL Server `EFLOW_OLO`); ya no se cargan archivos de Excel.

## Arquitectura

```
 Red de OLO                                   Render (internet)                Navegador
┌──────────────────────────┐   HTTPS POST   ┌───────────────────────┐  SSE   ┌──────────────┐
│ SQL Server 10.17.224.20  │◀── agent/ ────▶│ server.js (Node)      │──────▶│ index.html   │
│ EFLOW_OLO (solo lectura) │ sync-agent.ps1 │ /api/full  /api/delta  │ fetch │ (modelo 3D)  │
└──────────────────────────┘  cada 1 s       │ /api/snapshot /stream │◀──────│              │
                                             └───────────────────────┘        └──────────────┘
```

El SQL Server está en una IP privada, así que Render no puede conectarse a él. El **agente** corre en una máquina
dentro de la red y **cada segundo** lee las acciones del mezzanine de hoy y las abiertas (DISP/ATEN/BLOQ). Para no cargar la base,
primero compara una huella (`BINARY_CHECKSUM`) de cada fila (~70 ms) y solo pide completas las que cambiaron; envía únicamente esas diferencias.
Cada 30 s revisa la ZP y cada 10 min concilia los 31 días completos (picks de 90 días y usuarios incluidos). El servidor reenvía cada cambio
al instante por SSE. La hora de lectura es la del servidor SQL. Si el agente deja de reportar más de 10 s, la página muestra un aviso rojo.

**Acciones incluidas:** todos los tipos de trabajo que tocan una ubicación del MZ (origen o destino: PICK, UBCO, EXES, REPI…) y todas las
situaciones salvo ANUL. El simulador y la animación usan PICK/EXES finalizadas (TERM/PROB) con las **unidades confirmadas** (`DESTINOUNIDADES`);
el panel *Trabajo en el mezzanine* muestra además lo que está en curso (ATEN) y pendiente (DISP).

## Datos que se leen (tablas de `EFLOW_OLO`)

| Dato en la página | Antes (Excel) | Ahora (WMS) |
|---|---|---|
| ZP: artículo por ubicación, máx./mín. | `ZP_MZ_*.xlsx` | `ARTICULOSZONAPICKING` + `ALMACENAMIENTOSUBICACIONES.MASCARA` + `ARTICULOSGESTION.DESCRIPCIONLARGA` |
| Acciones de trabajo del MZ (panel en vivo, simulador, animación, mapa de calor) | `Acciones_*_MZ.xlsx` / carpeta de Drive | `MONITORACCIONES` (origen o destino en el MZ, todos los tipos y situaciones salvo ANUL, últimos `MZ_DAYS` días + abiertas) |
| Expediciones 90 días y clase ABC | incluido en la página | `MONITORACCIONES` (PICK TERM, 90 días); A ≤ 50 % acumulado, B ≤ 80 %, C resto |
| Nombres de usuarios | incluido en la página | `USUARIOS` (solo id, nombre y apellido) |

Las ubicaciones se filtran por `MASCARA` con formato `MZxx-C000-N00-0` (MZ01 a MZ12, toda la zona ZP25) (MZ06 usa el prefijo interno `50MZ06`).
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
