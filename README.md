# Mezzanine MZ – modelo 3D

Página web autocontenida (`index.html`) con el modelo 3D del Mezzanine MZ de OLO.

## Cómo abrirla
- Local: abrir `index.html` en el navegador.
- En línea: activar GitHub Pages (Settings → Pages → rama `main`, carpeta `/root`).

## Dependencias (CDN)
- three.js r128 + OrbitControls
- SheetJS (xlsx) 0.18.5

## Funciones que solo operan dentro de claude.ai
La página usa capacidades del runtime de artefactos de Claude (`window.claude.use`):
`db` (datos guardados/compartidos), `mcp` (conexión a Google Drive) y `downloads`.
Fuera de claude.ai esas funciones quedan inactivas; el resto del modelo funciona normal.
