<!-- i18n: source=RELEASE.md source-hash=7d84b56548d42276382311787aeb69c06e611a51 status=current -->
# AI Prism 2.0.0

[English](../../RELEASE.md) · [Português (Brasil)](../pt-BR/RELEASE.md) · **Español**

La 2.0.0 es la primera versión mayor desde la 1.4.0. La lista completa de cambios está en [CHANGELOG.md](../../CHANGELOG.md);
esta página es la versión corta: qué hay de nuevo, qué hacer al actualizar, qué todavía no existe y cómo se gobierna el gasto.

> **Esta página es un borrador.** La revisión de slides (sección "Slides") describe la base como está integrada hoy. Queda
> lista cuando entren el orquestador de la revisión, la pantalla de revisión y el valor por defecto de `DECK_VISUAL_REVIEW`, y
> las secciones marcadas como *pendiente* se reescriben en ese momento.

## Novedades

### Versionado de artefactos

- Las presentaciones, hojas de cálculo y documentos tienen un **historial de versiones**. Cada escritura es una versión del
  mismo artefacto, con una sola identidad entre el chat y el estudio; los estudios tienen el botón **Versiones**, y se puede
  guardar una versión y restaurar otra (migración `0036`).
- Un uso compartido puede dar acceso de edición, lectura de **todas las versiones** (también las futuras) o una copia
  congelada de **solo las versiones elegidas** (de 1 a 20 versiones guardadas), elegido en el diálogo de compartir.
- Las copias antiguas que vienen de ediciones en el chat se enlazan a la actual con un comando del operador, nunca se
  fusionan ni se borran: vea [artifact-versions-backfill.md](artifact-versions-backfill.md).

### Agentes y A2A

- Una pestaña **Agentes** lista todo agente que la persona puede usar, con una insignia del origen: **Studio**, **A2A** o
  **Unity Gateway**. Cualquiera puede llamarse desde el chat (la `@` en el campo de mensaje, o como herramienta que el modelo
  llama).
- **Agent Studio** es un editor de grafos para crear agentes. Cada guardado es una versión inmutable; **Publicar** fija la
  versión que ejecutarán las personas con quienes lo compartió; un nodo de aprobación pausa la ejecución hasta que la persona
  apruebe.
- **Uso compartido:** un agente de Studio es privado de su dueño, o se comparte con personas o grupos como editor o como
  usuario. Un uso compartido con todo el workspace o toda la cuenta solo vale después de que un administrador lo apruebe.
- Los **agentes A2A** (agentes externos) los registra un administrador con una de tres estrategias de credencial:
  `databricks-obo`, `oauth2-user` (cada persona inicia sesión en el proveedor) y `app-credential` (la tarjeta muestra
  **Se ejecuta como la app**). Un token de Databricks nunca va a un host externo.
- Los **agentes programados** se ejecutan sin nadie, como el service principal de la app, desactivados por defecto
  (`AGENTS_ENABLED`), con aprobación del admin y un tope de costo por ejecución. Vea [agents.md](agents.md).
- Un turno ahora **sigue ejecutándose cuando se recarga o se cierra la pestaña**, y la respuesta se guarda; el cliente se
  vuelve a conectar a él (`TurnRunner`, migración `0039`). **Detener** lo cancela, y un turno dura como máximo 10 minutos
  (`TURN_MAX_MS`).
- **Enrutamiento inteligente:** la elección del modelo `auto` puede decidir el nivel del modelo y el esfuerzo de
  razonamiento con OpenJev. Sale en modo **sombra** (la decisión se registra, nunca se aplica). El enrutador de intención
  ahora usa `race` por defecto (OpenJev y el clasificador Haiku juntos).

### Slides y la revisión visual

- Los slides se generan **en vivo**: cada slide llega en streaming y el estudio muestra el título y luego los bloques a medida
  que el modelo escribe.
- Los slides cargan el CSS del propio design system, y los decks pueden tener **gráficos** (el modelo elige el tipo; el slide
  guarda solo el dato) y **mapas** (coroplético y de puntos, con la geometría incluida sin conexión; el `.pptx` recibe un PNG
  del mapa).
- El **host de renderizado** (`server/slideRender/`) mide cada slide en un navegador headless en el servidor, y el verificador
  de slides (`shared/slideLint`) señala desbordes, superposición, casi-alineación, espaciado irregular, contraste, fuentes
  fuera del design system, imágenes rotas y slides vacíos.
