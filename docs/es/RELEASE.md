<!-- i18n: source=RELEASE.md source-hash=973d0cc83eb3b6038643b15fdb958cfa66ecac0f status=current -->
# AI Prism 2.0.0

[English](../../RELEASE.md) · [Português (Brasil)](../pt-BR/RELEASE.md) · **Español**

La 2.0.0 es la primera versión mayor desde la 1.4.0. La lista completa de cambios está en [CHANGELOG.md](../../CHANGELOG.md);
esta página es la versión corta: qué hay de nuevo, qué hacer al actualizar, qué todavía no existe y cómo se gobierna el gasto.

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
- La **revisión visual** viene activada por defecto (`DECK_VISUAL_REVIEW=full` en `app.yaml`). Cada slide generado se renderiza
  en el host de renderizado, se verifica y, cuando el verificador encuentra algo, lo corrige el modelo del propio deck; en modo
  `full` una pasada de visión mira cada slide una vez. El deck nunca se bloquea: lo que no se puede corregir se entrega y se
  informa. Una corrección solo se conserva si la nota mejora de verdad, y nunca quita ni inventa un número ni toca una imagen del
  design system. Vale en las tres rutas del turno (chat, continue, regenerate), en `create_deck` y `update_deck` y en la edición
  por IA del estudio (`/tweak`).
