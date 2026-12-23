<!-- i18n: source=docs/operations.md source-hash=7474b18e29979ff974be5f05bafa035618ce223a status=current -->
# Operación de AI Prism

[English](../operations.md) · [Português (Brasil)](../pt-BR/operations.md) · **Español**

> Esta traducción fue hecha con ayuda de IA y espera revisión nativa. En caso de duda, la [versión en inglés](../operations.md) es la referencia.

Este documento cubre lo necesario para mantener una instalación de AI Prism en
funcionamiento: cómo saber si está sana, dónde están los logs, qué monitorear, los SLO
propuestos y el runbook de despliegue, rollback y diagnóstico.

Los nombres de recursos son los de `databricks.yml` (app `ai-prism`, Lakebase `ai-prism`,
warehouse `ai-prism`, job `ai-prism-auto-config`). Los comandos usan `<PROFILE>` para el
profile de la CLI del workspace de destino; nada de esto depende de un host fijo.

- Modelo de amenazas y controles: [security-threat-model.md](../security-threat-model.md)
- Rendimiento y carga: [performance.md](../performance.md)
- Gobernanza de varias instalaciones: [fleet-governance.md](../fleet-governance.md)

---

## 1. Salud

`GET /api/health` indica si este proceso y su base de datos responden:

| Respuesta | Cuerpo | Cuándo |
|---|---|---|
| `200` | `{"status":"ok","db":"ok","version":"2.0.0","commit":null,"uptime_s":123}` | El `SELECT 1` en Lakebase respondió en 2 s o menos |
| `503` | `{"status":"degraded"}` | La consulta falló o no respondió en 2 s; el motivo está en el log (`health: database check failed: …`) |

```bash
# como lo hace el smoke: un token OAuth de usuario para la URL de la app
curl -sS -i -H "Authorization: Bearer $DATABRICKS_TOKEN" -H "x-request-id: probe-1" <APP_URL>/api/health
```

- Está detrás de la misma autenticación que toda ruta `/api` (el proxy de Apps aporta la
  identidad) y consulta con la identidad de quien llama, por el pool compartido, como cualquier
  otra consulta.
- Nunca retiene una conexión: el propio Postgres aborta la consulta a los 2 s (`SET LOCAL
  statement_timeout`, así la conexión del pool vuelve libre y sin ninguna configuración), la respuesta sale a los 2 s
  haga lo que haga el pool, y como máximo una verificación corre a la vez por proceso (los probes
  que llegan mientras tanto esperan la misma verificación).
- `version` se graba en el bundle del servidor en el build (vale aun sin `package.json` junto a
  `server-dist/`); la app también la registra en el log al arrancar (`AI Prism version <x.y.z>`).
- `commit` viene de la variable de entorno `AI_PRISM_COMMIT` cuando el despliegue la define; si
  no, es `null`.
- El `GET /health` propio de AppKit (sin `/api`) solo indica que el proceso está activo; también
  lleva `x-request-id`.
- Un probe sano no se escribe en el log; un 503 sí.

Otras señales:

| Señal | Cómo | Qué prueba | Qué no prueba |
|---|---|---|---|
| SPA | `GET <APP_URL>/` sin redirect | Proceso activo y `client/dist` presente | Base de datos, gateway |
| Identidad | `GET <APP_URL>/api/me` autenticado | Proceso, proxy y token aceptados | Base de datos: `/api/me` degrada a "no admin" cuando la base de datos falla |
| Persistencia | `npm run smoke` (paso "persistencia") | Escritura y lectura en Lakebase | Latencia real bajo carga |