- *Pendiente:* el ciclo de revisión que usa todo esto (el estado "revisando" con navegación libre y sin nueva versión del
  artefacto, y las correcciones automáticas) y el valor por defecto de `DECK_VISUAL_REVIEW`. En esta base la variable es
  `off` y ningún turno usa todavía el host.
- Los artefactos tienen **miniaturas** (`ARTIFACT_THUMBNAILS`).

### Centro de Observabilidad

- Una página solo para admins (`#/observability`) con cuatro pestañas: **Actividad**, **Recursos compartidos**, **Aprobaciones de
  agentes** y **Auditoría**.
- **Solo metadatos:** los admins ven conteos, tipos, correos y fechas, nunca el título ni el contenido de un chat o de un
  artefacto. Las lecturas pasan por funciones `SECURITY DEFINER` de columnas fijas. Abrir la actividad de una persona queda,
  en sí, auditado.
- Un admin puede **revocar un uso compartido** o **aprobar, rechazar o revocar el uso compartido de un agente**, siempre con
  un motivo de 1 a 500 caracteres; la decisión, la notificación al dueño y la fila de auditoría se guardan juntas.
- Detalles: [operations.md](operations.md), sección 6.22.

### Gobierno de costos

Vea [Gobierno de costos en producción](#gobierno-de-costos-en-producción) más abajo. En resumen: **los budgets mensuales de
la app se eliminaron**; los límites y alertas son los budgets nativos del workspace; el registro por llamada, el taxímetro y
el dashboard de costos siguen.

### Endurecimiento de seguridad

- **CSP de salida aplicada por defecto:** el navegador carga imágenes, fuentes, estilos, medios, fetches y frames solo desde la
  propia app (más `data:` y `blob:`), así que un texto escrito por un modelo no puede hacer que el navegador llame a un host
  externo. Un admin permite el origen remoto de un design system en **Configuración > Administradores > Orígenes externos de
  recursos**, sin redeploy.
- **Row-level security** aplicada por la base para los datos de usuario, y las lecturas de admin de la pista de auditoría y
  del registro de uso dejan de depender solo de una bandera por transacción (migración `0046`).
- Rechazo de escrituras entre sitios (**CSRF**), **límites de cuerpo** por ruta, **límites de tasa** por usuario, cabeceras de
  seguridad y un sanitizador para las miniaturas de design system, que ahora van en un frame con sandbox.
- **Guard de ZIP** para documentos Office y paquetes de skills, y **adjuntos de ZIP y de carpeta** leídos por un extractor en
  un worker aislado.
- **Hash de auditoría con clave:** con `APP_AUDIT_HASH_KEY`, el actor de la pista de auditoría del admin es un HMAC del
  correo, no un hash simple.
- A2A: el token de Databricks de la persona nunca va a un host externo, PKCE (S256) con `state` sellado, y el texto del
  agente remoto se limita y se trata como no confiable.

### CI

- Cada pull request a la rama de integración ejecuta un **CI en shards** (la suite de node y Playwright, cada uno en 4 shards)
  y una verificación obligatoria, `CI gate`. Un workflow `Lakebase branch` prueba las migraciones (subir, bajar hasta 0, subir
  de nuevo) y las suites de aislamiento y de RLS en una rama real de Lakebase.
- Las notas de versión se arman a partir de **fragmentos de changelog** (`changelog.d/`), verificados por el job
  `Changelog (G-cl)`.

## Actualizar desde la 1.4.0

### Antes del deploy

1. **Node 22.18 o más nuevo** para desarrollo, pruebas, QA y `npm run dev*` (`engines` en `package.json`). La app se ejecuta
   en el runtime de Databricks Apps como antes.
2. Haga el deploy con la **CLI de Databricks en la versión 1.20 o más nueva**: `deploy.sh` y `deploy.ps1` fallan de inmediato
   con una más antigua.
3. Lea las **Notas de deploy** de la [sección 2.0.0 del changelog](../../CHANGELOG.md): las notas de allí son la lista
   completa.

### Base de datos

- **Las migraciones se ejecutan al arrancar, hasta la `0052`.** Una base nueva tiene 47 migraciones; los números `0004`,
  `0013`, `0022`, `0023` y `0041` no existen. Las migraciones desde la 1.4.0 van de `0031` a `0052` (usos compartidos que
  nunca vencen, costo por mensaje, preferencias del usuario, tour, versiones de artefactos, enrutamiento de modelo,
  ejecuciones de turno, conexión OAuth, agentes de Studio y su uso compartido, el catálogo de agentes, endurecimiento de la
  lectura de admin, observabilidad y el registro del `state` del OAuth A2A, entre otras).
- Toda migración tiene un `down`. Después del deploy, como dueño de las tablas, ejecute `node scripts/migrate.mjs grants` (o
  la secuencia completa `prepare`/`up --role`): vea [operations.md](operations.md), sección 6.4.
- La `0047` crea cinco índices que bloquean escrituras unos segundos: aplíquela en una ventana tranquila.
- La `0048` permite una `/` en `project_files.name` (hasta 512 caracteres). Su `down` falla si existen miembros de ZIP con `/`.
- Las tablas `app_budget_settings`, `app_budget_rules` y `user_budget_snapshot` dejan de usarse y **no** se borran al
  arrancar. Para limpiar, como dueño del schema: `DROP TABLE IF EXISTS user_budget_snapshot, app_budget_rules, app_budget_settings;`.
- Los artefactos que ya existen no tienen historial de versiones. El comando de backfill del operador en
  [artifact-versions-backfill.md](artifact-versions-backfill.md) da a cada uno una v1 y enlaza las copias antiguas hechas por
  ediciones en el chat; léalo antes de ejecutarlo.

### Nuevos secretos y configuraciones

| Nombre | Dónde | Para qué |
|---|---|---|
| `A2A_TOKEN_ENC_KEY` | un recurso de secreto (`bundle/optional/a2a-token-key-secret.yml.example`), `valueFrom: 'a2a-token-enc-key'` en `app.yaml`; 32 bytes aleatorios en base64 | Agentes A2A en `oauth2-user` (sella los tokens de cada persona). Use el mismo valor en todas las réplicas. Nunca un literal en `app.yaml`. |
| `A2A_OAUTH_REDIRECT_BASE` | `app.yaml` (un origen https) | Solo para cambiar la base del redirect, que por defecto es `DATABRICKS_APP_URL`. |
| `APP_AUDIT_HASH_KEY` | un recurso de secreto (`bundle/optional/audit-hash-key-secret.yml.example`), `valueFrom: 'audit-hash-key'` | El hash con clave de la pista de auditoría del admin. Sin ella, la app vuelve al hash antiguo sin sal y registra un aviso al arrancar (`APP_AUDIT_HASH_KEY is not set`). Mantenga la misma clave entre deploys: una clave nueva cambia todo hash nuevo. |
| `USAGE_TIMEZONE` | `app.yaml` | La zona horaria del mes del taxímetro. Si tenía una zona en los budgets antiguos, defínala aquí. |
| `AGENTS_ENABLED` | `app.yaml` (`'1'`) | Agentes programados. Desactivado si no se define; un admin también debe activar la función en Configuración. |

### Valores por defecto que cambiaron o son nuevos

| Configuración | Por defecto en 2.0.0 | Notas |
|---|---|---|
| CSP de salida | **aplicada** | Interruptor de emergencia: `CSP_EGRESS=report` (exactamente ese valor) y redeploy del mismo build. Un design system que perdió una fuente o imagen remota: permita su origen en la tarjeta de admin. [operations.md](operations.md), sección 6.17 |
| `INTENT_ROUTER` | `race` | OpenJev (`system.ai.openjev-qwen35-4b`) y Haiku empiezan juntos. Vuelva con `INTENT_ROUTER=haiku`. Un workspace sin el endpoint usa Haiku. |
| `MODEL_ROUTER` / modo del enrutamiento | `shadow` | Las decisiones se registran, nunca se aplican. `MODEL_ROUTER=off` lo desactiva. `on` exige los tres niveles definidos por un admin. |
| `TURN_RUNNER` | activado | `TURN_RUNNER=0` restaura el comportamiento anterior, adjunto, sin cambio de esquema. `TURN_MAX_MS` (600000) y `TURN_MAX_ACTIVE_PER_USER` (3) limitan un turno. |
| `DECK_VISUAL_REVIEW` | `off` | `check` o `full` para activarla. Con `off` no se inicia nada. |
| `GENIE_FULL_EXPORT` | desactivado | La "descarga del resultado completo (CSV)" de las respuestas de Genie One no se ofrece hasta que defina `GENIE_FULL_EXPORT=on`. |
| `ARTIFACT_THUMBNAILS` | activado | `off` desactiva las miniaturas, o `deck:off`, `spreadsheet:off`, `document:off` para un solo tipo. |
| `AGENTS_ENABLED` | desactivado | Vea arriba. |

### Qué cambia el comportamiento

- **Los budgets mensuales se eliminaron** (la pestaña Budgets, las reglas por usuario y por grupo, el bloqueo de turnos y el
  anillo del taxímetro). `/api/admin/budgets*` ya no existe y `/api/usage/summary` ya no devuelve `budget` ni `display`.
- **El botón de Configuración salió del encabezado y el botón de tema salió de la barra lateral**; ambos están en el menú de
  la cuenta al final de la barra lateral y en Configuración.
- **`DELETE /api/admin/shares/:id` se eliminó** (404). Use `POST /api/admin/shares/:id/revoke` con un `reason`.
- **`ensureSpGrants` se eliminó:** los grants los hace `migrate.mjs grants`.
- **El build del servidor** ahora escribe unos 30 archivos en `server-dist/` (unos 21 MB, frente a un archivo de unos 8,6 MB),
  incluido `archive-worker.mjs`. El arranque tiene rollback: vea las Notas de deploy (`APPKIT_BOOT`).
- **Nuevas dependencias de runtime:** entre otras `echarts`, `d3-geo`, `sanitize-html`, `yauzl`, `@xyflow/react`,
  `playwright-core` y `@sparticuz/chromium` (unos 190 MB descomprimidos en `/tmp` en el primer uso, y solo con la revisión de
  slides activada). Los avisos están en [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md).

## Límites conocidos y qué viene en la 2.x

- **Las programaciones en el Centro de Observabilidad no están en la 2.0.0** (decisión D66). No hay pestaña
  **Programaciones**: la vista de todas las programaciones con costo medio por ejecución, frecuencia, último acceso y
  **pausa** por el admin llega en la 2.x. Hasta entonces, cada dueño gestiona las suyas en `#/schedules`, y los admins aprueban,
  rechazan o revocan un agente programado y definen el tope de costo por las rutas de admin de agentes
  ([operations.md](operations.md), secciones 6.22 y 6.15).
- **La conexión OAuth de la app** (programaciones sin conexión que leen datos de la empresa con el permiso del dueño, y el uso
  del consumo de budget) está prevista para una versión futura, no para la 2.0.0 ([oauth-connection.md](oauth-connection.md)).
  El menú del usuario reserva un lugar para el consumo de budget, y no se llama a ninguna API de budget.
- **WebRTC desde frames con sandbox:** un script en línea en una tarjeta de design system o en un slide todavía puede abrir una
  conexión WebRTC; cerrarlo exige esos frames en su propio origen y política (previsto para la 2.x).
- Un límite de solicitudes no es un tope de gasto: los límites de tasa son por usuario y por proceso, así que varias
  instancias multiplican el tope.
- La revisión de slides todavía no está completa en esta página (vea la nota de borrador arriba).

## Gobierno de costos en producción

- **Los budgets y alertas son los budgets nativos del workspace** (consola de la cuenta, *Usage > Budgets*, y políticas de
  budget serverless). AI Prism 2.0.0 ya no aplica budgets propios. Defina un budget por usuario o grupo en el Unity AI Gateway
  antes de abrir la app a mucha gente.
- **El registro por llamada** (`usage_ledger` en Lakebase) guarda una fila por llamada de modelo con su costo
  (`NUMERIC(14,6)`), y alimenta el taxímetro, el costo por chat y la página de Costos del admin. Las llamadas de costo fijo,
  como la búsqueda web y la llamada de intención de OpenJev, tienen filas propias. El registro es una estimación: el total
  facturado viene de `system.billing.usage`, y la división por usuario es una asignación
  ([fleet-governance.md](fleet-governance.md), sección 5, y [cost-reconciliation.md](cost-reconciliation.md)). No sume el
  registro al total facturado.
- Las **tags** llevan el costo de la app a sus informes (`AI_PRISM_RESOURCE_TAGS`, [tags.md](tags.md)).
- **Topes que existen:** una ejecución de agente programado se detiene en la siguiente llamada al modelo al alcanzar
  `agents_max_run_cost_usd` (por defecto 1,00, rango de 0,05 a 50) y conserva la respuesta hasta ese punto con un aviso; una
  ejecución también está limitada por `AGENT_RUN_TIMEOUT_MS` y `AGENTS_MAX_CONCURRENT_RUNS`; un turno de chat, por
  `TURN_MAX_MS` y `TURN_MAX_ACTIVE_PER_USER`; y hay límites de tasa por usuario de turnos y de solicitudes
  (`RATE_LIMIT_TURNS_PER_MIN`, `RATE_LIMIT_API_PER_MIN`).
- **Budgets de la revisión de decks:** *pendiente*. La revisión visual gasta llamadas de modelo (la pasada de visión solo en
  `full`); sus budgets se documentan aquí cuando entre el orquestador de la revisión. Con `DECK_VISUAL_REVIEW` en `off`, la
  revisión no gasta nada.
