# PK Duel · prototipo de la fase 0

Penaltis 1v1 en el navegador. Las partidas en vivo son siempre contra personas reales.
También hay un modo **entrenamiento contra la máquina**, que se anuncia siempre como tal y no cuenta en estadísticas ni clasificaciones.

En producción: https://pk-duel.vercel.app (se publica sola con cada push a `main`).

## Arquitectura
- `public/`: el juego (HTML + canvas, sin dependencias). Se publica tal cual en Vercel (`vercel.json` → `outputDirectory: public`).
- `public/config.js`: URL de Supabase y clave *anon* (pública por diseño; los datos están protegidos por RLS).
- `supabase/schema.sql`: todo el backend. Tablas con RLS sin políticas y funciones RPC `security definer`, que son lo único que puede llamar el navegador.
  El servidor resuelve cada penalti; nadie ve la elección del rival antes de tiempo. Los clientes consultan el estado cada 350 ms en partida.
- `local-ws/`: primera versión con Node + WebSockets, útil para jugar en local sin Supabase (`cd local-ws && npm install && npm start`, y `npm test`).

## Qué incluye
- Creador de personaje (uno por navegador, editable).
- Emparejamiento mundial, por país o por idioma. Si el filtro no encuentra rival, se amplía solo (10 s a idioma, 20 s a mundial).
- Retos por enlace (con botón de WhatsApp), revancha, reconexión tras recargar y victoria por abandono.
- 5 penaltis por cabeza + muerte súbita; tirador elige punto y potencia, portero elige dónde lanzarse.
- Entrenamiento contra la máquina, jugado entero en el navegador con las mismas reglas.
- Valoración de 1 a 5 y comentario tras cada partida en vivo.

## Métricas
Llamada RPC `stats` (o en el panel de Supabase: `select stats();`): jugadores conectados, partidas, espera mediana y p90, tasa de revancha, retos, diversión media y comentarios.

## Cambiar el backend
Aplicar `supabase/schema.sql` como migración en el proyecto de Supabase. Es idempotente (`create … if not exists` / `create or replace`).