El smoke completo (`npm run smoke`, con `APP_URL` y `DATABRICKS_TOKEN`) es la prueba de
salud que importa después de un despliegue. Crea una sesión de prueba, ejecuta un turno
real, lee los mensajes de vuelta, genera un documento y borra la sesión. Consulta
[§6.1](#61-despliegue) para el orden.

---

## 2. Logs

```bash
# últimas líneas de la app
databricks apps logs ai-prism -p <PROFILE>

# el comando también acepta --help para ver los filtros; revisa la versión de la CLI instalada
databricks apps logs --help
```

Cada línea del servidor es un objeto JSON con exactamente estos campos (`null` cuando el campo
no aplica):

| Campo | Contenido |
|---|---|
| `ts` | Marca de tiempo ISO-8601 |
| `level` | `debug`, `info`, `warn` o `error` (`warn` y `error` van a stderr) |
| `request_id` | El id de la solicitud, también devuelto en la cabecera de respuesta `x-request-id`. Un `x-request-id` entrante (letras, dígitos, `.`, `_`, `:`, `-`, hasta 128 caracteres) se conserva; si no, el servidor genera un UUID |
| `user_hash` | Los primeros 12 caracteres hex del SHA-256 del e-mail del usuario en minúsculas: agrupa las líneas de un usuario sin la dirección |
| `route` | Método y patrón de la ruta (`POST /api/sessions/:id/compact`); nunca la query string |
| `status` | Estado HTTP, en la línea de acceso |
| `duration_ms` | Duración de la solicitud, en la línea de acceso |
| `msg` | El mensaje; un error va después de `: ` |

Cada solicitud `/api` escribe una línea de acceso (`"msg":"request"`) cuando termina su
respuesta, y también cualquier 5xx fuera de `/api`. Las líneas escritas mientras se atiende una
solicitud (un aviso en medio de un turno) llevan su `request_id`, así que todas las líneas de una
solicitud se pueden reunir; quien reporta un problema puede indicar el `x-request-id` de la
respuesta que falló.

Lo que nunca llega al log: solo se escriben los campos de arriba, así que ningún prompt,
respuesta, cuerpo de solicitud ni argumento de tool; los e-mails pasan a `[email]`, los bearer
tokens, tokens de acceso personal y JWT pasan a `[token]`, y las sentencias SQL pasan a `[sql]`
(lo garantiza `server/log.test.ts`). Un mensaje tiene como máximo 1000 caracteres.

Mensajes que merecen una alerta manual (el inicio de `msg`, texto exacto):

| Mensaje (inicio) | Significado | Acción |
|---|---|---|
| `AI Prism listening on :<porta>` | El proceso arrancó | Confirmar después de cada despliegue o reinicio |
| `identity-binding: could not verify the forwarded token, allowing a read-only request (…)` | El workspace no respondió a `SCIM /Me` (timeout, 5xx, scope); la petición pasó sin el vínculo correo ↔ token. Como máximo 1 línea por minuto | Si es frecuente: revisar el workspace y el scope `iam.current-user:read` del token OBO |
| `identity-binding: could not verify the forwarded token, refusing a mutating request with 503 identity_unverified (…)` | La misma caída de arriba, en un POST/PUT/PATCH/DELETE: la solicitud se rechazó (S-01). Las rutas de admin también se rechazan, sin esta línea (la lectura pasa primero y `requireAdmin` la rechaza). Como máximo 1 línea por minuto | Revisa el workspace y el scope `iam.current-user:read`; ve la nota del operador abajo |
| `identity-binding: identity_mismatch: … (IDENTITY_BINDING=warn, allowed)` / `identity-binding: invalid_token: …` | Modo `warn`: la divergencia se registró y la petición pasó | Diagnóstico del rollback; corregir la causa y volver a `enforce` ([SECURITY.md](SECURITY.md#vínculo-entre-correo-y-token-serveridentitybindingts)) |
| `identity-binding: rejected a request: identity_mismatch` / `invalid_token` | Una petición llegó con un correo que no es del dueño del token, o con un token rechazado por el workspace, y recibió 401 | Ver [§6.5](#65-tokens-y-lakebase); si se repite sin explicación, es señal de un intento de suplantación |
| `unhandled error on <MÉTODO> <rota> -> <status>:` | Error que ninguna ruta manejó (JSON mal formado, subida grande, excepción); el cliente recibió JSON genérico | Leer el detalle en la propia línea |
| `lakebase: service-principal login unavailable, using per-user identity:` | Falló el login del SP; la app usó la identidad del usuario | Ver [§6.5](#65-tokens-y-lakebase) |
| `lakebase: permission denied for the service principal (…); identity unchanged` | Al SP le falta un privilegio: sus grants no se aplicaron o están desactualizados | Ejecutar `node scripts/migrate.mjs grants --role <SP>` como dueño de las tablas ([§6.4](#64-migraciones-de-la-base)) |
| `migrations: 0002 schema_ai_prism deferred … ownership not normalized` | El traspaso de propiedad no se ejecutó antes de publicar el código nuevo; el app sigue en `public` | Ejecutar el job de auto-config (o `migrate.mjs prepare`) y luego `migrate.mjs grants` ([§6.4](#64-migraciones-de-la-base)) |
| `lakebase SP pool: idle client error (dropped):` | Se cayó una conexión inactiva (normal tras una suspensión) | Investigar solo si es frecuente |
| `embedding update failed:` / `message embedding index failed:` / `title/session update failed:` | Falló el posprocesamiento del turno (no impide la respuesta) | Si es frecuente, indica un problema en el gateway de embeddings |
| `transcrição falhou (…)` / `análise de planilha falhou (…)` / `ingestão de pptx falhou (…)` | Falló un adjunto específico | Lee el mensaje para conocer el motivo |
| `history retrieval failed:` | Falló la recuperación del historial (pgvector) | Revisar la extensión `vector` y el índice |
| `python tool setup failed, continuing without it:` | UDF de Python no disponible (warehouse, grant o scope `sql`) | Ver [§6.5](#65-tokens-y-lakebase) |
| `migrations: applied <NNNN> <nombre>` / `migrations: recorded 0001 baseline for an existing 1.x schema (no DDL run)` | Se aplicó una migración en el arranque / una base 1.x quedó registrada como versión 1 | Esperado una vez por migración nueva. Ver [§6.4](#64-migraciones-de-la-base) |
| `migrations: existing 1.x schema is incomplete (missing N: …)` | A una base 1.x le falta algún elemento del baseline (tabla, columna, índice o constraint); se ejecuta el `0001` idempotente en lugar de solo registrarlo | Ninguna, salvo que aparezca la línea siguiente |
| `migrations: after 0001 baseline the schema still differs from the baseline (…)` | Divergencia que el `0001` no corrige (p. ej. una constraint borrada a mano); el app sigue | Corregir a mano o restaurar un backup ([§6.4](#64-migraciones-de-la-base)) |
| `migrations: the database has versions this code does not know (…)` | Una release más nueva migró la base (p. ej. después de un rollback de código) | Esperado en un rollback; ver [§6.2](#62-rollback) |
| `migrations: no privilege to record the schema version (42501: …)` | La identidad del app no puede crear ni escribir `schema_migrations`; el schema 1.x está completo y el app sigue | Ejecutar `scripts/migrate.mjs up` como dueño de las tablas ([§6.4](#64-migraciones-de-la-base)) |
| `migrations: applied file changed: …` `[MIGRATION_CHECKSUM]` | Se editó un archivo de migración ya aplicado; el app no arranca | Restaurar el archivo publicado ([§6.4](#64-migraciones-de-la-base)) |
| `limpeza de imagens da sessão falhou:` | No se borró el archivo del Volume | Limpieza manual si persiste |

**Nota del operador, caída de SCIM (S-01):** en modo `enforce`, mientras el workspace no responde a `SCIM /Me`, las personas pueden abrir y leer sus chats, pero todo lo que cambia datos falla con un mensaje que se puede reintentar ("No pudimos verificar tu identidad en este momento…", HTTP 503 `identity_unverified`, `Retry-After: 30`): enviar un mensaje, crear o editar, conectar un proveedor A2A o una concesión de agendamiento y toda pantalla de admin. La sesión sigue activa y se recupera sola unos 30 s después de que el workspace responda (la respuesta no verificada se guarda 30 s). Una respuesta que ya está en streaming no se interrumpe. No hay nada que hacer en la app: corrige el workspace o el scope OBO. `IDENTITY_BINDING=warn` es el rollback de emergencia y restaura el permitir-y-avisar para todo.

*Consultas de ejemplo:* con la salida de `apps logs` en un archivo local (cada línea JSON puede
llevar un prefijo del recolector de logs, por eso el `grep -o`):

```bash
# guardar el log
databricks apps logs ai-prism -p <PROFILE> > app.log

# todas las líneas de una solicitud
grep -o '{"ts".*}' app.log | jq -c 'select(.request_id == "<REQUEST_ID>")'

# errores del servidor con ruta y duración
grep -o '{"ts".*}' app.log | jq -r 'select(.status >= 500) | [.ts, .route, .status, .duration_ms, .msg] | @tsv'

# solicitudes por ruta
grep -o '{"ts".*}' app.log | jq -r 'select(.msg == "request") | .route' | sort | uniq -c | sort -rn
```

El servidor no agrega datos; para conteos en el tiempo, usa las tablas de telemetría
([§3](#3-telemetría-opentelemetry)).

---

## 3. Telemetría OpenTelemetry

El servidor crea tres tipos de span con la API de OpenTelemetry:

| Span | Atributo | Significado |
|---|---|---|
| `llm.call` | `gen_ai.request.model` | Serving endpoint llamado |
| `llm.call` | `gen_ai.usage.input_tokens` | Tokens de prompt (incluidos los de caché), tal como los informó el gateway |
| `llm.call` | `gen_ai.usage.output_tokens` | Tokens de salida, contados como en el ledger de costos: el mayor entre `completion_tokens` y `total_tokens − prompt_tokens` |
| `llm.call` | `cost_usd` | Costo con precio de la llamada (el precio del ledger); ausente fuera de una solicitud de usuario |
| `llm.call` | `status` | `ok` o `error` |
| `tool.call` | `tool.name` | Nombre de la función que llamó el modelo (`execute_python`, `ask_genie_one`, una función UC, una tool MCP) |
| `tool.call` | `tool.kind` | `python`, `genie`, `genie-one`, `vector-search`, `uc`, `mcp-external`, `image-gen`, … |
| `tool.call` | `duration_ms` | Duración de la llamada a la tool |
| `tool.call` | `status` | `ok` o `error` (también `error` cuando la tool respondió con un texto `ERROR:`) |
| `chat.turn` | `route` | `/api/chat`, `/api/sessions/:id/continue` o `/api/sessions/:id/messages/:messageId/regenerate` |
| `chat.turn` | `request_id` | El `x-request-id` de la respuesta, también en las líneas de log y en el evento SSE `meta` |
| `chat.turn` | `session.id` | Id de la sesión de chat (vacío cuando la solicitud se rechazó antes de haber uno) |
| `chat.turn` | `model` | Modelo que el usuario eligió para el turno |
| `chat.turn` | `caps` | Capacidades activadas en el turno, separadas por comas (`deck`, `document`, `image`, …) |
| `chat.turn` | `status` | `ok`, `error`, `cancelled` (el cliente se fue; no se guardó nada) o `rejected` (4xx antes del streaming, como `409 turn_in_flight`) |
| `chat.turn` | `saved` | Solo en `cancelled`: `false` cuando no se guardó nada (la regla), `true` cuando el cliente se fue con la respuesta ya guardándose, así que se guardó entera |
| Span HTTP de servidor | `http.status_code`, `http.method`, `http.target` | Un span por solicitud, llamado `<MÉTODO> <ruta>` (`kind = SPAN_KIND_SERVER`); lo agrega AppKit, no AI Prism. El trace de un turno empieza aquí: `POST /api/chat` es el padre de `chat.turn` |

Cada ronda de chat, título, clasificación de intención, embedding y generación de imagen produce
un `llm.call`; cada invocación de tool produce un `tool.call`. Los atributos nunca llevan texto
de prompt, argumentos de tool, e-mails ni SQL. Cada ruta de turno produce un `chat.turn`, padre
de todo `llm.call` y `tool.call` de ese turno, así que un trace es un turno.

**Exportación.** Los spans solo se exportan cuando `OTEL_EXPORTER_OTLP_ENDPOINT` está definida: AppKit entonces
registra el exportador OTLP. Sin ella, los spans son no-ops:
no se exporta nada y nada falla. Databricks Apps define la variable cuando la telemetría de la app está
activada (Beta, solo en regiones soportadas; las tablas deben ser Delta administradas en la región del
workspace). Verificado en un workspace real: tras un redeploy, los spans llegan a
`otel_spans` alrededor de un minuto después de la solicitud (el protocolo `grpc` que anuncia el runtime no es un problema).

Usa el script, no un comando escrito a mano. `databricks apps update --json` **reemplaza el spec
completo de la app**: enviar solo `telemetry_export_destinations` borraría los recursos de la app
(warehouse, Lakebase) y sus scopes de API del usuario. El script lee la app antes y fusiona.

```bash
# crea el schema una vez; el service principal de la app necesita USE CATALOG en el catálogo y
# USE SCHEMA + CREATE TABLE + SELECT + MODIFY en el schema (la plataforma crea las tablas)
scripts/telemetry/enable.sh --profile <PROFILE> --app <APP_NAME> --catalog <catalog> --schema <schema> --dry-run   # solo imprime
scripts/telemetry/enable.sh --profile <PROFILE> --app <APP_NAME> --catalog <catalog> --schema <schema>
# luego haz redeploy de la app (§6.1): la variable se lee al iniciar
```

El script exige `--profile` y `--app` explícitos, acepta solo identificadores simples, no imprime
secretos y **rechaza la app llamada `ai-prism`**: cambia la app en producción a mano con el mismo payload
(`{"telemetry_export_destinations":[{"unity_catalog":{"logs_table":"<c>.<s>.otel_logs","metrics_table":"<c>.<s>.otel_metrics","traces_table":"<c>.<s>.otel_spans"}}]}`),
después de leer su spec actual para no perder nada más. Donde la región no está soportada,
`OTEL_EXPORTER_OTLP_ENDPOINT` puede apuntar a un colector propio.

**Dashboard.** `dashboards/ai-telemetry.lvdash.json` ("AI Prism — Telemetry") se **genera**
con `dashboards/build.py` para un `catalog.schema` (un archivo Lakeview no acepta variables
del bundle). Edita el generador, nunca el JSON; `python3 dashboards/build.py --check` falla cuando
el archivo en disco está desactualizado. El archivo versionado apunta a `ai_prism.telemetry`, los valores por defecto de las
variables del bundle `telemetry_catalog` y `telemetry_schema`; para otro schema ejecuta
`python3 dashboards/build.py --catalog <catalog> --schema <schema>` antes del `bundle deploy`.
Pestaña **Telemetria**: solicitudes, 5xx, turnos y llamadas al gateway, solicitudes por día por clase de estado,
turnos por día por resultado, y tablas de rutas (p95), modelos (llamadas, errores, tokens, costo, p95)
y herramientas. Pestaña **Falhas e trace**: las fallas de los últimos 7 días con su `trace_id`, y un
filtro que muestra todos los spans de un trace.

**Consulta.** `attributes` es `VARIANT`; revisa las columnas con
`DESCRIBE TABLE <catalog>.<schema>.otel_spans` antes de la primera consulta. Las llamadas al
gateway y a tools más lentas de las últimas 24 horas:

```sql
SELECT
  time,
  trace_id,
  name,
  attributes:['gen_ai.request.model']::string AS model,
  attributes:['gen_ai.usage.input_tokens']::bigint AS input_tokens,
  attributes:['gen_ai.usage.output_tokens']::bigint AS output_tokens,
  attributes:['cost_usd']::double AS cost_usd,
  attributes:['tool.name']::string AS tool,
  attributes:['status']::string AS status,
  (end_time_unix_nano - start_time_unix_nano) / 1e6 AS duration_ms
FROM <catalog>.<schema>.otel_spans
WHERE service_name = 'ai-prism'
  AND name IN ('llm.call', 'tool.call')
  AND time >= current_timestamp() - INTERVAL 24 HOURS
ORDER BY duration_ms DESC
LIMIT 50
```

`service_name` es el nombre de la app. La retención es la de la tabla Delta (la app no define
ninguna).

---

## 4. Qué monitorear

| Señal | Fuente hoy | Umbral de atención | Acción |
|---|---|---|---|
| Disponibilidad (`/api/health` con 200 y `db: ok`, `/` y `/api/me` con 2xx) | Smoke y prueba de carga; `GET /api/health` (autenticado; responde `{ status, db, version, commit, uptime_s }`, 503 `degraded` cuando la base de datos no responde en 2 s) | Cualquier falla en 5 min | Ver [§6.6](#66-proceso-bloqueado-o-sin-respuesta) |
| Errores 5xx en la app | Logs (`apps logs`) | Ver SLO S1 | Diagnóstico según [§6.7](#67-diagnosticar-un-turno-lento) |
| Latencia de API | Prueba de carga (`npm run loadtest`) | Ver SLO S2 | Medir en el mismo entorno |
| Turno de chat (TTFT y finalización) | Smoke y prueba de carga; SSE del cliente | Ver SLO S3 y S4 | [§6.7](#67-diagnosticar-un-turno-lento) |
| Costo por día y por modelo | Dashboard de costos (`ai-costs`) | Límite definido por el operador (ver alerta A5) | Revisar usuario y endpoint |
| Volumen, usuarios activos y tokens | Dashboard de operación (`ai-ops`) | Sin límite fijo | Seguir la tendencia |
| Latencia del gateway | `system.ai_gateway.usage` (dashboard `ai-ops`) | Ver SLO S3 | Con retraso de ingestión |
| CPU, memoria y conexiones de Lakebase | Consola de Lakebase | Ver alerta A4 | Dimensionar CU |
| Consumo del SQL Warehouse | Consola del warehouse | Auto-stop de 10 min | Confirmar que se apaga |
| Cambios de admin y ejecuciones de retención | `GET /api/admin/audit` (solo admins) | Cualquier acción de admin que nadie sepa explicar; falta una fila `retention.sweep` por más de un día mientras `retentionDays` está activa | [§6.8](#68-retención-instrucciones-de-la-organización-y-registro-de-auditoría-de-admin) |
| Avisos de arranque | Logs (`apps logs`): `APP_AUDIT_HASH_KEY is not set`, `the database has versions this code does not know`, `migrations: no privilege to record the schema version` | Cualquiera de ellos después de un despliegue | [§6.4](#64-migraciones-de-la-base), [§6.10](#610-roles-y-row-level-security) |

**Limitación:** sin telemetría ([§3](#3-telemetría-opentelemetry)) no hay métrica de error por
ruta ni percentil de latencia del servidor; esos números salen solo de la prueba de carga, que mide
desde el lado del cliente. Con la telemetría activada, el dashboard `ai-telemetry` muestra ambos
(5xx y p95 por ruta, errores por modelo y herramienta) y las alertas A2 y A7 los vigilan.

---

## 5. SLO y alertas

Los números siguientes son **propuestas**. Deben validarse con `npm run loadtest` en el
entorno real antes de convertirse en un compromiso. Medición: las fuentes de §4.

### 5.1 SLO propuestos

| ID | SLO | Objetivo | Ventana | Medición hoy |
|---|---|---|---|---|
| S1 | Disponibilidad de la API (`/api/me` responde 2xx) | ≥ 99,5% | 30 días, excluyendo las ventanas de despliegue anunciadas | Prueba de carga periódica; logs |
| S2 | Latencia de lectura (`/api/me`, `/api/models`, `/api/sessions`) | p95 ≤ 800 ms con la app caliente, con 20 usuarios virtuales | Por prueba de carga | `npm run loadtest` |
| S3 | Primer token del turno (evento `meta` hasta el primer `token`) | p95 ≤ 4 s, modelo rápido, sin cold start de Lakebase | Por prueba de carga | Smoke y `loadtest --chat` |
| S4 | Turno completado sin evento `error` | ≥ 98% | 7 días | Spans `chat.turn` con `status = error` (dashboard `ai-telemetry`, alerta A7) con la telemetría activada; si no, `loadtest --chat` |
| S5 | Primera petición tras la suspensión de Lakebase | ≤ 15 s | Por ocurrencia | Logs y prueba manual (el `connectionTimeoutMillis` del pool es 15 s, `server/db/pool.ts`) |
| S6 | Smoke post-despliegue | 100% en verde antes de liberar el tráfico | Por despliegue | `npm run smoke`; el mismo script se ejecuta en cada PR en la CI ([§5.3](#53-smoke-en-la-ci)) |

### 5.2 Reglas de alerta propuestas

| ID | Condición | Ventana | Severidad | Acción |
|---|---|---|---|---|
| A1 | Falla el smoke post-despliegue (S6) | Inmediata | Crítica | Rollback ([§6.2](#62-rollback)) |
| A2 | Más del 5% de respuestas 5xx o errores de login (302 o 401) en `/api/*` (al menos 5 solicitudes) | 10 min | Alta | Trace de la solicitud que falló (abajo); token y Lakebase ([§6.5](#65-tokens-y-lakebase)) |
| A3 | Secuencia de `lakebase: service-principal login unavailable` en los logs | 10 min | Alta | Ver [§6.5](#65-tokens-y-lakebase) |
| A4 | Lakebase en el techo de 16 CU por más de 15 min | 15 min | Media | Revisar la carga; evaluar un techo mayor |
| A5 | Costo diario (`usd` en `ai-costs`) por encima de 2× el promedio móvil de 7 días | Diaria | Media | Revisar usuario y endpoint en el dashboard |
| A6 | Usuario con volumen de llamadas por encima de lo esperado (dashboard `ai-ops`, pestaña por usuario) | Diaria | Media | Revisar el caso; puede ser abuso (G4) |
| A7 | Más del 10% de los spans `chat.turn` terminan en `error` (al menos 5 turnos) | 30 min | Alta | Trace del turno que falló (abajo); SLO S4 |

**Cómo ejecutarlo hoy:** A1 viene del script de despliegue (si falla el smoke, falla el
despliegue). A5 y A6 son consultas de alerta en Databricks SQL sobre los datasets de los
dashboards. **A2 y A7 son alertas SQL sobre las tablas de telemetría**, declaradas en `databricks.yml`
(`alerts.ai_prism_a2_http_errors`, `alerts.ai_prism_a7_turn_errors`) con las tablas tomadas de las
variables `telemetry_catalog` y `telemetry_schema`. Nacen **pausadas** (`telemetry_alerts_pause=PAUSED`):
sus consultas leen `otel_spans`, que solo existe después de activar la telemetría
([§3](#3-telemetría-opentelemetry)). Cuando exista, despliega con `--var telemetry_alerts_pause=UNPAUSED`
(y tu catálogo y schema) y agrega suscriptores a cada alerta en el workspace. Cada alerta devuelve
`error_pct` (la columna evaluada) y `last_failing_trace_id`. A3 sigue dependiendo de leer los logs.

**De la alerta al trace en tres clics.**

1. Abre la alerta desde su notificación: la fila de resultado muestra `error_pct` y `last_failing_trace_id`.
2. Abre el dashboard de telemetría desde el enlace en la descripción de la alerta, pestaña **Falhas e trace**.
3. Elige ese trace id en el filtro **Trace id**: la tabla lista todos los spans del turno
   (`POST /api/...` → `chat.turn` → `llm.call` / `tool.call`) con resultado y duración. El paso
   que falló es el que tiene `error` o 5xx.

Sin el dashboard, el mismo trace en SQL: `SELECT time, name, attributes:['status']::string AS status,
(end_time_unix_nano - start_time_unix_nano) / 1e6 AS duration_ms FROM <catalog>.<schema>.otel_spans
WHERE trace_id = '<id>' ORDER BY time`. El `request_id` del turno (líneas de log, `meta` del SSE) es un
atributo del span `chat.turn`.

### 5.3 Smoke en la CI

El `scripts/smoke.mjs` del post-despliegue (S6) también se ejecuta en cada PR y en cada
push a `main`, en el job `Build & QA`. Así, una rotura en el recorrido del usuario aparece
antes del merge y no solo después del despliegue. El paso:

1. levanta `scripts/fake-gateway.mjs` en `127.0.0.1:8787`. Es un AI Gateway falso cuyos
   formatos (streaming, `tool_calls`, `usage`, embeddings) están fijados a una grabación de
   un gateway real (`tests/fixtures/gateway-shapes.live.json`);
2. levanta `node server/appkit.ts` con `LOCAL_DEV_MODE=1`, `DATABRICKS_HOST` apuntando al
   gateway falso y el Postgres con pgvector del servicio de la CI;
3. ejecuta `npm run smoke` con `SMOKE_SKIP_ARTIFACT=0` y `SMOKE_EXPECT_EMAIL`. Verifica
   la SPA, la identidad, los modelos, un turno de chat por SSE, la persistencia, el
   listado, el artefacto y la limpieza. Para el artefacto, el gateway falso responde al
   pedido de documento con un bloque `document`, que el servidor guarda;
4. si algo falla, imprime los logs del servidor y del gateway falso en el propio job.

Lo que este smoke **no** prueba: la autenticación del proxy de Apps, un Lakebase real, ni
modelos y latencia reales. Eso sigue a cargo del smoke post-despliegue contra la URL de la
App ([§6.1](#61-despliegue)). Para reproducirlo en local, consulta "Smoke local" en
[CONTRIBUTING.md](CONTRIBUTING.md#smoke-local).

### 5.4 Ciclo rápido de iteración: la ejecución de la CI es el gate

Quien implementa ejecuta **pruebas focalizadas localmente** (el archivo o la carpeta que
tocó, más `npm run typecheck`); no ejecuta la suite node completa ni el Playwright completo
en su máquina. **El gate es la ejecución de la CI en el head exacto del PR.** La CI corre en
pull requests hacia `main` y hacia la rama de integración `dev`; un nuevo
push cancela la ejecución anterior.

| Job | Qué hace |
| --- | --- |
| `Unit tests (G-unit, G-iso) i/4` | la suite node dividida en 4 shards (`node tests/run.mjs --shard i/4`: partición determinista por tamaño de archivo, cada archivo en exactamente un shard), cada uno con su propio servicio Postgres; `--fail-on-skip` y cada conteo de `--expect` rigen en el shard que ejecuta el archivo |
| `Build & QA` | i18n de los docs, `npm run qa`, bundle, boot, smoke, auditoría solo de reporte |
| `E2E + accessibility (G-e2e) i/4` | Playwright dividido en 4 shards (`--shard=i/4`, archivos completos; la barra de regresión de a11y queda en un solo shard) |
| `Typecheck`, `Changelog`, `databricks bundle validate` | como antes; el job del bundle se omite (no falla) sin credenciales de workspace |
| `CI gate` | el único check obligatorio: verde solo cuando todos los jobs anteriores pasaron (los jobs de changelog y de bundle pueden omitirse) |

Para reproducir un shard localmente: `node tests/run.mjs --shard 2/4 ...` (necesita un
Postgres y `PGPORT`, como la ejecución completa).

### CI (rama efímera de Lakebase)

El workflow [`Lakebase branch`](../../.github/workflows/lakebase-branch.yml) (separado de
`ci.yml`) prueba, contra un Lakebase **real** (Postgres 17, `databricks_auth`), lo que el Postgres
desechable del job principal no prueba: las migraciones suben, bajan hasta 0 y vuelven a subir, y
las suites de aislamiento y de RLS pasan. Se ejecuta en los PR que tocan migraciones, `server/db*` o
el script, y bajo demanda. Quien hace el trabajo es
[`scripts/ci/lakebase-branch.sh`](../../scripts/ci/lakebase-branch.sh):

1. crea la branch `w3-1-<run>` a partir de `production` con un TTL de 4 h (la red de seguridad si el
   job muere). `production` es solo el origen de la copia; nunca recibe escrituras ni se borra;
2. crea una **base nueva** `ai_prism_ci` y el rol `ai_prism_app` (`NOSUPERUSER`, `NOBYPASSRLS`) en
   ella. Las tablas copiadas de producción pertenecen al service principal de la app en producción
   y no se pueden asumir, así que no se usa nada de ellas;
3. ejecuta `migrate.mjs up` y luego la guarda de rol: imprime `current_user`, `rolsuper` y
   `rolbypassrls` del rol con el que corren las suites y **hace fallar el job** si alguna bandera es
   verdadera. La identidad que despliega y `databricks_superuser` tienen `rolbypassrls = t`, y una
   suite de RLS ejecutada con ese rol pasa sin probar nada;
4. ejecuta `server/isolation.test.js` y `server/rls.test.js` (35 casos, ninguno omitido);
5. ejecuta `migrate.mjs down --to 0 --yes` y luego `up` otra vez;
6. borra la branch por su ruta literal, en un trap que también corre cuando un paso falla. El borrado
   rechaza cualquier ruta que contenga `production` o que no sea `projects/<p>/branches/w3-1-<id>`.
   Un paso `always()` barre después las branches de la propia ejecución.

Las suites conectan con `ssl: false`, a un host de loopback, con una sola contraseña para todos los
roles. Lakebase exige TLS, acepta solo el token OAuth como login (el login nativo por contraseña
está desactivado) y un rol creado por SQL no puede entrar. Por eso el job ejecuta
[`scripts/ci/pg-tls-proxy.mjs`](../../scripts/ci/pg-tls-proxy.mjs) en `127.0.0.1`: habla TLS con el
endpoint, cambia una contraseña desechable por el token y mapea un login como rol `X` a la identidad
del despliegue con `-c role=X`. La sesión pasa a correr como `X` (`current_user = X`, `rolbypassrls`
de `X`), que es lo que comprueba la guarda de rol.

**Sin credenciales el job se omite y sigue en verde**, con un aviso en el log. Necesita tres
secrets del repositorio, creados por una persona (el workflow nunca los crea): `LAKEBASE_CI_HOST`,
`LAKEBASE_CI_CLIENT_ID` y `LAKEBASE_CI_CLIENT_SECRET` (un service principal que crea y borra branches
del proyecto y pertenece a `databricks_superuser`), y opcionalmente la variable
`LAKEBASE_CI_PROJECT` (por defecto `ai-prism`). El tiempo total es de unos 15 minutos, casi todo en
la suite de RLS por la red. Para ejecutarlo en local igual:

```bash
# needs: databricks CLI, psql, node, jq, perl. Never touches the production branch.
SECRETS_PRESENT=1 LB_PROFILE=<PROFILE> LB_SUFFIX=local1 \
  LB_EVIDENCE_DIR=./evidence bash scripts/ci/lakebase-branch.sh run
```

Si un job muere, busca branches `w3-1-*` sobrantes (`databricks postgres list-branches
projects/<p>`); el TTL las elimina de todos modos. Una branch en `ARCHIVED` despierta en la primera
conexión; no es un incidente.

---

## 6. Runbook

### 6.1 Despliegue

**Preferido: un solo script.** `./deploy.sh [options] <PROFILE> [CATALOG]` genera los artefactos
(`npm run bundle`), ejecuta `bundle deploy`, ejecuta el job de auto-config, abre el traspaso al
dueño (`migrate.mjs prepare`), publica el código (`apps deploy`), ejecuta el smoke (`npm run smoke`)
contra la URL de la app y, al final, ejecuta `migrate.mjs up --role <app SP>` como dueño de la base
de datos (migraciones, grants de mínimo privilegio, cierra el traspaso). El target viene de
`AI_PRISM_TARGET` (`dev` por defecto; `prod` para el despliegue oficial). Un smoke fallido no hace
rollback: la versión nueva ya está en producción, así que lee la tabla del smoke antes de dar
acceso a los usuarios. La descripción completa y las opciones (`--skip-smoke`,
etiquetas, usage policy) están en [onboarding-deployment.md](onboarding-deployment.md).

```bash
AI_PRISM_TARGET=prod ./deploy.sh <PROFILE>
```

**Manual, paso a paso** (la misma secuencia que ejecuta el script; úsala para retomar una
ejecución fallida). Los PR de funcionalidades no incluyen `client/dist` ni `server-dist` en el
commit; los PR de release los regeneran y los incluyen.

El gate de release ejecuta `databricks bundle plan -o json` con Databricks CLI ≥ 1.20 (el único motor es el direct), no solo
`bundle validate`: validate no planifica, así que aprueba configuraciones que fallan al desplegar.

<!-- i18n: code-translated en=19a229b432d5 -->
```bash
# valida la configuración (no crea nada)
databricks bundle validate -p <PROFILE> -t dev

# 0) artefactos que ejecuta la app
npm run bundle

# 1) Lakebase, warehouse, app, dashboards y job
databricks bundle deploy -p <PROFILE> -t dev

# 2) auto-config (rol PG del SP y traspaso al dueño, UDF de Python, Volume de imágenes, semilla de admin).
#    Ejecútalo ANTES de publicar el código.
databricks bundle run ai_prism_auto_config -p <PROFILE> -t dev

# 2b) como dueño de la base de datos: abre el traspaso al dueño para el SP de la app (§6.4)
node scripts/migrate.mjs prepare --role <app SP client id>

# 3) publica el CÓDIGO de la app. El bundle deploy NO republica el proceso en ejecución.
#    <SRC> lo imprime el bundle deploy (normalmente .../.bundle/ai-prism/dev/files)
databricks apps deploy ai-prism --source-code-path <SRC> -p <PROFILE>

# 4) smoke (S6): bloquea la liberación si falla
APP_URL=<URL-de-la-app> DATABRICKS_TOKEN=<token-oauth> npm run smoke

# 5) como dueño de la base de datos: migraciones pendientes y grants del SP; cierra el traspaso
node scripts/migrate.mjs up --role <app SP client id>
```

Para `DATABRICKS_TOKEN`, usa el token OAuth del usuario (`databricks auth token -p <PROFILE>`).
No pegues el token en logs ni en issues. Nunca dejes el paso 2b sin el paso 5: si una ejecución se
detiene entre ambos, ejecuta `node scripts/migrate.mjs close --role <app SP client id>` (solo revoca).

### 6.2 Rollback

El rollback normal es de **código**: **haga el redeploy de la release anterior** (el tag o el
zip 2.0.x). No hay un interruptor de arranque al que volver: desde la 2.1.0 la app tiene un
único camino de arranque (AppKit, `node server-dist/appkit.mjs`) y el listener Express antiguo
se eliminó. El schema de la base solo vuelve atrás junto con el código cuando la versión nueva
trajo una migración que la anterior no soporta (ver [§6.4](#64-migraciones-de-la-base)).

1. Identifique la release anterior (tag o SHA) con `client/dist` y `server-dist`
   consistentes, o su zip.
2. **Schema:** compare `server/migrations/` de las dos versiones. Si la versión nueva no
   trajo migración, o si la migración nueva solo agrega (una tabla o columna que la versión
   anterior ignora), no toque la base: la versión anterior arranca sin problema sobre una
   base más nueva (cada arranque registra `the database has versions this code does not know`). Si la
   migración nueva cambia algo que la anterior lee, ejecute el `down` **con el código nuevo
   todavía a mano**, antes de cambiar el código:
   `node scripts/migrate.mjs down --to <última versión de la release anterior> --yes`.
3. Haga checkout de los artefactos buenos en una rama de hotfix (no reescriba `main`).
4. Repita [§6.1](#61-despliegue) desde el paso 1.
5. Confirme con `npm run smoke`.

*Atención:* el `down` de una migración puede borrar datos que solo la versión nueva grabó.
Lea el archivo `.down.sql` antes de ejecutarlo.

**Por entorno.**

| Entorno | Quién puede hacer rollback | Cómo | Verificaciones adicionales |
|---|---|---|---|
| Desarrollo local | El desarrollador | `git checkout`, luego `node --env-file=.env.local scripts/migrate.mjs status`; `down --to <N> --yes` es aceptable en una base de datos de prueba | Revisa la línea `target:` que imprime el comando antes de `down` |
| CI / base de datos efímera | Nadie: se descarta la base de datos | Volver a crearla | `down --to 0` es aceptable solo aquí |
| Target `dev` (`AI_PRISM_TARGET=dev`) | El responsable técnico | Pasos 1-5 de arriba con los artefactos anteriores; `down` solo para una migración incompatible | Avisa a quienes están probando; `dev` antepone el nombre de usuario de quien despliega a los nombres de los recursos |
| Target `prod` | El responsable técnico, con el responsable del costo y de los datos informado ([fleet-governance.md §2](fleet-governance.md#2-dueño-y-responsables)) | Pasos 1-5 de arriba desde una rama de hotfix; `down` **solo** después de leer el `.down.sql` y, si borra datos, después de anotar un punto de restauración point-in-time de Lakebase | Ejecuta `npm run smoke` contra la URL de la app; registra el SHA del commit en el inventario |

Si los artefactos están bien pero los datos están mal (por ejemplo, un `retentionDays` reducido),
el rollback de código no ayuda: el point-in-time restore de Lakebase es la única vuelta atrás ([§6.8](#68-retención-instrucciones-de-la-organización-y-registro-de-auditoría-de-admin)).

### 6.3 Detener e iniciar la App

```bash
databricks apps get ai-prism -p <PROFILE>
databricks apps stop ai-prism -p <PROFILE>
databricks apps start ai-prism -p <PROFILE>
```

Consulta `databricks apps --help` para la versión de la CLI instalada.

### 6.4 Migraciones de la base

El schema del Lakebase se versiona en archivos SQL:

<!-- i18n: code-translated en=72cf80e8695f -->
```
server/migrations/NNNN_<nombre>.up.sql     el cambio (obligatorio)
server/migrations/NNNN_<nombre>.down.sql   su rollback (obligatorio)
```

La tabla `schema_migrations(version, name, checksum, applied_at)` registra lo que ya se
aplicó. La versión `0001_baseline` es exactamente el schema que la 1.4 creaba al arrancar.

**La numeración tiene huecos intencionales.** Las versiones `0004`, `0013`, `0022` y `0023` no existen (se reservaron y nunca se publicaron), así que `0001`..`0030` son **26 migraciones**, no 30. Ver 26 filas en `schema_migrations` tras una instalación nueva es correcto, no un fallo.

**Al arrancar (automático).** La primera petición de cada proceso ejecuta `ensureSchema`,
que aplica las migraciones pendientes en orden. Cada una corre en una transacción junto con
su fila en `schema_migrations`: o entra completa y registrada, o no entra. Un advisory lock
de Postgres deja migrar a un solo proceso a la vez; los demás esperan y encuentran todo
aplicado. Con todo aplicado, el costo son dos `SELECT` y ningún lock. La espera del lock tiene límite
(2 min): pasado ese tiempo, la petición falla con `[MIGRATION_LOCK_TIMEOUT]` y la siguiente
vuelve a intentar. Como cada archivo corre en una transacción, los comandos que Postgres
rechaza dentro de una transacción (`CREATE INDEX CONCURRENTLY`, `VACUUM`) no pueden ir en
una migración.

**Base creada por una versión 1.x.** Sin `schema_migrations`, el runner revisa en el catálogo
de Postgres cada tabla, columna, índice y constraint (con su definición) que crea el `0001`.
Si está todo, registra la versión 1 sin ejecutar DDL (log
`recorded 0001 baseline for an existing 1.x schema`). Si falta algo (una 1.x más antigua o
un schema parcial), ejecuta el `0001` completo, que es idempotente y completa lo que falta
sin tocar los datos, y registra lo que faltaba (`existing 1.x schema is incomplete`). El
`0001` no recrea todo: una constraint borrada a mano, por ejemplo, sigue faltando. En ese
caso el log dice `the schema still differs from the baseline` con la lista y el app sigue;
corríjalo a mano.

**Identidad.** Quien crea `schema_migrations` y ejecuta DDL tiene que ser el dueño de las
tablas. Si el app arranca con el service principal en una base creada por otra identidad, y
el schema 1.x ya está completo, el app sigue funcionando y registra
`migrations: no privilege to record the schema version`. En ese caso, ejecute `up` una vez
como el dueño (abajo). Si hay una migración nueva pendiente y el SP no puede aplicarla, el
error aparece. Un `permission denied` (42501) en el SP ya no cambia a la identidad del
usuario: el app registra `lakebase: permission denied for the service principal (…); identity unchanged`,
devuelve el error y pide una ejecución de grants (como mucho cada 5 minutos). En un app
desplegado esa ejecución no hace nada, porque el SP no puede concederse privilegios a sí
mismo. La solución es `node scripts/migrate.mjs grants --role <SP>` como dueño de las
tablas (abajo).

**Schema dedicado y mínimo privilegio (0002).** La migración `0002_schema_ai_prism` mueve
las 20 tablas del app y `schema_migrations` de `public` al schema `ai_prism`. Las
secuencias, los índices (también el índice vectorial HNSW) y las filas van con ellas. El
`down` las devuelve y borra el schema vacío. El app se conecta con
`search_path = ai_prism, public` (`vector` sigue en `public`). Las bases ya desplegadas
tienen dueños mezclados: el SP es dueño de la mayoría de las tablas y la identidad del
despliegue es dueña de `app_admins`. Por eso el despliegue se las pasa a un rol neutro
`NOLOGIN`, `ai_prism_owner`, en tres etapas: `prepare` (el job de
auto-config y luego `migrate.mjs prepare` en `deploy.sh`/`deploy.ps1`, antes de publicar el
código), `0002` (la primera petición del SP) y `grants` (`migrate.mjs up --role` después del
smoke, en cualquier salida con el traspaso abierto; los scripts solo terminan con éxito con
el SP fuera de `ai_prism_owner`). Después de `grants`, el SP tiene `USAGE` en
`ai_prism`, DML en las tablas del app, `USAGE/SELECT` en sus secuencias y `SELECT` en
`schema_migrations`. No es dueño de ninguna tabla, no tiene grants explícitos en `public`
y no es miembro de `ai_prism_owner`. Esto cierra la mitad de privilegios de la fila G2 del
threat model; la mitad de aislamiento (row-level security) es la W2-1. Sin `prepare`, la
`0002` se detiene antes de cambiar nada
(`migrations: 0002 schema_ai_prism deferred … ownership not normalized`): el app sigue en
`public` y lo reintenta un minuto después. Los roles y los comandos manuales están en
[onboarding-deployment.md](onboarding-deployment.md#sobre-los-roles-y-permisos-de-lakebase).

**Por línea de comandos.** `scripts/migrate.mjs` usa las variables estándar de Postgres
(`PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`, `PGSSLMODE`) y los mismos
`PG_SSL_CA` y `PGSSL_ALLOW_UNVERIFIED` del app (la cadena se verifica por defecto; `PG_SSL_VERIFY=0` y `PG_SSL_REJECT_UNAUTHORIZED=0` son nombres antiguos de la excepción). En
el Lakebase, use como `PGPASSWORD` una credencial de base del dueño de las tablas
(`databricks postgres generate-database-credential <endpoint>`).
El token de la CLI no se acepta. Cada comando imprime primero el destino
(`target: <host>:<puerto>/<base> as <usuario>`): revíselo antes de seguir, sobre todo si el
`.env.local` apunta al mismo Lakebase del app.

```bash
# qué está aplicado, pendiente o alterado (sale con 1 si un archivo aplicado cambió)
node scripts/migrate.mjs status

# upgrade: aplica las pendientes (lo mismo que hace el arranque)
node scripts/migrate.mjs up

# rollback: deshace, de la más nueva a la más antigua, toda versión por encima de N
# (sin --yes solo muestra el destino y se detiene)
node scripts/migrate.mjs down --to <N> --yes

# grants de mínimo privilegio del SP del app en ai_prism (idempotente; deploy.sh lo ejecuta como up --role)
node scripts/migrate.mjs grants --role <app SP client id>

# traspaso de propiedad antes de publicar código nuevo (lo ejecuta el job de auto-config)
node scripts/migrate.mjs prepare --role <app SP client id>

# solo revoca: el SP del app sale del rol dueño (la limpieza del despliegue antes de publicar el código)
node scripts/migrate.mjs close --role <app SP client id>

# base local de desarrollo
node --env-file=.env.local scripts/migrate.mjs status
```

`down --to 0` deshace el `0001_baseline`, es decir, **borra todas las tablas y los datos del
app**, y al final borra la propia `schema_migrations`: el schema queda vacío. Úselo solo en
una base de prueba o de CI. En producción, el rollback de schema es de
una migración específica y planificada ([§6.2](#62-rollback)).

**Archivo modificado después de aplicado.** El runner guarda el SHA-256 de cada `.up.sql`
aplicado (los finales de línea CRLF y el BOM no cuentan). Si el archivo cambió, el arranque
y el `up` se detienen con `migrations: applied file changed … [MIGRATION_CHECKSUM]` y no se
ejecuta nada más: dos bases con la misma versión y schemas distintos serían peores que un
app detenido. Restaure el archivo de la release y ponga el cambio en una migración nueva.

**Cambios de schema (desarrolladores).** Nunca edite un archivo ya publicado ni ponga DDL en
`server/db.ts`. Cree el número siguiente (`NNNN_<nombre>.up.sql` y `.down.sql`) con el `down`
probado: `server/migrate.test.ts` y `server/schemaAiPrism.test.ts` muestran las pruebas de
ida y vuelta en una base temporal, la segunda con dueños de tabla mezclados.
Las consultas de una feature nueva van en `server/db/<feature>.js`, usando `withTx` de `server/db/pool.ts` (una prueba de lint en `server/rls.test.js` rechaza `withClient(` fuera de ese archivo).

**`0010_admin_usage_read` (tile de costo de la búsqueda web).** Agrega una política SELECT en
`usage_ledger` (`aipa_admin_read`, atada a la flag de admin y a una identidad presente) y el índice
`idx_usage_ledger_kind_time (kind, created_at)`. El índice es un `CREATE INDEX` simple, no
`CONCURRENTLY` (una migración corre en una transacción), así que **bloquea los inserts del registro
mientras se construye**: segundos al volumen actual. Si el registro es grande, despliega en una ventana
tranquila. El rollback es `node scripts/migrate.mjs down --to 0009`: elimina la política y el índice y no
toca los datos. Solo `server/db/adminUsage.ts` lee el registro con la flag de admin, y devuelve agregados.

**`0030_live_sharing` (compartir en vivo, lado del servidor).** Convierte las políticas en vivo dormidas de la 0027 en una función que anda. Agrega `aip_sharing_max_rank()` (el `sharing.maxRole` del admin, leído en cada comando; un valor ausente o inválido vale `manage`) y reemplaza tres funciones de la 0027 (`aip_share_rank`, `aip_my_live_session_ids`, `aip_my_live_artifact_ids`) para que todo rank que calculan quede limitado por él; agrega dos políticas de UPDATE llamadas `aips_live_post_update` (en `chat_sessions` para rank en vivo 2, y en `chat_messages` para rank en vivo 2 sobre las filas que envió quien llama: cada turno escribe `variant_group`, `updated_at` y `chart_candidates` por ellas); y reemplaza `aipj_session_guard` por la lista de columnas por rank (edit: `updated_at`, `chart_candidates`; manage suma `title`, `system_prompt`, `model`, `enabled_tools`; solo el creador cambia `user_email`, `project_id`, `ephemeral`, `embedding`) y por un freno: una conversación con un compartido en vivo válido no puede moverse a un proyecto. El modo en vivo sigue **apagado** hasta que un admin ponga `sharing.live` en `on`. Su `down` quita las dos políticas por nombre exacto, restaura los cuerpos de las funciones y del guard de la 0027, quita `aip_sharing_max_rank()` y no borra datos; después de él el turno de un editor en vivo deja de guardarse, así que apague el modo en vivo antes (`sharing.live: off`). **Residuo:** el candado de turno por conversación (`server/domains/chat/turnLock.ts`) vive solo en el proceso: con más de una instancia de la app, dos personas pueden iniciar un turno en la misma conversación a la vez; ambos se guardan, en orden, y no se pierde nada.

**`0029_share_owner_admin` (experiencia de compartir snapshots).** Quien creó una conversación ahora ve y revoca un snapshot suyo hecho por un gerente del proyecto (`aips_source_owner_read`, `aips_source_owner_revoke`; esa persona no cambia nada más, y el `aips_share_guard` ahora deja que solo quien creó el propio enlace cambie su vigencia). La tarjeta de compartir del administrador lee y revoca enlaces mediante dos funciones SECURITY DEFINER, `aip_admin_list_shares` (solo metadatos: sin título, sin token, sin snapshot) y `aip_admin_revoke_share` (escribe solo `revoked_at`), ambas condicionadas a la flag de admin de la transacción (`app.is_admin`, definida solo después de la comprobación de admin de la app); a propósito **no hay política de admin sobre `shares`**, porque una política no puede ocultar la columna del snapshot. La `aipa_share_audit_insert` se reemplaza con una única rama añadida: quien creó la conversación puede registrar su propia acción `share.revoke` sobre la copia de un gerente, y ninguna otra acción `share.*` sobre ella (las demás acciones conservan el predicado de la 0027, así que no puede falsificar un `share.create` ni un `share.view` de un compartido ajeno). Solo DDL, sin datos. Su `down` elimina las dos políticas y las dos funciones por los nombres exactos y devuelve el guard y la política de auditoría a los cuerpos de la 0027: después, quien creó la conversación ya no ve el snapshot de un gerente y la tarjeta de admin no tiene a qué llamar. Rollback: `node scripts/migrate.mjs down --to 28`.

**`0027_shares` (núcleo de compartir y snapshot).** Crea `shares` y `share_recipients`, seis funciones `aip_*`, las políticas `aips_*`, cuatro triggers, y una política de INSERT en `admin_audit` (`aipa_share_audit_insert`), y reemplaza el cuerpo de `aipj_session_guard`. La traba de borrado de artefactos (`aips_session_owner_delete`, `aips_owner_delete_gate`) es de la `0026_artifact_audit` y no se toca. Su `down` elimina todo eso (por los nombres exactos que creó), **borra todos los enlaces y todos los snapshots** (y con ellos cualquier acceso en vivo, cuando el modo en vivo exista) y devuelve `aipj_session_guard` al cuerpo de la 0005; las filas `share.*` ya escritas en `admin_audit` se quedan. Las copias de los destinatarios ("Fazer minha cópia") se quedan, porque son conversaciones comunes. No hace falta nada antes: `migrate.mjs down --to 26` deshace solo ella; las políticas y el trigger de la 0026 se quedan.

**`0026_artifact_audit` (pestaña Artefactos).** El dueño de un artefacto es quien creó el chat de origen, sea quien sea el autor. Añade `aips_session_owner_delete` (una política permisiva de DELETE en las cuatro tablas de artefactos, para que el creador del chat borre el artefacto de otro miembro) y `aips_owner_delete_gate` (su gemela RESTRICTIVA: solo el creador del chat borra, incluso con SQL del rol de la app; el borrado del propio chat se propaga en cascada igualmente), un trigger `AFTER DELETE` (`aipa_artifact_deleted`, SECURITY DEFINER, search_path fijo) que escribe la fila `artifact.delete` de `admin_audit` para un borrado que realmente ocurrió, en la misma transacción (destino `artifact:<tipo>:<id>`, sin detalles), y la política `aipa_artifact_audit_insert`, que solo admite esa fila desde dentro del trigger, de modo que el rol de la app no puede escribir una por su cuenta. El actor de la auditoría se deriva siempre de `app.user_email` con el hash sin clave; nada de lo que fije quien llama llega a él (la forma con clave `h2:` de otras filas de auditoría no se usa en este evento). Solo DDL, sin datos y sin bloqueo más allá de las políticas y los triggers. El rollback es `node scripts/migrate.mjs down --to <versión anterior>`: elimina el trigger, la función y las políticas, incluida la compuerta (después solo el autor borra un artefacto otra vez) y conserva las filas `artifact.delete` ya escritas (la tabla es solo de inserción).

**`0020_sharing_hardening` (endurecimiento de los proyectos, D84).** Cambia la clave de `chat_genie_conversations` a
(sesión, space, usuario), añade las columnas de seed y los índices de la pestaña de artefactos (`CREATE INDEX` simple: tardan
segundos y bloquean brevemente las escrituras en esas cuatro tablas) y una política de INSERT en `admin_audit`
(`aipa_project_audit_insert`) para que un miembro escriba las filas `project.*` de su propia mutación. La clave primaria antigua
`(session_id, space_id)` no admite las filas de varios usuarios para el mismo space (la tabla no tiene clave primaria después de la
0020, solo el índice único por expresión; no añadas una), así que el `down` de la 0020 se niega mientras existan esas filas.

El destino del rollback es 19 y deshace **todas** las migraciones aplicadas por encima de 19, de la más nueva a la más antigua, cada
una en su propia transacción: no se detiene en la 0020. Hoy son `0030_live_sharing`, `0029_share_owner_admin`, `0028_uc_skill_prefs` (borra los modos de skills de UC de cada usuario y el registro de qué skill de UC guio cada respuesta), `0027_shares`, `0026_artifact_audit`, `0024_ds_owner_edits_global`, `0021_artifact_concurrency` y
`0020_sharing_hardening`; en 2.0.0 incluye también cualquier migración posterior. La `0019_model_removed` y todo lo anterior se
quedan. Las migraciones más nuevas se deshacen **antes** de que el runner llegue a la 0020, así que, si la 0020 se niega después,
ya no están: comprueba la precondición antes y empieza el rollback solo cuando se cumpla.

1. Comprueba, solo lectura, con la identidad que ejecuta `migrate.mjs` (el `down` de la 0020 hace la misma comprobación):

   ```sql
   SELECT session_id, space_id, count(*) AS conversations
     FROM ai_prism.chat_genie_conversations
    GROUP BY session_id, space_id
   HAVING count(*) > 1;
   ```

   Sin filas: pasa al paso 3. Con filas: haz antes el paso 2.
2. Como propietario, fuera de horario: `node scripts/migrate.mjs dedupe-genie-conversations`. Conserva una fila por (chat, space), primero la del creador del chat y, si no, la actualizada más recientemente; imprime solo conteos y es idempotente (si dudas, ejecútalo otra vez). Toma un lock `ACCESS EXCLUSIVE` en `chat_genie_conversations` y `chat_sessions` hasta el commit. Las filas que elimina son solo ids de hilo de Genie: el siguiente turno de ese usuario abre una conversación Genie nueva.
3. `node scripts/migrate.mjs down --to 19 --yes`. Las filas `project.*` ya escritas en `admin_audit` se quedan (la tabla es de solo inserción).
4. Recuperación, solo si el paso 3 aún se detiene en la 0020 (un segundo usuario escribió una conversación Genie después de la comprobación): las migraciones más nuevas que la 0020 ya están deshechas y, sin la `0024_ds_owner_edits_global`, la guarda de alcance de design systems que instaló también se ha ido. No dejes la base así: ejecuta `node scripts/migrate.mjs up`, que las reaplica (la 0020 sigue aplicada), y repite desde el paso 1.

### 6.5 Tokens y Lakebase

| Síntoma (log o respuesta) | Causa probable | Acción |
|---|---|---|
| HTTP 401 en `/api/*` | Token ausente o vencido | Generar un token nuevo y reintentar |
| HTTP 401 `{"code":"identity_mismatch"}` o `{"code":"invalid_token"}` | El correo del proxy no es el dueño del token, o el workspace rechazó el token (`server/identityBinding.ts`) | Si afecta a usuarios legítimos, define `IDENTITY_BINDING=warn` en el `env` de `app.yaml`, despliega y lee las líneas `identity-binding:` antes de volver a `enforce` |
| HTTP 503 `{"code":"identity_unverified"}` | El workspace no pudo verificar el token (`SCIM /Me` caído o lento) y la solicitud es una mutación o una ruta de admin (S-01) | Reintenta en unos 30 s; si persiste, revisa el workspace y el scope OBO. Las lecturas no se ven afectadas |
| HTTP 403 `{"code":"cross_site_request"}` | Escritura en `/api/*` desde otro origen (`server/csrfGuard.ts`) | Esperado para otro sitio. Si es la propia app, revisa que `DATABRICKS_APP_URL` y el `Host` que reenvía el proxy coincidan con la URL abierta en el navegador |
| HTTP 302 en la raíz o en el smoke ("redirect de login") | El proxy no aceptó la credencial | Verificar el profile/token y el acceso a la app |
| `External authorization failed` o SQLSTATE `28000` | Host de Lakebase incorrecto para este workspace | Revisar los recursos y la inyección de `PG_ENDPOINT`/`PGHOST` (ver el comentario en `app.yaml`). No fijar el host en `app.yaml` |
| `permission denied` en la base de datos | Los GRANT del SP todavía no se aplicaron, o no se reaplicaron después de una migración | Ejecutar `node scripts/migrate.mjs grants --role <SP>` como dueño de las tablas ([§6.4](#64-migraciones-de-la-base)); `deploy.sh`/`deploy.ps1` lo hacen después del smoke |
| `OAuth token does not have required scopes: genie` | Falta el scope OBO | Ajustar `user_api_scopes` en el **bundle** (el `app.yaml` no se aplica) y volver a consentir |
| `python tool setup failed` | Warehouse no disponible, grant de `CREATE FUNCTION` o scope `sql` faltante | El chat sigue sin la herramienta de Python; corregir la causa |

### 6.6 Proceso bloqueado o sin respuesta

1. `databricks apps get ai-prism -p <PROFILE>` y revisa el estado.
2. `databricks apps logs ai-prism -p <PROFILE>` y busca la última línea de
   `AI Prism listening on`.
3. Si el proceso está en pie pero sin respuesta, reinícialo con `stop`/`start` (§6.3) y
   ejecuta el smoke.
4. Si el problema vuelve tras el reinicio, sospecha de Lakebase. Revisa el endpoint en la
   consola (estado y CU) antes de tocar la app.

### 6.7 Diagnosticar un turno lento

El turno tiene varias partes con costos distintos:

- **Antes del primer token:** escritura del mensaje del usuario, lectura del historial
  (Lakebase), recuperación del historial por embedding (gateway), llamada al modelo. El
  evento `meta` sale justo después de escribir el mensaje del usuario. Si `meta` tarda, el
  cuello de botella es la base de datos. Si `meta` sale rápido pero el `token` tarda, son el
  modelo o una herramienta.
- **Durante la respuesta:** tools. Cada tool registrada tiene `duration_ms` en
  `chat_tool_calls` (consulta abajo). Los eventos SSE `tool_call` y `tool_progress` muestran
  el avance.
- **Después del último token:** el evento `done` solo sale después de embedding, indexación
  y título (`Promise.all` en `server/app.ts`). Un `done` tardío con la respuesta completa
  casi siempre viene de ahí, no del modelo.

**Qué tools son lentas.** Prefiere los traces: con la exportación de telemetría activada ([§3](#3-telemetría-opentelemetry)), cada span `tool.call` lleva su `duration_ms`, y leerlos no requiere acceso a filas de usuarios (ver *Por trace* más abajo).

Para leer `ai_prism.chat_tool_calls` directamente, debes saber qué hace row-level security a una conexión de operador. La tabla tiene row-level security forzado, y sus filas pertenecen a usuarios (directamente o a través de un proyecto). Por eso, una conexión sin identidad de usuario ve **0 filas, sin error**, incluso como dueño de la tabla, porque `FORCE` también obliga al dueño (migración 0003). Solo un superusuario o un rol con `BYPASSRLS` ve todas las filas. En Lakebase, la identidad que despliega, cuya credencial de base de datos usa `migrate.mjs` ([§6.4](#64-migraciones-de-la-base)), tiene `BYPASSRLS` ([performance.md §2.1](performance.md#21-preparación)). Todavía no existe un rol de diagnóstico de solo lectura más acotado.

1. Conéctate como la identidad que despliega, con las variables de conexión de [§6.4](#64-migraciones-de-la-base), y confirma que esa conexión omite row-level security:

   ```sql
   SELECT current_user, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user;
   ```

   Si ambos son `false`, detente. La consulta de abajo devolvería 0 filas, y eso no significaría que no hubo llamadas a tools. En una base local o de CI, usa el superusuario que la creó.
2. Ejecuta la agregación en una transacción de solo lectura. Selecciona solo estas columnas: `arguments` y `result` guardan contenido de usuarios y no hacen falta para diagnosticar la latencia.

   ```sql
   BEGIN READ ONLY;
   SELECT tool_name, status, count(*) AS calls,
          percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95_ms,
          max(duration_ms) AS max_ms
   FROM ai_prism.chat_tool_calls
   WHERE created_at >= now() - interval '24 hours'
   GROUP BY tool_name, status
   ORDER BY p95_ms DESC NULLS LAST
   LIMIT 20;
   COMMIT;
   ```

No obtengas las filas de ninguna otra manera:

- nunca con las credenciales del service principal de la app;
- nunca definiendo los ajustes de transacción de la app. `app.user_email` lee los datos de un usuario como ese usuario. `app.is_admin` no abre ninguna fila por usuario. `app.maintenance` pertenece al barrido de retención y solo abre chats personales vencidos, no las llamadas a tools;
- nunca con `ALTER TABLE … NO FORCE ROW LEVEL SECURITY`: toma un lock `ACCESS EXCLUSIVE` que retiene todas las solicitudes de chat hasta el commit.

Esta conexión omite todas las políticas. Úsala solo para esta consulta y las verificaciones de [§6.10](#610-roles-y-row-level-security), y nunca para el tráfico de la aplicación.

Para la latencia del gateway de una respuesta específica, une `system.serving.endpoint_usage`
con `system.ai_gateway.usage` por `databricks_request_id = request_id` (la misma unión del
dashboard `ai-ops`). Hay un retraso de ingestión de unos minutos.

**Por trace** (con la exportación de telemetría activada, §3): toma el `request_id` del evento SSE
`meta` o del encabezado `x-request-id` de la respuesta, busca en `otel_spans` el span `chat.turn`
con ese `request_id` y lee sus hijos por `trace_id`. Cada `llm.call` es una ronda del modelo (o
una diapositiva de un deck, el título, el clasificador de intención), cada `tool.call` una tool
con su `duration_ms`; el intervalo entre ellos es tiempo en la base de datos o en el servidor. Un
`chat.turn` con `status = 'cancelled'` lo detuvo el usuario o una conexión caída: sus llamadas al
gateway y a las tools se cancelaron y no se guardó nada.

### 6.8 Retención, instrucciones de la organización y registro de auditoría de admin

Los admins definen dos ajustes de la organización con `PUT /api/admin/settings` (guardados en
`app_settings`, migración 0007):

- `retentionDays`: `0` = desactivada (el valor por defecto), o de 1 a 3650. Una conversación
  cuya **última actividad** es más antigua que eso se borra con
  todo su contenido: mensajes, llamadas a herramientas, embeddings, compactaciones, hilos de
  Genie, decks, hojas de cálculo, documentos e imágenes. Las filas de costo de `usage_ledger`
  se quedan (su `session_id` pasa a `NULL`), así el dashboard de costos conserva el historial.
  Los archivos de imagen del UC Volume se borran después de las filas de la base.
  La última actividad es la más reciente entre: la actualización de la propia conversación
  (`chat_sessions.updated_at`, que cada mensaje nuevo y cada guardado en el estudio actualizan), su mensaje más nuevo y la
  última edición de sus decks, hojas de cálculo y documentos. Una conversación con cualquiera
  de ellos dentro del período se conserva, incluidas las que tienen un `updated_at`
  desactualizado de antes de esta versión.
- `orgInstructions`: hasta 8.000 caracteres, añadidas a cada turno como un mensaje de sistema.
  Un valor vacío lo elimina. Las demás instancias de la app ven el cambio en menos de un
  minuto.

**El barrido** (`server/retention.ts`) no tiene temporizador, así que una app inactiva nunca despierta
su base de datos: la primera solicitud autenticada después de una hora inicia la ronda de
mantenimiento en segundo plano (`server/maintenance.ts`; los barridos de retención, de chats
temporales, de recursos compartidos y de turnos), nunca en el camino de esa solicitud, y un sello
guardado más un advisory lock hacen que N instancias inicien una sola ronda. El barrido de retención
en sí se ejecuta como máximo una vez al día entre todas las instancias. `RETENTION_SWEEP=off` apaga la ronda. Se ejecuta
dentro de un `pg_try_advisory_xact_lock`: si una segunda instancia lo intenta mientras otra
lo ejecuta, lo omite y registra `retention sweep: skipped (locked)`. Cada ejecución registra
una línea con sus conteos, por ejemplo `retention sweep: done sessions=12 users=3 images=4
files_deleted=4 files_failed=0 retention_days=90`, y escribe una fila `retention.sweep`
(actor `system`) en el registro de auditoría. Una conversación con un turno en curso en esta
instancia queda para la próxima ejecución. `files_failed` cuenta los archivos de imagen que no
se pudieron borrar. Quedan huérfanos en el volumen y no se reintentan. Una ejecución borra como máximo 100.000
conversaciones, en sentencias de 500. Un acumulado mayor registra `capped=true`, y las
siguientes ejecuciones diarias lo terminan.

- **Desactivarlo durante un incidente:** defina la variable de entorno `RETENTION_SWEEP=off` en
  la app y reiníciela. El ajuste sigue guardado, así que el barrido vuelve cuando se quita la
  variable.
- **Ver la última ejecución:** `GET /api/admin/settings` devuelve `retentionLastSweepAt`, y
  `GET /api/admin/audit` lista las filas `retention.sweep` con sus conteos.
- **Reduzca la retención con cuidado:** pasar de 365 a 30 días borra, en la siguiente
  ejecución, toda conversación inactiva desde hace más de 30 días. No se puede deshacer. El
  point-in-time restore de Lakebase es la única vuelta atrás.

El barrido no tiene identidad de usuario: su transacción define `app.maintenance = 'on'`
(local a la transacción), y las políticas de row-level security de la 0007 le dejan ver y
borrar **solo** conversaciones ya vencidas, y leer las rutas de imagen de esas conversaciones.
Una transacción con usuario (toda petición) nunca obtiene ese acceso.

**Registro de auditoría.** Cada mutación de admin escribe una fila en `admin_audit` en la misma
transacción que el cambio: admins, catálogo MCP, política de herramientas, alcance de
plantilla, edición y borrado de plantillas y skills globales, endpoints de modelo (incluida la
carga inicial) y los ajustes de arriba. Una fila tiene `at`, `actor_hash`, `action`, `target`
y `details`. `actor_hash` es un hash del e-mail, nunca el e-mail. **Con `APP_AUDIT_HASH_KEY` definida** es
`h2:` + 12 hex de un HMAC con ese secreto, y **no** es igual al `user_hash` de los logs
(§2), a propósito: la tabla de auditoría no se puede contrastar con una lista de e-mails sin el secreto.
Sin la clave (y en las filas escritas antes del 2026-11-19) es el mismo hash de 12 caracteres sin sal
que `user_hash`, y una fila se une con sus líneas de log por ese valor. Un destino que es un usuario
se hashea igual. Para buscar a una persona conocida en ambas fuentes, o para vincular una fila con una
petición, sigue [security-threat-model.md §6.1](security-threat-model.md#61-correlacionar-la-traza-de-auditoría-con-los-logs).
Mantén la misma clave entre despliegues: tras un cambio de clave, las filas antiguas ya no coinciden con
los hashes nuevos. Una clave ausente registra un aviso en el arranque (`APP_AUDIT_HASH_KEY is not set`);
cómo configurarla se describe en `bundle/optional/audit-hash-key-secret.yml.example`. Para el rol de
la app la tabla solo admite inserciones
(ninguna política de update o delete, y esos privilegios están revocados).
`GET /api/admin/audit?limit=50&cursor=<nextCursor>` la pagina de la más nueva a la más antigua
(como máximo 200 filas por página). `migrate.mjs down` por debajo de la versión 7 borra la
tabla: expórtela antes si necesita conservarla.

### 6.9 Sondear qué modelos admiten esfuerzo de razonamiento

La flag `reasoning` de un modelo del catálogo (`server/llm.ts`, `MODELS`) activa el control
**Esfuerzo de razonamiento** en la lista de modelos. Solo se define con evidencia: ejecuta la sonda
en el workspace donde haces el deploy cada vez que añadas un modelo o cambie el gateway.

```bash
node scripts/probe/reasoning-effort.mjs --profile <databricks-cli-profile> \
  [--models id1,id2] [--shape auto|openai|anthropic|anthropic-budget|gemini] \
  --out /path/outside/the/repo/reasoning-effort-probe.json
```

Para cada modelo de chat curado, envía cinco solicitudes pequeñas y sin streaming (sin tools,
`max_tokens` 2048, una pregunta corta que exige razonar): una sin el parámetro, una para cada uno de
`low`, `medium` y `high`, y una con un valor inválido como control negativo. Escribe una fila por
solicitud (`model`, `shape`, `level`, `accepted`, `status`, `usage`, `error` truncado) en `--out` e
imprime una tabla. Solo llama a `serving-endpoints/chat/completions`; no crea, cambia ni borra nada.
El token sale de `databricks auth token` y nunca se imprime ni se guarda. Es una herramienta manual
y nunca se ejecuta en la CI.

Define la flag en un modelo cuando `low`, `medium` y `high` se aceptan **y** el valor inválido se
rechaza (el endpoint valida el campo, así que la aceptación es real), y hay un efecto visible en el
uso o documentado por el proveedor. `param` es el formato de cuerpo que se aceptó: `openai`
(`reasoning_effort`), `anthropic` (`thinking: adaptive` más `output_config.effort`),
`anthropic-budget` (`thinking.enabled` con presupuesto de tokens) o `gemini` (`thinking_config`).

### 6.10 Roles y row-level security

Un único rol de Postgres atiende a todos los usuarios (decisión D1): el service principal de la app.
No es dueño de ninguna tabla y no tiene `BYPASSRLS`. Toda tabla de la app en el schema `ai_prism` tiene
row-level security habilitado y forzado (migración 0003; `project_members` es la única excepción
documentada, ver [security-threat-model.md TB9](security-threat-model.md#3-fronteras-de-confianza)). La
identidad del usuario llega a las políticas por transacción: `withTx` (`server/db/pool.ts`) define
`app.user_email`, `app.is_admin` y `app.user_groups` con `set_config(..., true)` (local a la transacción),
así que una consulta sin identidad no ve ninguna fila. Las tablas pertenecen al rol `NOLOGIN`
`ai_prism_owner`; el despliegue le da al SP la membresía en él solo durante la ventana de traspaso
(`prepare` … `up --role`).

Verificaciones de rutina (como dueño de la tabla, con las variables de conexión de [§6.4](#64-migraciones-de-la-base)):

```bash
# versions applied, pending or changed
node scripts/migrate.mjs status

# re-apply the least-privilege grants (idempotent) after a migration or a permission denied
node scripts/migrate.mjs grants --role <app SP client id>
```

```sql
-- the app role must have rolbypassrls = false and rolsuper = false
SELECT rolname, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = '<app SP client id>';

-- tables of the app schema WITHOUT forced row-level security (expected: project_members and schema_migrations)
SELECT c.relname
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'ai_prism' AND c.relkind = 'r' AND NOT (c.relrowsecurity AND c.relforcerowsecurity);

-- the SP must not be a member of the owner role once the deploy has finished
SELECT pg_has_role('<app SP client id>', 'ai_prism_owner', 'member');   -- expected: false
```

| Síntoma | Significado | Acción |
|---|---|---|
| Un usuario ve una lista vacía que debería tener filas | La petición se ejecutó sin identidad (una ruta fuera de `withTx`), o el usuario no es el dueño | Revisa la línea de log de ese `request_id`; la prueba de lint `server/rls.test.js` ("no withClient( call outside server/db/pool.ts") debería haber detectado una ruta nueva |
| `permission denied` para el SP | Los grants no se aplicaron después de una migración | `migrate.mjs grants --role <SP>` como dueño ([§6.5](#65-tokens-y-lakebase)) |
| 503 `service_unavailable` y la línea de log `lakebase: per-user fallback refused` | El service principal no está disponible y el rol del fallback por usuario es superusuario o tiene `BYPASSRLS` (la identidad que despliega). La app falla cerrada en lugar de correr fuera de las políticas (G15) | Restaura el service principal ([§6.5](#65-tokens-y-lakebase)). No hay configuración para desactivar la revisión |
| La consulta `pg_has_role` devuelve `true` | La ventana de traspaso sigue abierta (un despliegue se detuvo a mitad de camino) | `node scripts/migrate.mjs close --role <SP>` |

Nunca ejecutes tráfico de la aplicación como `ai_prism_owner` ni como un rol con `BYPASSRLS`: las
políticas dejarían de aplicarse. Las migraciones de datos que deben leer las filas de todos los
usuarios (`migrate.mjs backfill-usage`) se ejecutan solo como dueño, a mano.

### 6.11 De las alertas a las acciones

| Alerta ([§5.2](#52-reglas-de-alerta-propuestas)) | Primer comando | Después |
|---|---|---|
| A1 falla el smoke posterior al despliegue | La tabla de salida de `npm run smoke`; `databricks apps logs ai-prism -p <PROFILE>` | Haz rollback ([§6.2](#62-rollback)); no liberes tráfico |
| A2 más de 5% de 5xx o errores de login | `databricks apps logs ai-prism -p <PROFILE>` y filtra por `status` ≥ 500 (cada línea es JSON: `route`, `status`, `request_id`) | Tabla de tokens/Lakebase ([§6.5](#65-tokens-y-lakebase)); una ruta lenta: [§6.7](#67-diagnosticar-un-turno-lento) |
| A3 `lakebase: service-principal login unavailable` | `databricks apps get ai-prism -p <PROFILE>` y el estado del endpoint de Lakebase en la consola | [§6.5](#65-tokens-y-lakebase), luego [§6.6](#66-proceso-bloqueado-o-sin-respuesta) |
| A4 Lakebase en 16 CU durante 15 min | Consola de Lakebase (CPU, conexiones) | Revisa [§6.7](#67-diagnosticar-un-turno-lento) por una consulta lenta; sube el techo solo después de medir ([§7](#7-escala-y-límites-conocidos)) |
| A5 costo diario por encima de 2× el promedio de 7 días | Dashboard `ai-costs`: usuario y endpoint | Si es un solo usuario: revisa `GET /api/admin/audit` por un cambio reciente de modelo o de política, luego el volumen del usuario; considera el presupuesto por usuario o grupo en el AI Gateway (G4) |
| A6 volumen de usuarios por encima de lo esperado | Dashboard `ai-ops`, pestaña por usuario | Igual que A5; el rate limit por proceso (429) no es un tope de costo |
| Falta la fila de retención | `GET /api/admin/settings` (`retentionLastSweepAt`) y la línea de log `retention sweep:` | [§6.8](#68-retención-instrucciones-de-la-organización-y-registro-de-auditoría-de-admin); `RETENTION_SWEEP=off` es el kill switch |

### 6.12 Contexto del proyecto en el turno

Cada turno de una conversación en un proyecto lleva las instrucciones del proyecto (siempre completas) y sus
archivos, hasta un presupuesto de tokens (`server/domains/projects/projectContext.ts`, ADR 0013).

- `PROJECT_CONTEXT_FILES_MAX_TOKENS` (por defecto `32000`, de `0` a `120000`): el presupuesto de archivos por
  turno. `0` apaga los archivos y mantiene las instrucciones. Es el interruptor de los archivos y la perilla
  del costo: los tokens se cuentan de forma conservadora (ASCII 0,5 token por carácter), y el costo aparece
  por turno en `usage_ledger` (`prompt_tokens`, `cache_read_tokens`); las rondas de herramienta dentro de un
  turno leen el texto del proyecto del caché de prompt.
- Los archivos por encima del presupuesto se nombran al modelo y los marca `GET /api/projects/:id/files`
  (`context: "excluded"`). Si ocurre en más de cerca del 20% de los proyectos activos, es la señal para
  construir recuperación sobre los archivos.
- Una lectura más lenta que 1,5 s, o que falla, se registra como `project context: read failed` y el turno
  sigue sin el proyecto. La lectura también lleva un límite de tiempo en el servidor justo debajo de ese
  valor, así que Postgres cancela la consulta lenta y la conexión vuelve al pool. Una racha constante de esto
  apunta a la base de datos.
- La migración `0009_project_context` añade `project_files.context_tokens` y `chat_messages.sent_by` (sellado
  por un trigger a partir de la identidad de la transacción). Requiere al dueño de la tabla y no toma locks
  largos. `migrate.mjs down --to 8` quita las dos columnas, y la autoría guardada se pierde.

### 6.13 Búsqueda de sesiones con candidatos HNSW (`SEARCH_VECTOR_ANN`)

La búsqueda de la barra lateral (`GET /api/search`, `searchSessionsByVector` en `server/db.ts`) ordena las
sesiones por la mejor coincidencia entre los vectores de sus mensajes. Por defecto es un barrido exacto de los
vectores de quien consulta, bajo RLS, y crece con lo que la persona ha escrito (unos 0,5 s con 70.000 vectores).

- `SEARCH_VECTOR_ANN=on` (apagado por defecto, se lee una vez al iniciar, cualquier otro valor es apagado) hace
  que la búsqueda parta del índice `idx_msg_emb_hnsw`: lee los `K = max(400, limit*20)` mensajes más cercanos
  entre las sesiones de quien consulta, los agrupa por sesión y, cuando pocas sesiones enormes ocuparon todo el
  `K`, lee más rondas que omiten las sesiones ya encontradas (como máximo 8). Ajusta `hnsw.ef_search` y
  `hnsw.iterative_scan` con `SET LOCAL`, así que nada se filtra al pool. El alcance (sesiones propias,
  pertenencia a proyecto, sin chats temporales) y la forma del resultado son los de la consulta exacta.
- Nunca confía en una ronda corta: el barrido HNSW es aproximado y puede devolver menos filas de las pedidas
  aunque queden filas elegibles. Cuando las rondas no pueden demostrar que están completas (cualquier ronda corta o
  vacía, aunque tenga `limit` sesiones, o el tope de 8 rondas alcanzado con menos de `limit` sesiones por encima del piso de similitud), esa
  llamada la responde la consulta exacta, y una línea de log en nivel debug (sin datos de usuario) lo indica.
  Quien tiene pocos vectores acaba casi siempre en la ruta exacta, que es barata para esas personas.
- Requiere pgvector 0.8 o superior (barrido iterativo). Con una versión anterior la app registra una vez
  `SEARCH_VECTOR_ANN=on needs pgvector 0.8 or newer` y mantiene la consulta exacta.
- Medido con 100.000 embeddings reales (75 preguntas fuera del corpus, con un rol sin `BYPASSRLS`): para quien
  tiene 70.000 vectores la consulta exacta tardó p50 483 ms y la ruta HNSW p50 51 ms, con solapamiento del
  top-20 de sesiones medio 0,997 (p5 0,95, mínimo 0,95): cerca de 1 consulta de cada 19 cambia una sesión al
  final de la lista. Quien tiene pocos vectores recibe un plan exacto de todos modos. Ejecute
  `scripts/bench/q5-ann.mjs` en una rama desechable con sus datos antes de activarlo.
- Apagado por defecto y sin migración: apagarlo de nuevo es quitar la variable. El índice permanece.

### 6.14 Ejecuciones sin supervisión: identidad

Un agente programado ejecuta un turno de chat sin nadie frente al teclado. Esta subsección dice de quién es la
identidad de cada parte de esa ejecución. El programador (`server/domains/schedules/index.ts`) inicia el núcleo de la ejecución (`server/domains/schedules/run.ts`,
`runTurnHeadless` en `server/domains/chat/turn.ts`) solo con `AGENTS_ENABLED=1`; sin la variable nada lo inicia, las rutas de
agentes responden 404 `agents_disabled` y la interfaz queda oculta. Las tres rutas interactivas de turno se comportan
exactamente como antes. Activar, monitorear y revertir: [6.15](#615-agentes-programados-activar-permisos-monitorear-desactivar-revertir).

| Capa | Identidad en una ejecución sin supervisión |
|---|---|
| Llamadas al modelo, herramientas, MCP | el service principal de la app (su token es el `req.token` de la ejecución); `withRunIdentity({ runAs: 'app_sp' })` envuelve toda la ejecución |
| Chat, mensajes y artefactos de la ejecución | la identidad de seguridad por fila **del dueño**, así que las filas son exactamente las del dueño, como si él hubiera enviado el mensaje |
| Costo | el taxímetro del dueño: filas del ledger con `kind = 'scheduled'` y el chat de la ejecución; la llamada al gateway lleva `usage_context.ai_prism_run_kind = 'scheduled'`, `ai_prism_agent_id` y `ai_prism_agent_run_id` (nunca un correo) |

Lo que una ejecución puede hacer: crear un chat nuevo para el dueño, escribir los mensajes, las llamadas a
herramientas y los artefactos de ese chat, leer la plantilla de presentación y el modelo de imagen elegidos por el
dueño y llamar al modelo y a las herramientas admitidas.

Lo que una ejecución no puede hacer (cada punto tiene prueba):

- Leer los otros chats del dueño (sin recuperación de historial; el chat es nuevo) ni usar memorias, contexto de
  proyecto, skills propias o el clasificador de intención. Los proveedores de contexto y los hooks de finalización
  se omiten salvo que se registren con `{ headless: true }`; ninguno lo está en esta versión.
- Usar cualquier credencial por usuario. En una ejecución `app_sp`, los puntos de entrada de conexión personal
  fallan cerrados con `sp_no_user_credentials`: un servicio MCP que no sea de la clase `databricks`, las
  conexiones adoptadas por el dueño y el calentamiento de MCP. La admisión rechaza los servicios `per_user`,
  `shared` y `unverified` y `web_search` cuando la política de la organización lo apaga, y vuelve a comprobar el
  modelo, antes de que la ejecución cree nada.
- Usar la herramienta Python integrada, ni una capacidad que el agente no listó (un prompt que menciona una
  presentación no concede `artifact:deck`).

**Gobernanza de datos.** `genie_one` y los servicios MCP de la clase `databricks` se ejecutan con los permisos de
Unity Catalog **del service principal**, no del dueño. Un agente puede, por tanto, ver datos que el dueño no ve, si
al service principal se le concedieron, y no ver datos que el dueño sí ve, si no. Conceda al service principal solo
datos que todo dueño de agente pueda ver. Este trabajo no añade ningún permiso.

**Detener una ejecución.** Un timeout, el tope de costo por ejecución y un apagado abortan el turno en el siguiente
límite de llamada. El gasto ya ocurrió, así que las filas del ledger del turno se escriben (solo se descartan
cuando una persona cancela un chat interactivo) y la respuesta parcial se guarda con un aviso. Un modelo sin precio
se limita a 200.000 tokens en lugar de dólares y se marca `unpriced`.

**Códigos de resultado.** Una ejecución guarda un código, nunca el texto de un mensaje. Permanentes (la
programación se desactiva de inmediato): `approval_expired`, `approval_changed`, `tool_not_admitted`,
`model_not_allowed`, `sp_model_denied`, `sp_no_user_credentials`, `owner_permission_denied`. Transitorios (tres
seguidos la desactivan): `sp_unavailable`, `gateway_error`, `timeout`, `lease_lost`, `lease_expired`, `db_error`.
Ninguno de los dos: `cost_cap` y `shutdown`.

### 6.15 Agentes programados: activar, permisos, monitorear, desactivar, revertir

Lo que sigue se observó en un workspace real el 2026-11-23 (dos apps construidas del mismo commit, ligadas a una rama
desechable de Lakebase y a una base de datos, en el papel de dos réplicas). La evidencia se conserva con el cambio que
introdujo esta sección; lo que este runbook no pudo observar está marcado como **no verificado**.

**Activar (dos interruptores, se necesitan los dos).**

1. El operador define `AGENTS_ENABLED` como `'1'` en `app.yaml` (las líneas comentadas ya están) y republica la app. Sin eso el
   programador no arranca y `GET /api/agents/status` responde `{ "enabled": false, "reason": "env_off" }`.
2. Un administrador activa la función en Configuración (o `PUT /api/admin/agents/settings` con `{ "enabled": true }`).
   Hasta entonces el estado es `admin_off`, y un agente aprobado no puede activarse (`agents_setting_off`).

El dueño escribe el agente y lo envía, un administrador aprueba la definición exacta (`expectedHash`) y el dueño lo
activa. El primer slot programado es la próxima hora del reloj tras la activación (un agente por hora, en el minuto 0,
activado a las 04:03 UTC recibió `next_run_at` 05:00 UTC). **Ejecutar ahora** encola una ejecución manual que se toma en
aproximadamente un segundo.

**Permisos.** El agente se ejecuta como el service principal de la app, así que el service principal (no el dueño) necesita:

- Su rol en Lakebase y los permisos de la app (los mismos que la propia app; nada extra).
- Permiso para llamar al modelo del agente. En el workspace de prueba el service principal llamó al endpoint
  pay-per-token `databricks-claude-haiku-5-5` mediante `chat/completions` **sin ningún permiso extra y sin recurso de
  serving endpoint declarado en la app**. Otro workspace puede restringir el endpoint; una ejecución que termina en
  `sp_model_denied` es la señal, y la solución es dar al service principal de la app `CAN_QUERY` en ese endpoint (ese
  permiso **no se ejercitó** en la prueba).
- Los datos que una herramienta `genie_one` o `mcp:` de clase `databricks` deba ver: la ejecución usa los permisos del
  service principal, no los del dueño (véase 6.14). Dele solo datos que todo dueño de agente pueda ver.

**Lo que se midió (agente por hora, 3 slots programados, dos apps).**

| Verificación | Observado |
|---|---|
| Una ejecución por slot | Slots 05:00, 06:00 y 07:00 UTC: 3 filas en `agent_runs` con `trigger = 'schedule'`, 3 `slot_at` distintos. Las ejecuciones de las 05:00 y las 07:00 las tomó la app B, la de las 06:00 la app A (B estaba detenida en esa); ningún slot se ejecutó dos veces |
| Identidad | El gateway registró al service principal de la app como solicitante de cada ejecución, con `usage_context` `ai_prism_run_kind = scheduled`, `ai_prism_agent_id`, `ai_prism_agent_run_id` y `ai_prism_app` (sin correo). `system.serving.endpoint_usage` mostró las filas aproximadamente una hora después de las llamadas; vuelva a comprobar antes de concluir que no hay nada |
| Costo | Una fila del ledger por ejecución con `kind = 'scheduled'`, el correo del dueño y el chat de la ejecución (`session_id`); el taxímetro (`GET /api/usage/summary`) las incluyó. Un prompt mínimo en el modelo más barato del catálogo costó 0,00022 USD por ejecución |
| Auditoría | `admin_audit` tiene filas `agent.approve`, `agent.run.start` y `agent.run.finish`. Campos vistos en `details`: la fila de aprobación tiene `days`, `hash` y `expiresAt`; la de inicio de la ejecución tiene `runId`, `slotAt` y `trigger`; la de fin tiene `runId`, `status`, `trigger`, `disabled` y `errorCode`; `target` es `agent:<id>`. Ninguna fila lleva texto de mensaje (la fila de auditoría del propio revoke no se recogió) |
| MCP personal | Un servicio de clase `per_user` se rechaza al guardar el agente (`mcp_class_refused`); un servicio `shared` o ausente da `mcp_not_in_catalog`; una referencia al estilo de conexión personal da `tool_unknown`. Forzar la fila por fuera de la API tampoco funciona: un `UPDATE` que puso un servicio `per_user` en la definición de un agente aprobado (incluso como la identidad admin sin usuario) devolvió la fila a `draft` con la aprobación limpia, y ejecutar ahora respondió `409 not_approved` sin crear ejecución. La ruta `sp_no_user_credentials` en tiempo de ejecución **no** se ejercitó en vivo |

**Una réplica que se detiene a mitad de una ejecución.** Detener una app que sostenía una ejecución no escribió una fila
`cancelled/shutdown`: la fila quedó `running` hasta que la lease (120 s) expiró **y** una réplica superviviente despertó.
Ese despertar no es inmediato: el programador duerme hasta `AGENT_SCHEDULER_MAX_SLEEP_MS` (por defecto 15 minutos; el
retraso observado es coherente con ese sueño, pero la causa no se aisló), y la ejecución se registró como
`failed/lease_expired` 14 minutos y 48 segundos después de empezar. No se repitió, y el slot siguiente se ejecutó en la
app superviviente. Dos consecuencias para el operador: una fila de ejecución puede figurar como `running` hasta unos 15
minutos después de que la app murió (reducir `AGENT_SCHEDULER_MAX_SLEEP_MS` debería acortarlo; no probado), y la llamada
al modelo en curso fue cobrada por el gateway (3.145 tokens de salida en `system.serving.endpoint_usage`) pero no escribió
fila en el ledger, así que el taxímetro subestima el gasto de una ejecución interrumpida. `lease_expired` cuenta para la
desactivación tras tres fallos seguidos.

**Lakebase se suspende: no demostrado.** El endpoint tenía el tiempo de suspensión por defecto del bundle (`600s`). De
05:18 a 05:55 UTC (37 muestras de un minuto, solo llamadas del plano de control, ningún agente por ejecutar) informó
`ACTIVE` en todas, más que el tiempo configurado. El programador corría en una app y una pestaña del navegador abrió esa
app a las 05:42 y a las 05:56, así que la prueba de "se suspende entre verificaciones" **no** se obtuvo: las lecturas
periódicas del programador o la pestaña lo mantuvieron despierto, y no se separaron. Presupueste el cómputo de Lakebase
como si no escalara a cero mientras una app con `AGENTS_ENABLED=1` esté en marcha, hasta que una medición limpia diga lo
contrario.

**Monitorear.** El programador registra una línea por toma y por resultado de ejecución. En la base de datos (como el rol dueño):

```sql
-- las ejecuciones del último día
SELECT id, agent_id, trigger, slot_at, status, error_code, started_at, finished_at, cost_usd
  FROM ai_prism.agent_runs WHERE created_at > now() - interval '1 day' ORDER BY id DESC;
-- lo que el programador escribió en la auditoría
SELECT at, action, target, details FROM ai_prism.admin_audit WHERE action LIKE 'agent.%' ORDER BY id DESC LIMIT 50;
```

y para el lado facturado (las tablas de uso tienen un retraso de aproximadamente una hora):

```sql
SELECT request_time, requester, usage_context
  FROM system.serving.endpoint_usage
 WHERE usage_context['ai_prism_run_kind'] = 'scheduled' AND request_time > current_timestamp() - INTERVAL 1 DAY;
```

**Desactivar y revertir, de lo menos a lo más drástico.**

1. Revocar o desactivar un agente: el revoke de un administrador pone `enabled = false`, limpia `next_run_at` y registra
   `disabled_reason = 'revoked'` al instante (visto en la respuesta de la API). Que el slot siguiente **no** se ejecutó
   **no se verificó**: la base de datos desechable expiró antes de poder leer el slot de las 08:00 UTC.
2. Apagar la función en Configuración (suave: no se toma ni se activa nada nuevo).
3. Quitar `AGENTS_ENABLED` y republicar (duro: sin programador, las rutas responden 404).
4. Volver a la versión anterior; el esquema permanece. La migración `0015_agents` hacia abajo borra todas las definiciones
   y ejecuciones y **no** es una reversión de rutina.

### 6.16 MCP Apps: lo que mostró la verificación en vivo

MCP Apps está apagado hasta que un administrador lo activa (`docs/mcp-apps.md`). El 2026-11-23 una app de prueba construida
del mismo commit se publicó en un workspace y se verificó a través del proxy de Databricks Apps y del Unity AI Gateway. Parte
de la pregunta se respondió; el resto está marcado como **no verificado**.

| Pregunta | Resultado |
|---|---|
| ¿El Unity AI Gateway reenvía la capacidad `extensions`, el `_meta` de las herramientas y `resources/read` de un servidor MCP App? | **Sí, los tres.** Un servidor MCP App de prueba (alojado como Databricks App, registrado como servicio MCP de Unity Catalog sobre una conexión OAuth M2M) recibió `initialize` con `extensions["io.modelcontextprotocol/ui"].mimeTypes = ["text/html;profile=mcp-app"]`, `tools/list` conservó `_meta.ui.resourceUri` y `visibility`, y `resources/read` devolvió el HTML `text/html;profile=mcp-app`. El montaje exigió un permiso: el service principal de la propia app de prueba necesita `CAN_USE` en esa app, o el proxy de Apps responde 401 y el gateway informa `-32006` |
| ¿La app puede capturar una View de ese servicio? | **No con este montaje.** El servicio usa una conexión OAuth M2M, así que su credencial es una identidad compartida; la regla de admisión de la app lo clasifica `shared` (aquí `unverified`, porque sus metadatos no se pudieron leer) y no ofrece al modelo ninguna de sus herramientas, y un turno de chat que pidió la herramienta respondió que no estaba disponible. Hace falta un servicio con credencial por usuario o con la propia identidad Databricks de quien llama para ver la captura de punta a punta; no se intentó |
| ¿El proxy de Apps conserva nuestros encabezados de respuesta? | **Sí, para la View.** Se almacenó un registro de View (insertado en la base de datos de prueba, porque la credencial M2M del fixture impide que un turno de chat capture una) y se abrió en Chromium headless dentro de un iframe `sandbox="allow-scripts allow-forms"` a través del proxy de Apps. La respuesta fue `200` (la ruta responde 400 sin `Sec-Fetch-Dest: iframe`, así que el navegador lo envió) y su `Content-Security-Policy` (que empieza por `sandbox allow-scripts allow-forms; default-src 'none'; ...; frame-ancestors 'self'`), `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`, `Permissions-Policy`, `Cache-Control: no-store` y `Content-Type` fueron idénticos, byte a byte, a lo que calcula el propio código de la app para ese registro; el `Content-Security-Policy-Report-Only` de toda la app no apareció en la View, como se pretendía. El proxy no añadió ningún encabezado de seguridad; `X-Content-Type-Options: nosniff` también estaba presente (su origen, proxy o middleware global de la app, no se aisló). Desde dentro del marco, `window.parent.document` lanzó un `SecurityError` |

**Alojar un servidor MCP en Databricks Apps.** La conexión de Unity Catalog que está delante del servidor se autentica como un
principal; ese principal necesita `CAN_USE` en la Databricks App que aloja el servidor. Con una conexión OAuth M2M ese
principal es el service principal de la propia app anfitriona, que **no** está en la lista de acceso de la app por defecto:
dele `CAN_USE` en esa app, o el proxy de Apps responde 401 y el gateway informa `-32006` ("rechazó la credencial de esta
conexión"). Visto en vivo; el permiso lo resolvió.

**Desenlace.** El gateway reenvía lo que MCP Apps necesita y el proxy no toca los encabezados de la View, así que no hace falta
ni el desenlace "sale apagado porque el gateway no reenvía" ni el origen de sandbox dedicado. La función sigue saliendo apagada
por defecto, como se diseñó. Lo que esta verificación no cubrió: capturar una View en un turno de chat real (exige un servicio
con credencial por usuario o con la identidad Databricks de quien llama) y la View ejecutando su puente dentro de una conversación real.

---

### 6.17 CSP de salida (2.0.0): permitir un origen, interruptor de emergencia, leer los logs

Desde la 2.0.0 el navegador carga imágenes, fuentes, estilos, medios, conexiones y frames solo desde la propia app (más `data:` y `blob:`). Un texto que el modelo o una herramienta escribe en una respuesta, documento o deck (`![x](https://host/p.png?d=<datos>)`) ya no puede hacer que el navegador llame a un host externo sin ningún clic. Las versiones anteriores a la 2.0.0 no tienen esta protección: la respuesta a "¿estamos expuestos?" es **actualizar a la 2.0.0**.

**Permitir un origen (un design system que de verdad usa una fuente o imagen remota).**
- **Tarjeta de admin, sin nuevo deploy:** Configuración > Administradores > *Orígenes externos de recursos*. Agregue un origen `https://host[:puerto]` (sin comodín, ruta, dirección IP ni host de Databricks) y guarde. El cambio llega a todas las réplicas en unos 15 s y vale para las páginas cargadas después. Cada cambio queda en la traza de auditoría de admin (`egress.settings`).
- **`app.yaml`, para infraestructura como código:** `EXTERNAL_ASSET_ORIGINS` (orígenes separados por espacio o coma). Es un piso: la tarjeta suma a él y no puede quitarlo. Una entrada inválida se descarta, nunca se emite.
- Un origen permitido abre **solo** `img-src`, `font-src` y `style-src`. Nunca abre `connect-src`, `media-src`, `frame-src`, `default-src` ni `script-src`. Todo lo que un origen permitido recibe en una URL puede leerlo quien lo opera; agregue solo hosts que su organización controla, nunca alojamiento compartido ni servicios de formularios o de scripts. Un design system que necesita una biblioteca de scripts debe incluirla en el zip.

**Interruptor de emergencia.** `CSP_EGRESS=report` en el `env` de `app.yaml` y redeploy **del mismo build** (sin rebuild; el `config.env` del bundle no llega a la app). El valor debe ser exactamente `report`: cualquier otro (`Report`, `report `, un error de tipeo) mantiene la CSP aplicada y escribe un aviso al arrancar. Quita solo la parte del navegador: las directivas de salida y de script salen del header aplicado y la política Report-Only sigue vigilando. **No** apaga las demás capas, que siguen activas: el marcador de imagen externa en el chat y los documentos, el sanitizador de decks (al guardar y al leer), la regla de URL de `web_fetch` y la regla del prompt de sistema. Úselo por poco tiempo, corrija la causa (normalmente un origen por permitir) y quítelo.

**Leer los logs** (`databricks apps logs <app> -p <PROFILE>`; cada línea es un objeto JSON, vea el [§2](#2-logs)):

```bash
# el navegador bloqueó una carga (enforce) o la habría bloqueado (report): solo directiva y origen, nunca ruta ni query
grep -o '{"ts".*}' app.log | jq -r 'select(.msg | startswith("csp report:")) | .msg | sub("^csp report: "; "") | fromjson | [.disposition, .directive, .blocked, (.document // "")] | @tsv' | sort | uniq -c | sort -rn

# el servidor quitó o rechazó una referencia externa: superficie, tipo y host
grep -o '{"ts".*}' app.log | jq -r 'select(.msg | contains("egress_blocked")) | .msg | fromjson | [.surface, .kind, (.hosts | join(","))] | @tsv' | sort | uniq -c | sort -rn
```

- `csp_violation` (`csp report: {...}`): `directive` (`img-src`, `font-src`, `style-src`, `script-src`...), `blocked` (el origen, o `inline`, `eval`, `data`, `blob`; recortado a 120 caracteres, así que un origen muy largo puede quedar cortado, sin marcador), `document` opcional (`about:srcdoc` para un frame) y `disposition` (`enforce` o `report`). Hay un límite por usuario (`CSP_REPORT_PER_MIN`, por defecto 60). Un origen `blocked` recurrente de un design system es la señal para permitirlo; un host desconocido que aparece justo después de un turno del modelo es el intento que esta versión detiene.
- `egress_blocked`: `surface` (`answer`, `deck`, `document`, `web_fetch`), `kind` (`image`, `link`, `css`, `handler`, `url`), `hosts` (solo nombres de host), `count`, `route` y `truncated` cuando se alcanzó un tope de tamaño. Hay un límite por usuario (`EGRESS_LOG_PER_MIN`, por defecto 60; `0` = sin límite). `request_id` y `user_hash` vienen de la solicitud, así que la línea se liga al turno sin llevar el contenido.

**Argumentos de herramientas (lo que la regla del navegador no cubre).** La CSP protege el navegador. Una herramienta corre en el servidor y puede enviar lo que el modelo le da:
- Mantenga restrictiva la **política de red serverless** del workspace, para que la herramienta Python (función de UC) no tenga red de salida. La app no puede verificarlo por usted.
- Revise qué **herramientas MCP externas** pueden escribir o publicar (enviar un mensaje, crear un ticket, mandar un correo, subir un archivo) y desactive las que no hagan falta (las conexiones MCP y la política de herramientas en Configuración). Un contenido que el modelo leyó puede pedirle que las llame.
- La **búsqueda web** envía la consulta al proveedor que el admin eligió ([web-search.md](web-search.md)). `web_fetch` solo abre una URL que un usuario escribió o que un resultado de `web_search`/`web_fetch` listó; otros resultados de herramientas (Genie, MCP, archivos) no cuentan.

**Residual conocido.** Un script en línea en un frame aislado (tarjetas de design system, slides) todavía puede abrir una conexión WebRTC (un paquete STUN llegó a un listener de loopback en una sonda con Chromium). La navegación del frame hacia un host externo la bloquea `frame-src`. Cerrar WebRTC exige esos frames en su propio origen y política (previsto para la 2.x).

### 6.18 Enrutador de intención (2.0.0): `INTENT_ROUTER` y el endpoint OpenJev

El turno decide de qué trata (presentación, documento, hoja de cálculo, imagen, datos de la empresa) con un clasificador Haiku en los turnos que las regex no pueden leer ([web-search.md](web-search.md) y la política de herramientas no cambian). El enrutador también puede consultar a OpenJev (Qwen3.5 4B en System One), un modelo pequeño de decisión que responde preguntas de sí/no en una sola solicitud por lotes (unos 0,3 s, unos US$ 0,04 por 1.000 turnos).

| Variable | Valores | Efecto |
|---|---|---|
| `INTENT_ROUTER` | `race` (predeterminado), `shadow`, `haiku` | `race`: los dos salen juntos; cuando OpenJev está seguro, sus reglas deciden y la solicitud a Haiku se aborta, si no decide Haiku; si los dos fallan, deciden las regex. `shadow`: Haiku sigue decidiendo; OpenJev corre en paralelo, nunca se espera y solo escribe el evento de telemetría `intent_router`. `haiku`: solo el clasificador Haiku, como antes (la reversión). Cualquier otro valor equivale a `haiku`. |
| `INTENT_OPENJEV_ENDPOINT` | predeterminado `system.ai.openjev-qwen35-4b` | El modelo System One que usan `shadow` y `race`. Un valor vacío apaga OpenJev. Si el workspace no tiene el endpoint (HTTP 404), el enrutador registra una línea `intent router: OpenJev endpoint not found`, usa Haiku y reintenta pasados 10 minutos. |

`race` es el predeterminado, así que una instalación nueva funciona sin configurar nada (re-score offline en 40 ítems held-out: race 40/40, igual que Haiku, recall de presentación en pedidos multi-ruta 7/7). Para revertir, defina `INTENT_ROUTER=haiku` en el `env` de `app.yaml` (la línea comentada ya está) y haga el redeploy del mismo build; no hay migración, y eso es todo el rollback.

- **Los fallos se registran:** un error HTTP, timeout, error de red o respuesta ilegible de OpenJev escribe un aviso `intent router: OpenJev <tipo>; the Haiku classifier decides this turn` por tipo cada 10 minutos (nunca el mensaje), y el turno sigue con Haiku.
- **Lo que nunca hace:** quitar una herramienta habilitada o la búsqueda web. El veredicto de OpenJev sobre herramientas y web es una pista escrita en la telemetría, nada más.
- **Ledger:** cada llamada a OpenJev es una fila `intent_openjev` (entrada US$ 0,042 por 1M de tokens, salida 0). El modelo no es de chat y nunca aparece en el selector. La llamada no lleva `usage_context`, así que no entra en el alcance por app del dashboard de costos.
- **Telemetría:** un span `intent_router` por turno clasificado, con `mode`, `gate`, `regex`, `haiku`, `openjev_probs`, `resolved`, `confident`, `chosen_source` (`openjev`, `haiku` o `regex`), `ms_openjev`, `ms_haiku`, `haiku_empty`. Lleva solo probabilidades y decisiones, nunca el texto del mensaje.
- **Antes de que `race` sea el predeterminado:** compare `resolved` con `haiku` en shadow (concordancia en las políticas de artefacto, proporción de turnos `confident`, p95 de `ms_openjev`).

### 6.19 Generación de imágenes: interruptor general y el conjunto habilitado

El modelo de imagen de un turno es siempre uno que el admin habilitó (Configuración → modelos): la elección del cliente, si no la guardada del usuario, si no el predeterminado de la organización (`databricks-gemini-3-1-flash-image`), si no el primero habilitado; un id deshabilitado nunca llega al gateway. Cuando el cliente indica un modelo de imagen que ya no está habilitado (selector desactualizado), el turno no falla: usa el respaldo de arriba y añade una línea corta a la respuesta (`El modelo de imagen X ya no está disponible; usé Y.`, enviada también como evento `notice`; X solo aparece cuando el id pedido es un modelo del catálogo, si no la línea dice "el modelo de imagen solicitado", así que ningún texto de la solicitud llega a la respuesta guardada; un `imageModel` que no sea texto o sea demasiado largo se ignora) en chat, continuar y regenerar. Si el admin deshabilita todos los modelos de imagen, la generación de imágenes queda apagada (sin respaldo curado); un fallo al leer el catálogo tampoco ofrece modelo de imagen en ese turno. `PUT /api/image-models/selected` responde 400 para un id fuera del conjunto habilitado.

`IMAGE_GENERATION=off` (literal exacto, en el `env` de `app.yaml`; se lee en cada solicitud) apaga la generación de imágenes: la tool `generate_image` no se ofrece y `GET /api/image-models` devuelve una lista vacía. Cualquier otro valor, o ausente, la deja encendida.

### 6.20 Exportación del resultado completo de Genie: `GENIE_FULL_EXPORT` y la verificación P1b

"Descargar el resultado completo (CSV)" de una respuesta de Genie One vuelve a ejecutar el SQL que Genie ejecutó, como la persona que hace clic, y transmite el resultado entero (la propia Genie solo entrega a la app 50 filas de muestra). Sale **apagada**: ni `app.yaml` ni el bundle la definen, así que un nuevo deploy no la ofrece hasta que un operador lo decida.

`GENIE_FULL_EXPORT=on` (literal exacto `on`, sin espacios en los extremos, cualquier capitalización, en el `env` de `app.yaml`, luego republique: se lee en cada solicitud) la enciende. Ausente, vacío, `off` o cualquier otro valor la deja apagada: las cuatro rutas de exportación responden 404 como si no existieran, y el payload de los mensajes no trae `exportRefs`, así que el cliente no tiene nada que mostrar. Exige que el usuario tenga CAN USE en el warehouse `SQL_WAREHOUSE_ID` y SELECT en las tablas de la consulta; `GENIE_EXPORT_MAX_BYTES` solo puede bajar el techo de 1 GiB.

Solo las respuestas de Genie One son exportables: una respuesta que ejecutó SQL por Genie One. Un turno respondido por un Genie space (la herramienta Genie por espacio) no ofrece la exportación completa; ahí el enlace directo a Genie sigue siendo el camino al resultado completo.

El statement corre con el token del usuario cambiado por el scope de solo lectura `sql:restricted-query` en `/oidc/v1/token`. El cambio se midió con un token OAuth de usuario, **no** con el token on-behalf-of de una app desplegada, así que compruébelo una vez en el deploy real (P1b) antes de dejar la función encendida:

1. Haga el deploy con `GENIE_FULL_EXPORT=on`, pregunte a Genie One algo que devuelva una tabla e inicie una exportación (`POST /api/sessions/:id/messages/:messageId/tool-calls/:callId/full-export`).
2. Lea la respuesta y el log:

| Resultado | Significado | Acción |
|---|---|---|
| `202`, luego el estado pasa a `ready` y el archivo se descarga | El workspace acepta el token on-behalf-of de la app para `sql:restricted-query`. | Déjela encendida. |
| `503` `readonly_unavailable`, y la línea de log `genie_readonly_exchange_failed` con el estado HTTP y el código de error OAuth | El cambio fue rechazado. No se envió ningún statement (nunca hay retorno al token propio del usuario). | Vuelva `GENIE_FULL_EXPORT` a `off` y republique; "Abrir na Genie" sigue. Informe el estado y el código de error OAuth. |
| `202`, `ready` en segundos, y luego la solicitud del archivo responde `502` con `genie_export_file_failed (link_invalid: scheme_<clase>, upstream_status=200)` en el log | El workspace respondió a la solicitud del chunk con 200 y un enlace que no es `https`. `<clase>` es la clase del esquema del enlace, de una lista fija (`https`, `http`, `dbfs`, `s3`, `relative`, `other`); el valor nunca se registra. Solo los enlaces prefirmados `https` son una forma documentada de la Statement Execution API, y `http` nunca se obtiene tal cual; vea el párrafo sobre enlaces `http` abajo. | Reporte la clase de la línea de log; no apague la función solo por esto, la exportación en sí corrió. Vea la tabla de etapas abajo. |
| `409` `not_exportable` | La respuesta no tiene qué exportar (el statement de Genie no tuvo éxito, o no es una consulta única), o Databricks rechazó el statement en su sesión de solo lectura. | Ninguna: esperado para esa respuesta. |

La línea de log lleva solo el motivo, el estado HTTP y el código de error OAuth, nunca un token. Para apagar la exportación en cualquier momento, quite la variable o use `off`, y republique.

**La ruta de la descarga y sus modos de falla.** `GET /api/full-exports/:id/file` es el último paso: por cada fragmento (chunk) del resultado la app pide al workspace un enlace nuevo con el token de la propia persona (`GET /api/2.0/sql/statements/{id}/result/chunks/{n}`; el token de solo lectura es rechazado ahí), luego obtiene ese enlace prefirmado del almacenamiento en la nube **sin** cabecera `Authorization` y envía los bytes al navegador. Una falla antes del primer byte responde `502 {"error":"failed"}` (un error de red del workspace en el enlace del chunk sigue respondiendo `500`) y escribe exactamente una línea `warn`, `genie_export_file_failed (<etapa>[: <código>, upstream_status=<n>])`. Su `status` es el estado HTTP con que responde la app; `upstream_status` es lo que dijo el workspace o el almacenamiento, cuando difieren. El código es uno de una lista fija (`NOT_FOUND`, `PERMISSION_DENIED`, `ECONNRESET`, `ENOTFOUND`, ...) u `other`; la línea nunca lleva un enlace, una firma, un token, SQL ni el texto del mensaje del otro lado:

| Etapa en el log | Significado | Qué verificar |
|---|---|---|
| `chunk_link` (estado, código de error) | El workspace se negó a dar el enlace del chunk (por ejemplo `NOT_FOUND` para un statement cerrado o inexistente, 4xx/5xx). | El id del statement y el alcance del token del usuario (`sql`); reintente la exportación. |
| `chunk_link_network` (código de error) | La app no alcanzó el host del workspace. | La política de red de salida de la app hacia `DATABRICKS_HOST`. |
| `link_invalid` (`no_link`; `scheme_<clase>` o `malformed_<clase>`, clase entre `https`, `http`, `dbfs`, `s3`, `relative`, `other`; para `http`, `scheme_http_host_<clase-del-host>` o `scheme_http_port`) | El workspace respondió sin un enlace `https` utilizable. La clase dice qué llegó en su lugar (nunca el valor). Para un enlace `http`, `<clase-del-host>` dice a qué host apuntaba: `ip`, `localhost` u `other` (no es un host de almacenamiento en la nube conocido), para que la próxima sonda revele el host sin que el log lo imprima. | Reporte el código: la forma de la respuesta no es el enlace `https` prefirmado documentado. |
| `storage` con `redirect` (`storage: redirect, upstream_status=<3xx>`; `storage: upgraded_https:redirect, upstream_status=<3xx>` para un enlace promovido) | El almacenamiento respondió al enlace prefirmado con una redirección. La app nunca sigue una (podría salir del host verificado o bajar a `http`) y rechaza la descarga. | Reporte el estado: el enlace prefirmado debe ser respondido directamente por el host de almacenamiento. |
| `storage` / `storage_network` con `upgraded_https` (`storage: upgraded_https, upstream_status=<n>`; `storage_network: upgraded_https:<código>`) | El enlace llegó como `http`, se promovió a `https` (abajo) y esa solicitud falló. Cualquier otra falla de almacenamiento no lleva la marca. | La promoción no funcionó para este host: reporte el estado o el código; compruebe que el host de almacenamiento acepte https desde la red de la app. |
| `storage` (estado) | El almacenamiento rechazó el enlace prefirmado (un 403 se reintenta una vez con un enlace nuevo). | El firewall de almacenamiento o la política de red del workspace debe permitir la dirección de salida de la app hacia el host de almacenamiento. |
| `storage_network` (código de error como `ENOTFOUND`, `ECONNRESET`, `UND_ERR_CONNECT_TIMEOUT`) | La app no pudo conectarse al almacenamiento en la nube. | La política de red de salida de la app: el host de almacenamiento de los enlaces del resultado debe ser alcanzable. |
| `stream` / `stream_broken` | El cuerpo se rompió antes / después del primer byte. | Reintente; si se repite, reporte el código. |

Los enlaces apuntan al almacenamiento en la nube, no al host del workspace, y vencen unos 15 minutos después de emitidos.

**Enlaces `http`.** Un enlace prefirmado firma host, ruta y query, no el esquema; por eso, cuando el workspace entrega un enlace con esquema `http`, la app no lo obtiene tal cual ni lo rechaza a ciegas: si el host del enlace es un host de almacenamiento en la nube conocido (coincidencia exacta de sufijo en el hostname ya interpretado: `*.amazonaws.com`, `*.blob.core.windows.net`, `*.dfs.core.windows.net`, `storage.googleapis.com`, o el propio host del workspace), cambia solo el esquema a `https` (mismo host, ruta y query; un `:80` explícito se elimina) y obtiene esa dirección, todavía sin `Authorization`, con el mismo reintento único tras un 403. Cualquier otro caso (una dirección IP, `localhost`, un host parecido como `evil.amazonaws.com.attacker.io`, un host desconocido o un puerto no estándar) se rechaza como `link_invalid` con `scheme_http_host_<clase-del-host>` (`ip`, `localhost`, `other`) o `scheme_http_port`, y no se obtiene nada. El log nunca incluye el enlace ni el host.

### 6.21 Host de renderizado de diapositivas: `DECK_VISUAL_REVIEW` y el navegador headless

La revisión de decks (2.0.0) mide cada diapositiva en un navegador real en el servidor, para leer el mismo diseño que ve la persona. El host de renderizado (`server/slideRender/`) es dueño de ese navegador. Sale **encendido**: `app.yaml` define `DECK_VISUAL_REVIEW` como `full`, así que una app desplegada revisa cada deck generado. Un administrador lo apaga poniendo `off` en el `env` de `app.yaml` (o `check` para solo las verificaciones de geometría y contraste, sin la pasada de visión) y volviendo a desplegar; con `off` no se inicia nada y no se descarga nada en tiempo de ejecución. El valor por defecto viene de `app.yaml`: el código del servidor trata la variable ausente como `off`, así que un servidor de desarrollo local, o un despliegue cuyo `app.yaml` no tenga esa entrada, funciona sin revisión.

`DECK_VISUAL_REVIEW` acepta `off` (lo que hace el servidor cuando está ausente; cualquier otro valor también significa off), `check` (solo verificaciones de geometría y contraste) o `full` (verificaciones más una pasada de visión por diapositiva; el valor de `app.yaml`). Cámbielo en `app.yaml` y vuelva a desplegar. Encendida, cada diapositiva generada se renderiza y verifica en cuanto queda completa, la corrige el modelo del propio deck cuando el verificador encuentra algo (la corrección solo se conserva si la nota mejora de verdad, nunca quita ni inventa un número y nunca toca una imagen del sistema de diseño) y la mira una vez el modelo rápido de visión (`full`). El deck nunca se bloquea: lo que no se puede corregir se entrega y se informa. Las llamadas de modelo de la revisión van al libro con el tipo `deck_review` y cuentan en los presupuestos.

Cada límite tiene valor por defecto y techo, y se define en `env` como el modo: `DECK_REVIEW_LINT_FIXES` (2 por diapositiva, máx. 4), `DECK_REVIEW_VISION_FIXES` (1 por diapositiva, máx. 2), `DECK_REVIEW_FIX_CALLS` (24 llamadas de corrección por deck, máx. 100), `DECK_REVIEW_TAIL_MS` (90000: cuánto puede durar la revisión tras generarse la última diapositiva, máx. 600000) y `DECK_REVIEW_MAX_TOKENS` (400000 tokens de llamadas de la revisión por deck, máx. 5000000). Un valor que no sea un entero positivo se ignora. Los límites se aplican antes de cada llamada: una llamada de modelo reserva sus tokens (una estimación conservadora de la entrada, con un margen del 25%, más una salida acotada) antes de empezar, la petición lleva ese tope de salida como `max_tokens`, las diapositivas concurrentes nunca admiten más de lo que queda, una llamada cuya entrada estimada más la salida mínima útil ya no cabe se rechaza y el plazo de la cola aborta las llamadas aún en curso. El uso real siempre se registra cuando el gateway lo devuelve (nunca se recorta), y una respuesta con uso ausente o parcial se cobra por la reserva completa. El proveedor cuenta la entrada por su cuenta, así que el tope de tokens no es absoluto: la única forma de pasarlo es una estimación de entrada demasiado baja. El exceso es como máximo la suma de los errores de estimación de entrada de las llamadas en curso en ese momento (hasta 4 workers de diapositiva a la vez), y una vez alcanzado el tope no se admite ninguna otra llamada. Una revisión con cualquier hallazgo restante, o con alguna diapositiva sin verificar, se registra como `incomplete` en la versión.

`DECK_FIT` (activado por defecto; `off`, `0`, `false` o `no` lo desactivan) hace que el host de renderizado ajuste cada diapositiva por sí mismo, en la página que renderiza, antes de que el verificador la lea: fuente y espaciado menores hasta un piso legible (18 px en el cuerpo y 13 px en cualquier texto en el escenario de 1280×720) y figuras de gráfico redibujadas al tamaño de su caja, nunca escaladas. Se ejecuta en el primer renderizado de cada diapositiva y de nuevo en cada corrección que el modelo propone, no cuesta ninguna llamada de modelo y deja el resultado en la diapositiva como estilos inline y una marca `data-prism-fit`, así que una diapositiva ajustada se renderiza igual con el ajuste desactivado. Con `DECK_FIT=off` la revisión es exactamente lo que era. La línea de revisión del Studio indica cuántas diapositivas se redimensionaron para que quepan.

**Costo y límites conocidos del valor por defecto (2.0.0).** Medido en 60 decks generados (10 prompts, 2 sistemas de diseño, 3 ejecuciones, `databricks-claude-sonnet-5-5`): un deck cuesta cerca de US$ 0,29 con la revisión frente a cerca de US$ 0,15 sin ella, y las llamadas `deck_review` son cerca de la mitad. Los tokens por deck suben entre 66% (sistema de diseño de control) y 96% (sistema de diseño de referencia). La revisión lleva el desborde de texto a cero en 97% a 100% de los decks, pero **no** alcanza las otras metas: los hallazgos de contraste llegan a cero en solo 13% (referencia) y 50% (control) de los decks, frente a la meta de 95%; el primer elemento visible sigue tardando cerca de 14 s, que es latencia del modelo antes del primer token de la diapositiva, no de la revisión; y un logo claro sobre fondo claro no lo detecta ninguna regla. La mayoría de los decks termina la revisión como `incomplete` (un hallazgo queda y se informa, nunca se oculta). Si no se quiere ese costo, use `off`.

Qué hace el host y los límites que importan:

- **Perezoso y acotado.** El navegador arranca en el primer render, nunca en el boot. Como máximo 2 páginas renderizan a la vez, 16 esperan en la cola y el trabajo 19 se rechaza al instante (la diapositiva queda como no revisada, el deck se entrega). Cada trabajo tiene 10 s. El navegador se cierra tras 5 min inactivo.
- **Sin red.** Cada trabajo corre en un contexto nuevo: toda solicitud se aborta, los service workers quedan bloqueados y el documento lleva una política (`default-src 'none'`) que impide scripts y handlers de la página. Las fuentes y las imágenes deben ir incrustadas (`data:`) para contar.
- **Ningún secreto en el navegador.** El proceso hijo recibe solo `PATH`, `HOME`, `TMPDIR`, `LANG`, `LD_LIBRARY_PATH` y la ruta de fuentes: ningún token, ningún `DATABRICKS_*`, ningún `PG*`. El sandbox de Chromium sigue encendido.
- **Caídas.** Un navegador que se cae se reinicia tras una espera (250 ms, duplicando, hasta 5 s). Tres caídas o fallos de inicio en 5 min abren un cortacircuitos: el renderizado queda apagado 10 min y luego vuelve a intentar.
- **No disponible no es un error.** Si el navegador no puede iniciar, `available()` es falso y la revisión informa `renderer_unavailable`; el deck se entrega igual.

En Databricks Apps (x86_64, sin navegador en el sistema) el host usa `@sparticuz/chromium` (unos 60 MB instalados desde npm, unos 190 MB descomprimidos en `/tmp` en el primer uso). El spike S0 midió el sandbox real funcionando (hay namespaces de usuario), unos 110 ms por diapositiva y 230 MB (PSS) para 2 páginas. El host define `AWS_EXECUTION_ENV` por sí mismo antes de cargar el paquete, lo que le hace descomprimir las bibliotecas de sistema que Apps no tiene, y borra un `/tmp/{chromium,al2023,fonts}` viejo dejado por un inicio anterior sin ellas. `/tmp` es pequeño, así que el host corre con `--disable-dev-shm-usage` y nunca escribe capturas en disco. En cualquier otro lugar usa el Chromium de Playwright o, si falta, el Google Chrome instalado. `SLIDE_RENDER_BROWSER` (`sparticuz`, `playwright` o `chrome`) fuerza uno.

Si el primer render en un deploy nuevo responde `renderer_unavailable`, lea la línea de log `slide_render_unavailable` (la causa, nunca el texto de la diapositiva). Las causas habituales son una biblioteca ausente (la descompresión no corrió) o una plataforma sin namespaces de usuario; no hay ningún interruptor que apague el sandbox en producción.

### 6.22 Centro de Observabilidad (2.0.0): qué ven y qué hacen los admins

El Centro de Observabilidad es una página de admin que muestra qué ocurre en la plataforma sin mostrar lo que escribieron las personas.
Tiene cuatro pestañas: **Actividad**, **Recursos compartidos**, **Aprobaciones de agentes** y **Auditoría**.

**Quién puede abrirlo y cómo.** Solo los administradores. El menú de la cuenta tiene una entrada **Observabilidad** para admins (haz clic en tu nombre o avatar;
el menú muestra un chevron, y un punto mientras haya aprobaciones de agentes pendientes); quien no es admin no tiene la entrada. La página está en `#/observability` y cada pestaña en
`#/observability/<pestaña>` (`activity`, `shares`, `agentApprovals`, `audit`). Quien no es admin y abre el enlace a mano ve el panel
**Solo administradores** y nada más: el servidor responde `403` a `GET /api/admin/observability/meta` y la página no hace otra
solicitud. Una pestaña desconocida u oculta en la URL cae en la primera pestaña visible.

**Solo metadatos.** Los admins ven conteos, tipos, correos y fechas, nunca el título ni el contenido de un chat o de un artefacto. La
página lo dice bajo el título. En Actividad, Recursos compartidos y Auditoría la base de datos lo garantiza: esas lecturas pasan por
funciones `SECURITY DEFINER` de columnas fijas que no devuelven ninguna columna de contenido. Una excepción deliberada: para decidir
sobre una solicitud de compartir un agente, el admin ve la **definición** de la versión exacta del agente que aprueba (grafo y
ajustes), para aprobar lo que leyó. Es solo la definición del agente: nunca una ejecución, un chat, una salida ni un artefacto.

| Pestaña | Qué muestra | Origen |
|---|---|---|
| **Actividad** | Totales del período (usuarios activos, chats, turnos, artefactos creados y editados, imágenes, llamadas y errores de herramientas, llamadas al modelo, tokens, costo estimado, llamadas sin precio), turnos por día, una tabla de los 100 primeros usuarios (por costo y luego turnos) y desgloses por tipo, modelo, herramienta y tipo de artefacto. El período es de 7, 30 (el predeterminado) o 90 días, o un rango libre de máximo 90 días que termina hoy o antes. | `GET /api/admin/observability/activity?from=&to=` |
| **Recursos compartidos** | Todo recurso compartido de la plataforma: propietario, destinatarios, tipo del elemento, versiones, acceso, vencimiento, creación, estado y última visualización. Filtre por estado (`active` por defecto, `expired`, `revoked`, `all`) y por el correo completo del propietario. No se devuelve título, token ni snapshot. | `GET /api/admin/shares?status=&owner=&limit=&cursor=` |
| **Aprobaciones de agentes** | La cola de agentes del Studio cuyo propietario pidió compartirlos con todo el workspace o toda la cuenta: aprobar, rechazar o revocar. | `GET /api/admin/agent-share-requests` y las rutas para decidir |
| **Auditoría** | El registro de auditoría de admin, del más nuevo al más antiguo, filtrado por prefijo de acción (por ejemplo `share.`) y por hash del actor. | `GET /api/admin/audit` (§6.8) |

- **La consulta por usuario se audita.** En Actividad, abrir un usuario de la tabla lee `activity?user=<correo exacto>`. El servidor
  escribe una fila `observability.user_view` (el usuario como hash con clave, nunca el correo, más el período) **antes** de leer los
  datos. Si la escritura de la auditoría falla, la solicitud falla y no devuelve datos. La página dice "Esta consulta queda registrada
  en la auditoría."
- **Revocar un recurso compartido.** En Recursos compartidos, el admin revoca un recurso activo con
  `POST /api/admin/shares/:id/revoke`. Es obligatorio un **motivo de 1 a 500 caracteres** (tras recortar los espacios): un motivo vacío
  responde `400 reason_required` y uno más largo `400 reason_too_long`. La revocación, la notificación al propietario y la fila de
  auditoría `share.revoke` (`{ by: 'admin', reason }`) se confirman en una sola transacción, así que ninguna existe sin las otras. Un
  recurso desconocido, vencido o ya revocado responde `404 share_not_found`. El propietario ve "Un administrador revocó un recurso
  compartido tuyo." en la campana de notificaciones (no se envía nada cuando el admin revoca un recurso propio).
- **Rechazar o revocar el recurso compartido de un agente.** En Aprobaciones de agentes, rechazar una solicitud y revocar un recurso
  aprobado también exigen un motivo de 1 a 500 caracteres. Cada decisión escribe la fila de auditoría `agent.share.*` y la notificación
  al propietario en la campana, juntas. Aprobar exige el hash que el admin revisó (`409 hash_mismatch` si el agente cambió), y un admin
  no decide su propia solicitud (`403 own_request`).
- **Insignia de pendientes.** El número de solicitudes a la espera de decisión aparece en la pestaña **Aprobaciones de agentes** y en la
  entrada de la barra lateral (aparece desde 1 y muestra `99+` por encima de 99). Viene de `pendingAgentRequests` en
  `GET /api/admin/observability/meta` y se actualiza en cada cambio de ruta y tras cada decisión.
- **Con los agentes apagados.** La pestaña Aprobaciones de agentes queda oculta, y no se muestra insignia, si `agent_studio_enabled` o
  `agent_broad_share_enabled` está explícitamente en `false` en los ajustes de la app, o si las tablas de agentes no existen. Las demás
  pestañas no cambian, y `meta` informa `agentApprovals: false` con `pendingAgentRequests: null`.
- **Errores.** Un período inválido o de más de 90 días responde `400 bad_period`, un correo mal formado `400 invalid_user`, y una
  consulta que supera el límite de 10 s de la base `503 activity_timeout` (la página pide un período menor). Toda respuesta de las rutas
  `observability` y `shares` lleva `Cache-Control: private, no-store`: éxitos, errores de las rutas y los rechazos de admin (401, 403,
  404). El rechazo global de CSRF (403) y el de JSON mal formado (400) de la app ocurren antes de estas rutas y no llevan datos, así que
  no hay nada que guardar en caché.

**El endurecimiento de las lecturas de admin (migración 0046, "O1").** Antes de la 2.0.0 dos políticas de seguridad por fila dejaban
que solo la bandera de admin leyera todo `admin_audit` (0007) y todo `usage_ledger` (0010). Esa bandera es un ajuste por transacción que
escribe la propia app, así que una bandera falsificada leía todas las filas. Ambas políticas se eliminaron. Las lecturas de admin usan
ahora cuatro funciones `SECURITY DEFINER` (`aip_admin_list_audit`, `aip_admin_audit_count`, `aip_admin_bootstrap_seen`,
`aip_admin_ledger_rollup`) sobre una política, `aipo_definer_read`, que solo rige dentro de esas funciones. Cada función exige la
bandera, y todas salvo la comprobación del arranque exigen además una identidad de usuario; si no, no devuelven nada. Ninguna devuelve
una columna de contenido. La migración es idempotente y tiene `down`; vuelva el código atrás antes de ejecutar el `down`, porque la
versión anterior lee las tablas crudas (§6.4).

**Las programaciones no están en el centro.** No hay pestaña Programaciones en la 2.0.0. El espacio existe en el código, pero queda
oculto por una bandera de build, y un enlace a `#/observability/schedules` cae en la primera pestaña visible. Una vista de todas las
programaciones con costo medio por ejecución, frecuencia, fecha del último acceso y **pausa** por el admin **no se entregó**: llega en la 2.x.
Hoy las programaciones se gestionan en otros lugares:

- Cada propietario gestiona sus agentes programados en `#/agents/schedules` (**Agentes programados** en la barra lateral y en la pestaña
  Agentes), donde activa o desactiva una programación y lee el historial de ejecuciones (vea [agents.md](../agents.md#scheduled-agents)).
- Los admins aprueban, rechazan o revocan un agente programado, y fijan el tope de costo, con `GET /api/admin/agents`, sus rutas
  `approve`, `reject` y `revoke` y `PUT /api/admin/agents/settings` (§6.15).

De lo que pedía la solicitud, los recursos compartidos son la parte que el centro lista y en la que además se puede actuar hoy: el admin
puede cancelar un recurso compartido allí.

### 6.23 Eventos en tiempo real (2.1.0): `EVENTS_PUSH`, `EVENTS_POLL_MS`

Cada pestaña abierta y visible se entera, sin recargar, de que terminó una ejecución de tarea programada, de agente programado o un turno de chat en segundo
plano de su usuario: el punto de no leído, la lista de chats y un toast. El flujo es `GET /api/events` (server-sent events, detrás de la misma identidad del
proxy que el resto de `/api`).

- **Cómo funciona.** El resultado de la ejecución y una fila de evento pequeña (ids y un estado; nunca texto ni títulos de chat) se confirman en la misma
  transacción (`user_events`, migración 0062). La instancia que lo produjo avisa a sus propias pestañas en menos de un segundo. Cada instancia con al menos
  una pestaña conectada también pregunta a la base, cada `EVENTS_POLL_MS` (por defecto 3000 ms), cuáles de sus usuarios tienen un evento más nuevo; así una
  pestaña conectada a la instancia 1 se entera de lo que produjo la instancia 2 (ADR-0032). Sin nadie conectado no corre nada y la base nunca se toca, así que
  Lakebase todavía escala a cero.
- **Reconectar no pierde nada.** Cada evento tiene un número de secuencia por usuario, enviado como el `id:` de SSE. El navegador reconecta con `Last-Event-ID`,
  a cualquier instancia, y los eventos perdidos se reenvían desde la tabla. Las filas se guardan 7 días y como máximo las 500 más nuevas por usuario (barrido
  perezoso). Quien quedó atrás de eso recibe `resync` y recarga sus listas.
- **Ajustes.**

  | Variable | Por defecto | Significado |
  | --- | --- | --- |
  | `EVENTS_PUSH` | activo | `0` quita la ruta (responde 404), deja de escribir eventos y el cliente conserva las recargas al enfocar. Es el comportamiento de hoy. |
  | `EVENTS_POLL_MS` | `3000` | La consulta entre instancias. `0` es el modo de instancia única: sin consulta, solo la instancia que produjo el evento avisa a sus pestañas. Con escalado horizontal, deja el valor por defecto. |
  | `EVENTS_MAX_CONN` | `2000` | Flujos por instancia. Superado, la ruta responde `503 events_busy`. |
  | `RATE_LIMIT_EVENTS_PER_MIN` | `30` | Conexiones por usuario por minuto, por instancia (`429` con `Retry-After`). |

- **Costos a conocer.** Una consulta pequeña por instancia en cada ciclo mientras alguien está conectado. Un flujo se rota cada 10 minutos (±20%) para
  reequilibrar las conexiones entre instancias; un usuario tiene como máximo 4 flujos (al más antiguo se le avisa `superseded`). La pestaña cierra su flujo
  cuando está oculta o inactiva 10 minutos (la misma regla del keep-alive).
- **Logs.** Cada 5 minutos, mientras hay flujos abiertos, el hub registra `events hub stats` (suscriptores, usuarios, consultas, entregados, resyncs). Los logs
  llevan el hash del usuario, nunca un e-mail.
- **Reversión.** `EVENTS_PUSH=0` y nuevo deploy, o `EVENTS_POLL_MS=0`. La migración es aditiva; su archivo down (`0062_user_events.down.sql`) borra las dos tablas
  y la función de heads.

---

## 7. Escala y límites conocidos

- **Pool del service principal:** un pool compartido con `max: 8` conexiones
  (`POOL_OPTS` y `getSpPool`, `server/db/pool.ts`). Con muchos usuarios simultáneos, las
  consultas esperan una conexión. Mide antes de subir el techo. El techo está en el código: no
  existe la variable `PG_POOL_MAX` (`PG_POOL_IDLE_TIMEOUT_MS` es la única configuración del pool
  que se lee del entorno). En la ejecución medida de [performance.md §3](performance.md#3-resultados-de-carga),
  50 usuarios virtuales mantuvieron las 8 conexiones abiertas con como mucho 2 activas y latencia
  de lectura estable: el pool no fue el cuello de botella.
- **Inactividad:** las conexiones inactivas se cierran por defecto tras 2 min (`PG_POOL_IDLE_TIMEOUT_MS`, de 1 s a 30 min). Lakebase se suspende
  por defecto tras 10 min sin uso (variable del bundle `lakebase_suspend_timeout`, `600s`).
- **Warehouse:** 2X-Small, `max_num_clusters: 1`, auto-stop de 10 min. Subir el máximo
  aumenta el costo de la UDF y de las UC Functions.
- **Límites de entrada:** los cuerpos JSON tienen una clase por ruta: 1 MB por defecto, 4 MB para
  guardar un libro de cálculo, 40 MB para importar un design system, 46 MiB para las escrituras del
  estudio de decks con medios; las subidas del chat llegan hasta 80 MB y 10 archivos. El arranque
  AppKit lee todo cuerpo JSON hasta 64 MB antes de la verificación por ruta (`JSON_ROUTE_LIMITS`,
  `APPKIT_BODY_LIMIT` en `server/middleware/security.ts`; la tabla está en
  [security-threat-model.md C11](security-threat-model.md#5-controles-presentes)).
- **Rate limits:** por usuario y por proceso, 120 solicitudes `/api`/min y 12 turnos/min
  (`RATE_LIMIT_API_PER_MIN`, `RATE_LIMIT_TURNS_PER_MIN`; `0` los desactiva). Con varias instancias
  de la app el techo se multiplica, y no es un tope de gasto (G4). El flujo de eventos tiene su propio balde (`RATE_LIMIT_EVENTS_PER_MIN`, [§6.23](#623-eventos-en-tiempo-real-210-events_push-events_poll_ms)).
- **Barrido de retención:** como máximo 100.000 conversaciones por ejecución, en sentencias de 500 ([§6.8](#68-retención-instrucciones-de-la-organización-y-registro-de-auditoría-de-admin)).