- **Qué se ve.** Cada slide en la barra lleva un chip en vivo (armando, verificando, ajustando, luego ok, ajustado o "n
  alertas"), y el estudio muestra un aviso ("Revisando el deck visualmente: puedes navegar; la edición vuelve al terminar").
  Durante la revisión el editor queda desactivado, pero la navegación entre slides, la barra y Presentar siguen libres. Al
  terminar, el estudio y la tarjeta del chat muestran un resumen (slides verificados y ajustados) y listan cada alerta que
  quedó: slide, regla y el fragmento de texto del elemento, hasta 20. Una revisión con alertas pendientes, o con slides sin
  verificar, se muestra como aviso, nunca como éxito; una revisión que no pudo ejecutarse dice que el deck se entregó sin
  verificación.
- **Resultados.** Cada versión guarda `passed`, `fixed` o `incomplete`. Los gráficos se dibujan en el renderizado de revisión
  con el mismo renderizador del cliente (sin conexión) y se revisan como el resto del slide; un slide cuyo gráfico no se puede
  dibujar (por ejemplo un mapa sin su geometría) se omite con el motivo `chart_unrendered`, así que el deck queda `incomplete` y
  nunca `passed`. Las correcciones de la revisión no crean una nueva versión del artefacto: se guardan en la única versión que
  hace el turno, y esa versión guarda el resultado (la migración `0053` agrega `incomplete`).
- Los artefactos tienen **miniaturas** (`ARTIFACT_THUMBNAILS`).

### Programaciones y chat

- **Las programaciones se ejecutan con usted sin conexión, con su propia credencial.** Pida en el chat, confirme la tarjeta de la
  programación y AI Prism vuelve a hacer la pregunta a la hora elegida, como usted, con sus permisos. Pasa por una **integración
  OAuth pública** a nivel de cuenta que `./deploy.sh` (`deploy.ps1` en Windows) crea (`scripts/schedules-oauth.sh`): **no hay client secret** que
  rotar. Las claves de los tokens se guardan por defecto en **secretos de Unity Catalog**, con un respaldo a un secret scope del
  service principal de la app en metastores que usan el modelo de privilegios 1.0. Viene **desactivado por defecto**
  (`SCHEDULES_ENABLED`); un administrador define el envelope en Configuración: activado o desactivado, y la frecuencia mínima.
  Cada tarjeta de programación muestra la **última ejecución** (la hora y un punto verde o rojo) y la **próxima**. **Desactivar**
  elimina la autorización guardada, y **Reanudar** la pide de nuevo. Vea [schedules.md](schedules.md) y
  [oauth-connection.md](oauth-connection.md).
- **Las respuestas siguen ejecutándose cuando sale del chat.** Abra otro chat o empiece uno nuevo y la respuesta continúa; un punto
  de no leído marca el chat cuando termina (rojo si falló); abrir el chat lo borra. Un turno que termina mientras usted lo mira no deja punto.
- **El texto en streaming tiene ritmo**, así que fluye con suavidad en lugar de llegar a ráfagas.
- **Un Detener sin confirmar se informa con honestidad:** si el servidor no confirmó la detención en 30 s, el chat muestra un aviso.
- **El diálogo "Gasto del mes" cuadra:** las líneas suman el total, el gasto de la verificación del deploy está rotulado, los
  valores se redondean por mayor resto, y un ítem sin precio, como la búsqueda web, lo dice. Vea [cost-reconciliation.md](cost-reconciliation.md).
- El crédito **Powered by** lleva a la página de Unity Gateway.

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
- Las notas de versión viven en `CHANGELOG.md`, bajo `## [Unreleased]`; el job `Changelog (G-cl)` exige que todo PR lo
  edite (o lleve `skip-changelog`).

## Actualizar desde la 1.4.0

### Antes del deploy

1. **Node 22.18 o más nuevo** para desarrollo, pruebas, QA y `npm run dev*` (`engines` en `package.json`). La app se ejecuta
   en el runtime de Databricks Apps como antes.
2. Haga el deploy con la **CLI de Databricks en la versión 1.20 o más nueva**: `deploy.sh` y `deploy.ps1` fallan de inmediato
   con una más antigua.
3. Lea las **Notas de deploy** de la [sección 2.0.0 del changelog](../../CHANGELOG.md): las notas de allí son la lista
   completa.

### Base de datos

- **Las migraciones se ejecutan al arrancar, hasta la `0060`.** Una base nueva tiene 55 migraciones; los números `0004`,
  `0013`, `0022`, `0023` y `0041` no existen. Las migraciones desde la 1.4.0 van de `0031` a `0060` (usos compartidos que
  nunca vencen, costo por mensaje, preferencias del usuario, tour, versiones de artefactos, enrutamiento de modelo,
  ejecuciones de turno, conexión OAuth, agentes de Studio y su uso compartido, el catálogo de agentes, endurecimiento de la
  lectura de admin, observabilidad, el registro del `state` del OAuth A2A, el resultado de la revisión de decks, las programaciones y las claves de sus tokens, la conciliación de costos y las respuestas que siguen ejecutándose en segundo plano, entre otras).
- Toda migración tiene un `down`. Después del deploy, como dueño de las tablas, ejecute `node scripts/migrate.mjs grants` (o
  la secuencia completa `prepare`/`up --role`): vea [operations.md](operations.md), sección 6.4.
- La `0047` crea cinco índices que bloquean escrituras unos segundos: aplíquela en una ventana tranquila.
- La `0053` solo reemplaza la función del disparador `aipv_head_after` (para que una versión pueda guardar `incomplete`): DDL
  idempotente, no se toca ninguna fila, y su `down` restaura la función de la `0036`.
- Las `0054` a `0057` crean las tablas de las programaciones, las autorizaciones sin conexión (el refresh token en un envelope
  AES-256-GCM) y los metadatos del anillo de claves de los tokens (dónde se guarda cada clave). Las `0058` y `0059` agregan
  `usage_ledger.turn_id`, `context` y `session_ref` (y un disparador que completa `session_ref`) para que cada cifra de costo
  cuadre. Son aditivas; cada una tiene un `down`.
- La `0060` agrega dos timestamps anulables a `turn_runs`, `backgrounded_at` y `opened_at`, y un índice parcial
  (`turn_runs_unread`). Registran que usted salió de un chat mientras la respuesta corría y cuándo lo abrió de nuevo, que es lo que
  lee el punto de no leído. No se guarda contenido. DDL idempotente; su `down` los elimina.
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
| `SCHEDULES_ENABLED` | `app.yaml` (`'1'`) | Programaciones que se ejecutan como el usuario. Desactivado si no se define; un admin también debe activar el envelope en Configuración. Ejecute `./deploy.sh --account-profile <ACCOUNT_PROFILE> <PROFILE>` una vez (un administrador de la cuenta): vea [schedules.md](schedules.md). |
| `OAUTH_CONNECTION_CLIENT_ID`, `SCHEDULES_KEY_STORE`, `SCHEDULES_KEY_SCHEMA`, `SCHEDULES_KEY_SCOPE`, `SCHEDULES_KEY_STORE_REASON` | `app.yaml`, escritos por el deploy | El client id de la integración y dónde la app guarda las claves de los tokens (`uc` por defecto). Valores simples, ninguno es un secreto. |

### Valores por defecto que cambiaron o son nuevos

| Configuración | Por defecto en 2.0.0 | Notas |
|---|---|---|
| CSP de salida | **aplicada** | Interruptor de emergencia: `CSP_EGRESS=report` (exactamente ese valor) y redeploy del mismo build. Un design system que perdió una fuente o imagen remota: permita su origen en la tarjeta de admin. [operations.md](operations.md), sección 6.17 |
| `INTENT_ROUTER` | `race` | OpenJev (`system.ai.openjev-qwen35-4b`) y Haiku empiezan juntos. Vuelva con `INTENT_ROUTER=haiku`. Un workspace sin el endpoint usa Haiku. |
| `MODEL_ROUTER` / modo del enrutamiento | `shadow` | Las decisiones se registran, nunca se aplican. `MODEL_ROUTER=off` lo desactiva. `on` exige los tres niveles definidos por un admin. |
| `TURN_RUNNER` | activado | `TURN_RUNNER=0` restaura el comportamiento anterior, adjunto, sin cambio de esquema. `TURN_MAX_MS` (600000) y `TURN_MAX_ACTIVE_PER_USER` (3) limitan un turno. |
| `DECK_VISUAL_REVIEW` | `full` | Definido en `app.yaml`; el código del servidor trata la variable ausente como `off`. `check` mantiene las verificaciones de geometría y contraste y quita la pasada de visión; `off` apaga la revisión. Haga el redeploy después de cambiarlo. Costo y límites: vea [Gobierno de costos](#gobierno-de-costos-en-producción). |
| `GENIE_FULL_EXPORT` | desactivado | La "descarga del resultado completo (CSV)" de las respuestas de Genie One no se ofrece hasta que defina `GENIE_FULL_EXPORT=on`. |
| `ARTIFACT_THUMBNAILS` | activado | `off` desactiva las miniaturas, o `deck:off`, `spreadsheet:off`, `document:off` para un solo tipo. |
| `AGENTS_ENABLED` | desactivado | Vea arriba. |
| `SCHEDULES_ENABLED` | desactivado | Vea arriba. |
| `SCHEDULES_OWNED_SCHEMA_RUNG` | desactivado | Lo lee el deploy, no la app (`scripts/schedules-oauth.sh`). Con `1`, el deploy prueba un schema propio de la app (`<catalog>.ai_prism_keys`) cuando un metastore con el modelo de privilegios 1.0 rechaza `CREATE SECRET`; sin eso, ese caso recurre a un secret scope. Déjelo desactivado hasta que su equipo de plataforma lo compruebe en vivo ([schedules.md](schedules.md)). |

### Qué cambia el comportamiento

- **Los budgets mensuales se eliminaron** (la pestaña Budgets, las reglas por usuario y por grupo, el bloqueo de turnos y el
  anillo del taxímetro). `/api/admin/budgets*` ya no existe y `/api/usage/summary` ya no devuelve `budget` ni `display`.
- **El botón de Configuración salió del encabezado y el botón de tema salió de la barra lateral**; ambos están en el menú de
  la cuenta al final de la barra lateral y en Configuración.
- **`DELETE /api/admin/shares/:id` se eliminó** (404). Use `POST /api/admin/shares/:id/revoke` con un `reason`.
- **`ensureSpGrants` se eliminó:** los grants los hace `migrate.mjs grants`.
- **El build del servidor** ahora escribe unos 30 archivos en `server-dist/` (unos 21 MB, frente a un archivo de unos 8,6 MB),
  incluido `archive-worker.mjs`. El arranque tiene rollback: vea las Notas de deploy (`APPKIT_BOOT`).
- **La revisión visual de decks queda activada después de la actualización.** Un deploy que usa el `app.yaml` tal cual ejecuta el
  navegador headless y hace las llamadas de modelo de la revisión (registradas como `deck_review`) para todo deck generado. Para
  mantener el comportamiento de la 1.4.0, defina `DECK_VISUAL_REVIEW` como `off` en el `env` de `app.yaml`.
- **Nuevas dependencias de runtime:** entre otras `echarts`, `d3-geo`, `sanitize-html`, `yauzl`, `@xyflow/react`,
  `playwright-core` y `@sparticuz/chromium` (unos 190 MB descomprimidos en `/tmp` en el primer uso, lo que ahora ocurre por defecto porque la revisión de
  slides está activada). Los avisos están en [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md).

## Límites conocidos y qué viene en la 2.x

- **Las programaciones en el Centro de Observabilidad no están en la 2.0.0** (decisión D66). No hay pestaña
  **Programaciones**: la vista de todas las programaciones con costo medio por ejecución, frecuencia, último acceso y
  **pausa** por el admin llega en la 2.x. Hasta entonces, cada dueño gestiona las suyas en `#/agents/schedules`, y los admins aprueban,
  rechazan o revocan un agente programado y definen el tope de costo por las rutas de admin de agentes
  ([operations.md](operations.md), secciones 6.22 y 6.15).
- **Primeros deploys simultáneos** de la misma app pueden crear dos integraciones OAuth. Volver a ejecutar el deploy es seguro.
  Es una condición de carrera conocida que ya existía, y está dispensada en la 2.0.0.
- **Respuestas en segundo plano:** un chat a la vez hace streaming en vivo en una pestaña; los demás terminan en el servidor y
  muestran el punto de no leído, que la app busca cada pocos segundos mientras corre una respuesta que dejó atrás. Un Detener sin confirmar tras 30 s aún puede dejar que la respuesta aparezca al recargar.
- **Los resultados de las programaciones no son en vivo.** El **punto de no leído** se actualiza cuando abre la app, cambia de
  página o vuelve a la pestaña. La **tarjeta de la programación** (última y próxima ejecución) se actualiza cuando abre la página
  de programaciones, y el **historial de ejecuciones** de una programación cuando lo expande; ninguno se actualiza mientras la
  pestaña queda abierta en otra página. Un canal de push llega en la 2.0.1. Las respuestas de chat en segundo plano son distintas:
  mientras corre una respuesta que dejó atrás, la app verifica su final cada pocos segundos.
- **La búsqueda web por un proveedor MCP no tiene precio** salvo que un administrador defina `WEB_SEARCH_PRICE_PER_1K_USD` o un
  override de precio ([web-search.md](web-search.md)); hasta entonces el diálogo dice que no tiene precio. Brave, Tavily y
  SearXNG tienen precios incorporados.
- **WebRTC desde frames con sandbox:** un script en línea en una tarjeta de design system o en un slide todavía puede abrir una
  conexión WebRTC; cerrarlo exige esos frames en su propio origen y política (previsto para la 2.x).
- Un límite de solicitudes no es un tope de gasto: los límites de tasa son por usuario y por proceso, así que varias
  instancias multiplican el tope.
- **La revisión de slides tiene límites medidos.** Medido en 60 decks generados (10 prompts, 2 design systems, 3 ejecuciones):
  - El desborde de texto llega a cero en el 97% (design system de control) a 100% (design system de referencia) de los decks,
    pero el **contraste** llega a cero en solo el 13% (referencia) y el 50% (control), frente a una meta del 95%. 46 de los 60
    decks terminan `incomplete`: un hallazgo queda y se informa, nunca se oculta.
  - Los tokens por deck suben 66% (control) a 96% (referencia).
  - El primer elemento visible tarda unos **16 a 18 s** (mediana, 12 decks de la última ejecución): es la latencia del modelo
    antes del primer token del slide, no de la revisión. La meta de 3 s no se cumple en la 2.0.0; el trabajo de latencia pasa a la 2.0.x.
  - La **comparación raster del `.pptx` no se ejecutó** en esta medición: el host de prueba no tiene LibreOffice.
  - El verificador deja pasar algunos defectos visibles: un logo claro sobre fondo claro (casi invisible en 27 de las 30
    portadas de la referencia; ninguna regla se dispara y la pasada de visión no lo corrige), un título de portada oscuro sobre
    fondo oscuro, invisible (1 deck), un texto cortado bajo un panel (1 deck), un pie de página en portugués dentro de decks en
    inglés (2 decks) y una nota al pie pegada a la grilla de tarjetas (3 decks).
  - El `/tweak` (la edición por IA del estudio) toma el idioma del `Accept-Language` del navegador, no de la configuración de
    idioma de la app, así que una elección manual de idioma puede diferir del idioma de las etiquetas de gráfico de la revisión
    allí (por defecto `pt`).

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
- **Budgets de la revisión de decks.** Las llamadas de modelo de la revisión se registran con el tipo `deck_review`, cuentan en
  los budgets y aparecen en el diálogo de Costos como "Revisión visual del deck". Cada límite tiene un valor por defecto y un
  tope y se define en el `env` de `app.yaml`: `DECK_REVIEW_LINT_FIXES` (2 por slide, máx. 4), `DECK_REVIEW_VISION_FIXES` (1 por
  slide, máx. 2), `DECK_REVIEW_FIX_CALLS` (24 por deck, máx. 100), `DECK_REVIEW_TAIL_MS` (90000 ms después del último slide, máx.
  600000) y `DECK_REVIEW_MAX_TOKENS` (400000 tokens por deck, máx. 5000000). Se aplican antes de cada llamada: una llamada reserva
  primero sus tokens (una estimación conservadora de la entrada con margen del 25%, más una salida limitada enviada como
  `max_tokens`), los slides concurrentes nunca admiten más de lo que queda, y una vez alcanzado el tope no se admite ninguna
  llamada.
- **El límite honesto.** El tope de tokens no es absoluto, porque el proveedor cuenta la entrada: el exceso es, como máximo, la
  suma de los errores de estimación de entrada de las llamadas en curso en ese momento (hasta 4 workers de slide a la vez). El
  uso real siempre se registra, y una respuesta con uso ausente o parcial cobra la reserva completa.
- **Lo que cuesta la revisión.** Unos US$ 0,29 por deck con la revisión frente a US$ 0,15 sin ella (60 decks), con el
  `deck_review` siendo cerca de la mitad, y +66% a +96% de tokens por deck. El diálogo de Costos muestra la línea `deck_review`.
- **Cómo apagarla.** Un administrador define `DECK_VISUAL_REVIEW` como `off` en el `env` de `app.yaml` (o como `check` para solo
  las verificaciones de geometría y contraste, sin la pasada de visión) y hace el redeploy. Con `off` no se inicia nada y no se
  hace ninguna llamada de revisión ([operations.md](operations.md), sección 6.21).
