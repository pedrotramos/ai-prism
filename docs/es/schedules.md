<!-- i18n: source=docs/schedules.md source-hash=92c76612404449cac122c4de58b1f15aca21ee28 status=current -->
# Tareas programadas

[English](../schedules.md) · [Português (Brasil)](../pt-BR/schedules.md) · **Español**

Una tarea programada es una pregunta que AI Prism vuelve a hacer por ti a la hora que elijas (cada hora, cada lunes a las
8:00). Cada respuesta llega a un chat tuyo, con un punto de no leído en **Mis tareas programadas**, **aunque no tengas la
sesión abierta**. El turno se ejecuta **como tú**: con tus propios permisos sobre cada tabla, herramienta y modelo, igual
que si hubieras escrito el prompt.

Esta página explica cómo funciona para el usuario, el paso único del despliegue, por qué después no hay nada que rotar, qué
se guarda y dónde, cómo apagarlo, cómo corregir cada código de error, cómo auditarlo y qué hacer ante un incidente.

> **Estado: apagado por defecto.** Define `SCHEDULES_ENABLED` como `'1'` en `app.yaml` (hay una línea comentada), vuelve a
> desplegar, completa el [paso único del despliegue](#el-paso-único-del-despliegue) y pide a un administrador que active el
> sobre en Configuración. Consulta [Encender y apagar](#encender-y-apagar).

## Cómo funciona (para el usuario)

1. **Pregunta en el chat.** Recibes una respuesta y dices "repite esto cada hora".
2. **Confirma la tarjeta.** El asistente propone una **tarjeta de programación** (pregunta, frecuencia, próxima ejecución).
   Elige **Programar**.
3. **Una ventana de autorización, una vez.** La primera vez se abre una ventana pequeña, dice "Conectando con tu cuenta…" y se
   cierra sola en un segundo o dos. Estás autorizando a AI Prism a ejecutar tus programaciones con tus permisos mientras
   estás sin conexión. Las siguientes programaciones no abren ventana. Si el navegador bloquea la ventana, la tarjeta ofrece
   **Autorizar**, que hace lo mismo en la misma pestaña y te devuelve al chat.
4. **Se ejecuta mientras estás sin conexión.** Nada se ve y nada depende de tu navegador. En cada horario la app ejecuta el
   turno como tú, por el mismo camino que `/api/chat` (tus herramientas, comprobaciones de admisión y tope de costo).
5. **Los resultados son chats.** Cada ejecución es un chat, con la pregunta y la hora en el título. **Mis tareas
   programadas** muestra la última ejecución y la abre.

**La pantalla de consentimiento, una vez.** La primera vez que un usuario autoriza, Databricks muestra su propia pantalla de consentimiento con lo que AI Prism puede usar en su nombre. Toda autorización posterior, incluida **Renovar**, es silenciosa: la ventana se abre y se cierra sola.

**Qué puede y qué no puede usar un turno programado.** Sus permisos son más estrechos que los de un chat: no escribe archivos, no inicia jobs y no toca el workspace. Una herramienta que necesita más se retiene, nunca se intenta, y la tarjeta lo dice antes de que confirmes (consulta [qué puede usar una ejecución programada sin conexión](#qué-puede-usar-una-ejecución-programada-sin-conexión)).

**Renovar.** La autorización dura 365 días. En sus últimos 30 días un banner muestra la fecha y dice que tus programaciones siguen hasta entonces, con un botón **Renovar**: un clic abre la misma ventana que se cierra sola y empieza otros 365 días. Pasada la fecha, las programaciones se pausan hasta que renueves.

**Desactiva** cuando quieras en **Mis tareas programadas**: se borra la autorización y todas tus programaciones se pausan.

## El paso único del despliegue

Dos personas, una vez. Nada de esto se repite.

1. **Un account admin crea la integración** (una integración de app OAuth pública en tu cuenta de Databricks) y quien
   despliega concede al service principal de la app lo que necesita en Unity Catalog. Un comando hace ambas cosas:

   ```bash
   ./deploy.sh --account-profile <ACCOUNT_PROFILE> <PROFILE>
   ```

   Ejecuta `scripts/schedules-oauth.sh`, que es idempotente: encuentra la integración por nombre o la crea
   (`confidential: false`, PKCE S256, refresh tokens de un solo uso, refresh deslizante de 90 días y una autorización de 365 días),
   mantiene la URL de redirección (`<app url>/api/schedules/grant/callback`) y los scopes al día con la app, y escribe el
   **client id** (no es un secreto) como valor simple `OAUTH_CONNECTION_CLIENT_ID` en `app.yaml`.

   **La integración se crea como conexión "AI agent"** (`is_agent: true`), no como "Standard application". Por qué: el
   turno programado es software que actúa por el usuario mientras está ausente, por eso el log de auditoría etiqueta sus
   acciones como hechas por un agente, y las políticas de Unity Catalog que restringen agentes se aplican **además** de los
   permisos del propio usuario. **Nota para el operador:** una política de UC que restringe agentes ahora también se aplica
   a los turnos programados; una política restrictiva aparece como *permission denied* en una ejecución programada (el mismo
   prompt escrito en el chat no se ve afectado). El campo `is_agent` **no está en la referencia pública de la API**: salió de
   la propia solicitud de la consola de la cuenta, así que el script crea la integración con `databricks api post` y la lee de
   vuelta. Si la API rechaza el campo, el script se detiene, imprime los valores, y creas la conexión a mano en
   **Settings > App connections** como *AI agent* con esos valores y vuelves a ejecutar (el script la encuentra por nombre).
   El tipo no se puede cambiar después, así que una **integración Standard existente nunca se borra ni se recrea por la ruta de migración**: el script
   avisa y sigue con ella (solo la bandera de incidente `--recreate-integration` borra una integración, y entonces crea la nueva como AI agent). Para migrar, vuelve a ejecutar con `SCHEDULES_OAUTH_RECREATE_AS_AGENT=1`; crea una nueva
   integración *AI agent* llamada `AI Prism - <app> - agendamentos - agent` junto a la anterior (no se borra nada) y cambia el
   client id en `app.yaml`. Todos los usuarios autorizan sus programaciones de nuevo. Borra la integración anterior en la
   consola de la cuenta cuando nadie la necesite.
2. **Dónde guarda la app las claves de token: la escalera del key store.** El despliegue decide, una vez, y escribe la respuesta
   como valores simples en el bloque `schedules-oauth` de `app.yaml` (`SCHEDULES_KEY_STORE` y, cuando hace falta,
   `SCHEDULES_KEY_SCHEMA`, `SCHEDULES_KEY_SCOPE`, `SCHEDULES_KEY_STORE_REASON`; ninguno es un secreto). La app nunca cambia sola
   y nunca sondea (`scripts/schedules-oauth.sh:8-27`, `server/keyStores.ts:246-264`). Los peldaños, en orden:
   1. **`uc` (el valor por defecto).** El script concede al service principal de la app, sobre el schema de la app, lo que
      necesita para ser dueño de sus propios secretos de clave en Unity Catalog (funciona cuando quien despliega es dueño del
      schema; si no, un dueño del schema ejecuta esto una vez):

      ```sql
      GRANT USE CATALOG ON CATALOG <catalog> TO `<app service principal application id>`;
      GRANT USE SCHEMA, CREATE SECRET ON SCHEMA <catalog>.<schema> TO `<app service principal application id>`;
      ```

      Nadie más recibe `READ SECRET`. La app es dueña de lo que crea, así que puede leer, actualizar y borrar sus propios
      secretos de clave.
   2. **`uc` en un schema propio (apagado por defecto).** Solo cuando el peldaño 1 falla porque el metastore está en el modelo
      de privilegios 1.0 (`CREATE SECRET` "no aplica") y solo con `SCHEDULES_OWNED_SCHEMA_RUNG=1`: el script crea
      `<catalog>.ai_prism_keys`, hace dueño de él al service principal de la app (un dueño puede crear secretos sin ese
      privilegio) y escribe `SCHEDULES_KEY_SCHEMA=ai_prism_keys`. Sigue apagado hasta que se compruebe en vivo
      (`scripts/schedules-oauth.sh:98-101,266-287`).
   3. **`secret_scope`.** Solo cuando el peldaño 1 falla por ese mismo motivo del modelo de privilegios y el peldaño 2 está
      apagado o falla. El service principal de la app **crea por sí mismo el secret scope del workspace**, llamado
      `aiprism-<app name>-schedule-keys`, y el despliegue no concede nada. Antes de crear cualquier clave, la app lee la ACL del
      scope y exige que sea **exactamente `{service principal de la app: MANAGE}`**
      (`server/domains/schedules/keyRotation.ts:7-8,144-148`). Conceder ACLs de scope exige un workspace Premium o superior; en uno que
      no pueda, la comprobación falla de forma cerrada (consulta [los estados](#la-tarjeta-del-admin-y-los-estados-del-key-store)).
   4. **Desactivado.** Cualquier otro fallo al conceder (por ejemplo, que quien despliega no sea dueño del schema) deja las
      programaciones **desactivadas**: el secret scope es para metastores antiguos, no una forma de ocultar un problema de
      permisos que puedes corregir.

   **La comprobación es una línea.** El script imprime `==> key store: <backend> (<ref>), reason: <reason>`: por ejemplo
   `key store: uc (<catalog>.<schema>)` o `key store: secret_scope (aiprism-<app>-schedule-keys), reason: privilege_model_1_0`.
   `<reason>` es `privilege_model_1_0` u `operator` y no aparece en el `uc` simple por defecto
   (`scripts/schedules-oauth.sh:370-375`). Lee esa línea después de cada despliegue.

   **Un `uc` registrado nunca se degrada.** Si `app.yaml` ya registra `uc` (peldaño 1, o elección del operador), un despliegue
   posterior que vea "no aplica" no lo mueve a un secret scope: deja las programaciones desactivadas y lo dice. El único camino
   de `uc` a `secret_scope` es la bandera del operador `./deploy.sh --account-profile <ACCOUNT_PROFILE>
   --key-store secret_scope <PROFILE>` (una herramienta de incidentes; `--key-store uc` es la sustitución opuesta; ambas se
   saltan la detección y aparecen con el motivo `operator`). `scripts/schedules-oauth.sh:344-350,358-361`, `deploy.sh:45-49`.

   **La app se eliminó y se volvió a crear (`secret_scope`).** Una Databricks App recreada recibe un service principal **nuevo**, pero el
   scope `aiprism-<nombre de la app>-schedule-keys` (con su llavero) sigue existiendo y nadie tiene ya una ACL en él, así que la app
   registra `token key ring: load failed (key_store_unavailable)` y la tarjeta dice que el key store no está disponible. Ejecute el
   deploy de nuevo con `--account-profile`: cuando el key store elegido es `secret_scope` y el scope ya existe, el deploy (ejecutado por
   un admin del workspace) da al service principal de la app `MANAGE` sobre él con `secrets put-acl`. Es idempotente, nunca quita otra ACL,
   nunca lee ni escribe un secreto y no imprime ningún principal. La clave existente se **conserva** (las autorizaciones guardadas se
   cifran con ella; rotarla o borrarla las terminaría). Si el scope aún no existe, nada cambia: la app lo crea. Si no se puede definir la
   ACL, el script avisa y los agendamientos quedan desactivados (código de salida 0, como en los otros fallos de grant).

   **Qué significa "desactivado" y cómo corregirlo.** `app.yaml` queda sin los valores del key store, las programaciones
   aparecen como *no configuradas* y el script imprime un aviso con la causa y el comando para volver a ejecutar. La
   integración sigue existiendo. Corrige la causa (concede al service principal de la app los grants anteriores, o pide a un
   dueño del schema que los ejecute), vuelve a ejecutar
   `scripts/schedules-oauth.sh --account-profile <ACCOUNT_PROFILE> --app <app name> <PROFILE>` y vuelve a desplegar. Un
   metastore que se actualice después no necesita nada especial: el siguiente despliegue mueve las claves con una rotación
   forzada al store configurado, y las claves antiguas se retiran solas.

   **En un primer despliegue basta una pasada:** el paso de la cuenta corre justo después del auto-config (que crea el catálogo
   y el schema) y antes de publicar la app (`deploy.sh:531-533`).

**Sin un account admin**, `deploy.sh` igualmente termina e imprime una línea con el comando que ejecuta un account admin
(`./deploy.sh --account-profile <ACCOUNT_PROFILE> --schedules-oauth-only <PROFILE>`). Hasta entonces las programaciones
aparecen como *no configuradas*: la pestaña queda desactivada, con un hover que dice que el administrador aún no las
configuró.

**Comprobación:** la línea `key store:` de arriba y Configuración → Administradores, que muestra la integración (pública,
client id, política), el llavero y un botón **Verificar** (`POST /api/admin/oauth-connection/verify`, una llamada a propósito
inválida, nunca cambia nada). Un client conocido responde `400 invalid_request` "Invalid authorization code"; un client id desconocido, `401 invalid_client`.

**Primer despliegue: la primera clave aparece sola, sin reiniciar.** La primera solicitud después de un despliegue aplica las
migraciones de la base de datos, y la primera clave `k1` necesita la migración 0057. La comprobación de rotación de claves del
motor puede correr antes, así que primero pregunta si el schema está al día (existe la función `aip_token_key_refs()`) y, si no,
**aplaza**: no crea nada, no toma ningún lock y no gasta su límite de una hora
(`server/domains/schedules/keyRotationWiring.ts:44-77`). El motor lo reintenta en el siguiente despertar de la base de datos: una
lectura de arranque, un horario vencido o una solicitud de usuario, que actualiza la caché del motor como máximo cada 5
minutos. Son hasta 12 reintentos y luego cada hora (`server/domains/schedules/engine.ts:90-94,148-171,355-359`). Cuando el schema está
al día, el líder crea `k1` y registra `key rotation: created k1` (`server/domains/schedules/keyRotation.ts:280`). Nadie reinicia nada.
Como comprobación de cordura tras el primer despliegue, busca esa línea (o una clave principal en la tarjeta del admin) antes
de depender de las programaciones; hasta que exista, el estado del key store en la tarjeta es "aún no hay una clave
utilizable", el panel de Tareas programadas dice que el key store no está listo, y un usuario que intente autorizar ve la
página "inténtalo de nuevo en unos instantes" (consulta [la ventana de autorización](#rutas-y-la-ventana-de-autorización)).

## Nada que rotar

Después de ese paso nadie rota nada, nunca.

- **Sin client secret.** La integración es un *cliente público*: no hay secreto que venza ni que se filtre, y tampoco habría
  forma de rotarlo (la plataforma no tiene llamada de rotación; el único camino a un secreto nuevo es una integración
  nueva, lo que haría que todos los usuarios autoricen de nuevo). La RFC 9700 §2.2.2 acepta un cliente público cuyos
  refresh tokens rotan, y estos rotan.
- **Refresh tokens de un solo uso.** Cada uso devuelve un refresh token nuevo y el anterior queda gastado; el nuevo se guarda en la misma transacción de la base de datos antes de usar el access token. La plataforma tolera la reutilización de un token gastado durante un instante muy corto (alrededor de un segundo funcionó en la comprobación en vivo), pero no por mucho tiempo: una reutilización tras unos dos minutos fue rechazada y **revocó también el token más nuevo**, terminando toda la autorización. Por eso un token gastado nunca se presenta de nuevo, y la app lo garantiza con un lock de base de datos por dueño y un marcador de operación en curso (`shared/schedulesOauth.ts:50-51`).
- **Refresh deslizante de 90 días, autorización de 365 días.** Un refresh token vale 90 días desde su último uso y, con tokens de un solo uso, la plataforma exige un límite absoluto de como máximo un año; por eso cada autorización dura 365 días desde que se dio (la app guarda la fecha final; una rotación nunca la mueve). **Renovar** en los últimos 30 días da una nueva. Las programaciones siguen hasta la fecha. Una política cambiada vale solo para autorizaciones nuevas. La app mantiene el refresh vivo sola: como máximo una vez por hora, una autorización no renovada en 7 días se usa una vez (el access token se
  descarta), pero solo para un dueño que aún tiene una programación activa, que sigue activo y que sigue con `CAN_USE` en
  la app. Un usuario que no vuelve y no tiene programación no se mantiene vivo: su autorización caduca y su fila se borra
  junto con su última programación.
- **La clave de cifrado se rota sola.** Los refresh tokens se cifran con una clave que vive en el key store configurado
  (consulta [la escalera](#el-paso-único-del-despliegue)): por defecto los **secretos de Unity Catalog**, llamados
  `<catalog>.<schema>.schedules_token_key_k<N>`; en un metastore en el modelo de privilegios 1.0, un secret scope del workspace
  que la app creó (`<scope>/schedules_token_key_k<N>_<12 hex>`, un nombre nuevo para cada clave, porque escribir en un scope
  sobrescribe). Nunca en una variable de entorno, un archivo ni la base de datos (`server/keyStores.ts:1-12`). La app crea `k1` la primera vez, crea `k(N+1)` cuando la clave más nueva
  supera los 90 días, y cada réplica la adopta en minutos (la lista de claves se guarda en caché 10 minutos). Las filas pasan
  a la clave nueva en su siguiente escritura, que el keep-alive garantiza al menos cada semana. `kN` se borra cuando ninguna
  fila la usa o 97 días después de su sucesora, lo que ocurra primero; una fila que aún esté en ella para entonces pasó 90
  días sin renovarse y se marca como vencida. Una rotación que falla deja funcionando la clave anterior. Solo una réplica
  rota a la vez (un advisory lock) y la base de datos no guarda material de clave, solo ids y fechas.

**Nada depende de un administrador.** La clave y el refresh se rotan solos; la única acción recurrente es el **Renovar** de un clic del propio usuario, una vez al año, mostrado 30 días antes. La tarjeta del admin tiene un botón **Rotar clave ahora**, solo para incidentes (consulta el [runbook](#runbook-de-incidente)): llama a `POST /api/admin/schedules/rotate-key`, solo para administradores, y escribe una fila de auditoría `started` **antes** de actuar, así que si la auditoría no se puede escribir no se rota nada; una segunda fila registra cómo terminó (`server/domains/schedules/routes/schedulesRotateKey.ts:1-11,39-62`).

## Qué se guarda y dónde

| Qué | Dónde | Notas |
|---|---|---|
| Client id de la integración | `app.yaml` (valor simple) | no es un secreto |
| Refresh token, uno por usuario con programación | Lakebase, tabla `schedule_grants`, cifrado (AES-256-GCM, ligado al dueño y al cliente) | row-level security: solo el dueño; un administrador ve conteos, nunca filas |
| Access token (una hora) | memoria, durante un único despacho | nunca se guarda, nunca se registra en logs |
| Llavero de claves de token | secretos de Unity Catalog, propiedad del service principal de la app | se lee por la API REST de Unity Catalog con la credencial de plataforma de la propia app |
| Ids y fechas de las claves | Lakebase, tabla `schedule_token_keys` | sin material de clave |
| Programaciones, ejecuciones, despachos | Lakebase | sin cambios |
| Prompts y respuestas | los chats del propio usuario | como en el chat |

Ningún token, refresh token, clave ni código se escribe en un log, un cuerpo de respuesta ni una fila de auditoría. Solo
códigos fijos.

**La lista de scopes permitidos.** Un turno programado solicita `OFFLINE_SCOPES` más los scopes de inicio de sesión `BASE_SCOPES` (`openid`, `email`, `offline_access`) y nada más (`server/domains/schedules/offlineGrant.ts:381`). `OFFLINE_SCOPES` (`shared/schedulesOauth.ts:7`) es: model serving, SQL, Genie, vector search, AI Gateway y lectura del usuario
actual. Nunca tiene `all-apis`, `jobs`, `workspace`, `sandbox`, `files`, `apps`, `clusters`, `pipelines` ni `postgres`
(`FORBIDDEN_SCOPES`): nada que pueda escribir o ejecutar código como el usuario. Esto se impone tres veces: el script de
despliegue, una prueba de lint sobre las dos listas y el callback de autorización, que rechaza una autorización que traiga alguno (`grant_scope_invalid`). El callback solo acepta una autorización que tenga todos los scopes offline y ninguno de los prohibidos; no exige que el eco de la plataforma sea idéntico y compara nombres de scope equivalentes por alias (`SCOPE_ALIASES`, `shared/schedulesOauth.ts:95-100`).

**Qué puede hacer el scope `genie`.** El scope `genie` de la plataforma permite a AI Prism, actuando como tú, también editar los espacios de Genie que tú puedes editar. Las ejecuciones programadas de AI Prism solo listan, leen y preguntan: una prueba de lint hace fallar el build si algún código del servidor llama a PATCH, PUT o DELETE sobre `/api/2.0/genie/spaces` (`server/domains/schedules/schedule.lint.test.ts:128-142`). `dashboards.genie` no se solicita.

## Qué puede usar una ejecución programada sin conexión

Una ejecución programada solo tiene la autorización offline, así que cada herramienta se clasifica antes de la ejecución (`offlineToolClass`, `shared/schedulesOffline.ts:73-91`). Una herramienta `interactive_only` se **retiene** de la ejecución, nunca se intenta: la tarjeta la nombra antes de que confirmes, el chat de la ejecución empieza con un aviso y la ejecución sigue con éxito. Una herramienta retenida nunca pausa una programación.

| Herramienta | Offline | Por qué |
|---|---|---|
| Genie One (datos de la empresa) | `offline_ok` | funciona con el scope `ai-gateway` (verificado en vivo) |
| Búsqueda web | `offline_ok` | funciona con el scope `ai-gateway` (verificado en vivo) |
| Espacios de Genie | `offline_ok` | scope `genie`; solo listar, preguntar y leer |
| Vector Search | `offline_ok` | scope `vector-search` |
| SQL (tablas y funciones) | `offline_ok` | scope `sql` |
| Model serving | `offline_ok` | scope `model-serving` |
| Generación de imágenes | `interactive_only` | necesita Files (el volumen de Unity Catalog) |
| Skills de Unity Catalog | `interactive_only` | se leen por Files |
| Files | `interactive_only` | `files` está prohibido offline |
| Agentes | `interactive_only` | no comprobado offline |
| Otros servicios MCP del gateway | `interactive_only` | no comprobado offline |

Si la comprobación de arranque de la propia app descubre que el gateway rechaza la autorización offline, Genie One y la búsqueda web también pasan a `interactive_only` (motivo `gateway_mcp`, `shared/schedulesOffline.ts:83`).

## Límites y el sobre del administrador

- **Como máximo una ejecución por hora por programación.** Una frecuencia cuyas dos próximas ejecuciones, en 7 días, quedan a
  menos de 60 minutos una de otra se rechaza con `frequency_too_high`. El mínimo del administrador solo puede subirlo. **No
  hay total por usuario**: tres programaciones por hora están bien.
- **Por usuario:** un máximo de programaciones (sobre). **Por ejecución:** el tope de costo (`maxRunCostUsd`) y los budgets
  del usuario, como en el chat.
- **Muchos usuarios:** en un workspace con muchos usuarios, sube `AGENTS_MAX_CONCURRENT_RUNS` (por defecto 2, máximo 20) para que
  las ejecuciones de la hora en punto no queden en cola durante minutos.
- **Sobre (admin, Configuración → Agentes → Tareas programadas):** encendido/apagado, costo máximo por ejecución, máximo de
  programaciones por usuario, piso por hora. Apagarlo detiene al instante las reclamaciones y, mientras esté apagado, **ningún nuevo uso de una credencial de usuario empieza por ningún motivo**: ni ejecuciones, ni emisiones del keep-alive, ni la autoverificación de arranque (la rotación del llavero puede continuar; no usa token de usuario). Las autorizaciones siguen envejeciendo: al encenderlo, el keep-alive se reanuda en el siguiente despertar de la base de datos ya existente, y una autorización que supere la ventana de 90 días de refresh con el sobre apagado exige que su dueño use **Renovar**. Enciende o apaga las programaciones solo ahí (o con
  `PUT /api/admin/schedules/settings`): la escritura y cada reclamación se serializan en la base de datos, así que ninguna
  ejecución nueva empieza después de confirmado el apagado. Un `UPDATE` manual de `schedules_enabled` en SQL se salta esa barrera. **Qué garantiza "apagado".** Cada renovación (un
  horario, un keep-alive, un reintento) y cada intercambio de código de autorización lee el interruptor persistido en la base
  de datos inmediatamente antes de presentar una credencial de usuario, e iniciar una autorización también lo lee. Apagado no
  presenta nada y responde `admin_off`; un token que vuelva después de apagar el interruptor se descarta
  (`server/domains/schedules/offlineGrant.ts:432,540`, `server/domains/schedules/routes/schedulesGrant.ts:219,261`). El límite aceptado: una llamada que
  ya pasó la puerta aún puede salir, así que **como máximo una llamada en curso por flujo (la renovación programada y el
  callback de autorización) por usuario por réplica, es decir, como máximo dos**, dentro de una ida y vuelta a la base de datos
  más el timeout de 10 segundos del endpoint de token.
- **Nunca ejecutes el motor en local contra una base de datos compartida.** El motor, el keep-alive y la rotación de claves solo arrancan dentro del despliegue de referencia (`DATABRICKS_APP_NAME`, comparado con `SCHEDULES_APP_NAME` cuando está definido), o con `SCHEDULES_ENGINE_LOCAL=1` en una base cuyo `app_settings` la marque como no productiva (`server/domains/schedules/engineGuard.ts:1-23`). Un proceso local sobre la base compartida presentaría refresh tokens de usuarios reales, lo que puede destruirlos. **Una restauración point-in-time o una copia por branch de la base de datos termina con todas las autorizaciones** (la copia guarda refresh tokens ya gastados de una familia de un solo uso): después de una, cada usuario elige **Renovar** una vez.
- **Costo.** Cero cómputo de jobs: no hay job, notebook ni clúster. El costo del LLM recae en el usuario (`requester` es el
  usuario, con el contexto de uso de la app) en el ledger de uso con el tipo `scheduled`, y se aplican los budgets del
  usuario.

## Encender y apagar

1. Requisitos: un key store que el despliegue pudo preparar (secretos de Unity Catalog, o el secret scope de un metastore antiguo; consulta [la escalera](#el-paso-único-del-despliegue) y [los estados de la tarjeta](#la-tarjeta-del-admin-y-los-estados-del-key-store)),
   usuarios con `CAN_USE` en la app, y que la app alcance el host del workspace para el endpoint de token.
2. Haz el [paso único del despliegue](#el-paso-único-del-despliegue), define `SCHEDULES_ENABLED` como `'1'` en `app.yaml` y vuelve a desplegar.
3. Un administrador activa el sobre en **Configuración → Agentes → Tareas programadas**.
4. **Interruptores, del más suave.**
   - *Sobre apagado* (inmediato): nada se reclama, ejecuta ni emite para un usuario. Las programaciones y las autorizaciones se conservan; al volver a encenderlo se reanudan sin recuperar horarios perdidos (una autorización que superó los 90 días mientras tanto exige **Renovar**).
   - *Quitar `SCHEDULES_ENABLED` y volver a desplegar*: las rutas responden 404 y el motor se detiene. Las tablas quedan.
   - *Borrar la integración* (un account admin, `databricks account custom-app-integration delete <id>`): todo refresh token
     se rechaza: el endpoint de token responde `401 invalid_client` (observado en vivo; cuánto tarda en detenerse una autorización activa no se midió). Es el interruptor para todos. Consulta el [runbook](#runbook-de-incidente).
   - La concesión es la única identidad: `SCHEDULES_IDENTITY` ya no existe. Un valor que quede en el entorno de un despliegue antiguo se ignora y el servidor lo registra una vez al arrancar.
     `grant`.

## Baja de personas

- **Usuario desactivado:** se rechaza el refresh y la app también comprueba `active` en cada emisión: el código es
  `owner_inactive` y, en una transacción, **todas** las programaciones de la persona se pausan como
  `paused_system('owner_inactive')`. La lista del admin las muestra en "inactivas". Nada se ejecuta como service principal.
- **El usuario pierde `CAN_USE` en la app:** `app_access_revoked`, la misma pausa.
- **El usuario pierde un grant de datos:** la herramienta falla dentro del turno, como en el chat.
- **El usuario pulsa Desactivar:** se borra la fila y las programaciones se pausan como `not_authorized`. La plataforma no
  tiene llamada de revocación, así que el último access token (una hora) simplemente caduca; un refresh token robado lo
  sobreviviría, y por eso el [runbook](#runbook-de-incidente) borra la integración.
- **Usuario reactivado:** autoriza una vez más; las programaciones se reanudan sin recuperar horarios perdidos.
- **App borrada:** nada puede emitir. Borra la integración para terminar con los refresh tokens.

## La tarjeta del admin y los estados del key store

Configuración → Administradores muestra, para las programaciones, la línea de la integración (cliente público, client id), la
línea del llavero (clave principal, creada, próxima rotación, último resultado; o "aún no creado"), un bloque **Almacén de
claves**, el botón **Rotar clave ahora**, solo para incidentes, y un enlace sobre cómo auditar el uso de las claves
(`client/src/components/OauthConnectionAdminCard.tsx:195-282`). El bloque del key store muestra (`:215-246`, lógica de estado
en `client/src/lib/keyStoreCard.ts:33-47`):

- **Backend y Ubicación**: `Secretos de Unity Catalog` con `<catalog>.<schema>`, o `Secret scope` con el nombre del scope.
  Nunca una clave, un valor ni la dirección de uno. Estas dos filas, y no el motivo, dicen dónde van las nuevas claves.
- **Por qué** (solo cuando hay un motivo): un **código de causa** que registra por qué el despliegue eligió este store, no cuál
  store es. `privilege_model_1_0` significa que el metastore está en el modelo de privilegios 1.0 y no se pudo conceder
  `CREATE SECRET` en el schema de la app; lo escriben tanto el peldaño del secret scope **como el del schema propio**, así que
  `backend = Secretos de Unity Catalog, motivo = privilege_model_1_0` es una lectura normal del peldaño del schema propio
  (`scripts/schedules-oauth.sh:347-352`). `operator` significa que alguien pasó `--key-store`. La frase de la tarjeta para
  `privilege_model_1_0` habla de un secret scope que la app crea por sí misma; léela junto con la fila de Backend, que es la
  verdad sobre qué store está en uso.
- **Una línea de estado y, cuando hay algo que hacer, una línea de acción.** Se aplica exactamente un estado, en este orden
  de precedencia (`keyStoreCard.ts:39-44`):

| Estado en la tarjeta | Cuándo | Qué significa y qué hacer |
|---|---|---|
| "Aún no hay una clave utilizable" (`missing`) | no se pudo cargar el llavero (`keyRingState = key_unavailable`) | no hay nada en caché y aún no existe una clave, o no se pudo alcanzar el store: transitorio. La app crea la primera clave por sí misma poco después del primer acceso (consulta [primer despliegue](#el-paso-único-del-despliegue)); si sigue así, comprueba que la app llega al store o vuelve a ejecutar el despliegue con `--account-profile` |
| "El almacén de claves no está disponible para la app, así que las programaciones están desactivadas" (`unavailable`) | `keyRingState = uc_secrets_unavailable` o `key_store_unavailable`: la app no puede usar los secretos de Unity Catalog (o no tiene un scope utilizable) | **las programaciones están desactivadas.** Corrige la causa y vuelve a ejecutar el despliegue con `--account-profile`. En un metastore 1.0 el despliegue elige por sí mismo el secret scope, así que solo deberías ver esto cuando la concesión falló por otro motivo. Tras eliminar y recrear la app con `secret_scope`, el scope existe pero el nuevo service principal no tiene acceso: ejecuta el despliegue de nuevo con `--account-profile` |
| "El almacén de claves no está configurado correctamente, así que las programaciones están desactivadas" (`not_configured`) | `keyRingState = not_configured`: faltan los valores del key store o están mal formados (`key_store_misconfigured`; falla de forma cerrada) | vuelve a ejecutar el despliegue |
| "El secret scope puede ser leído por otras personas, así que no se crea ninguna clave nueva ni se sella nada nuevo" (`exposed`) | la ACL del scope no es exactamente `{service principal de la app: MANAGE}`: una entrada extra, un nombre que tomó otra persona, o una ACL que la app no puede leer (`key_store_exposed`; `server/keyStores.ts:150-167`, `server/domains/schedules/keyRotation.ts:141-148`) | las autorizaciones guardadas siguen descifrando. La app nunca quita la ACL de otra persona: un administrador del workspace quita la entrada extra una vez, y el estado desaparece en la siguiente comprobación de la rotación. La vista también lista las entidades extra (`exposedPrincipals`), que la tarjeta no muestra |
| "Aún se leen claves antiguas de otro lugar tras un cambio de backend ({n})" (`draining`) | `keyStore.draining > 0` | nada que hacer: se retiran solas |
| "El llavero está cargado" (`ok`) | ninguna de las anteriores | nada que hacer |

Cuando no se pudo leer una clave registrada (`old_key_unreadable`), la tarjeta añade "Claves que no se pudieron leer: {n}";
solo se afectan las autorizaciones selladas con esa clave, que muestran `key_unavailable` hasta que vuelva a ser legible. La
línea anterior "UC secrets no está disponible para la app, así que las programaciones están desactivadas…" se mantiene para
`uc_secrets_unavailable` (`OauthConnectionAdminCard.tsx:271-275`).

### Preparación en el panel de Tareas programadas

Configuración → Agentes → Tareas programadas dice **por qué las programaciones aún no pueden ejecutarse**, con las mismas
comprobaciones que usa el inicio de la autorización del usuario
(`client/src/components/schedules/AdminSchedulesPanel.tsx:98-112`, `server/domains/schedules/routes/adminSchedules.ts:60-86`). La respuesta son
solo booleanos (ningún client id, host ni nombre de scope sale del servidor):

- `integration`: la integración de inicio de sesión que configuró el despliegue está presente: el client id
  (`OAUTH_CONNECTION_CLIENT_ID`), el host del workspace y la dirección de la propia app para la redirección
  (`server/domains/schedules/offlineGrant.ts:173-179`);
- `keyStore`: **el llavero puede cifrar**, la misma comprobación que hace el inicio de la autorización. Una configuración de
  store que la app sabe interpretar no basta: un store sin definir asume Unity Catalog y se interpreta bien aunque no tenga
  ninguna clave, así que "listo" ya no dice listo antes de que exista la primera clave;
- `ready`: ambas. Cuando no está listo, el panel lista lo que falta y la acción (el administrador de la cuenta vuelve a
  ejecutar el despliegue con `--account-profile`). **Encender las programaciones antes de eso igualmente se guarda**; empiezan
  cuando termine la configuración.

El panel espera como máximo **5 segundos** al llavero. Una sonda que no ha respondido para entonces es **indecisa, no "no
listo"**: se informa como lista y se marca con `readinessSlow: true` en la respuesta (el inicio de la autorización, que espera
sin plazo, tampoco ha rechazado). Solo una respuesta es veredicto: un llavero que rechaza, o que no puede cifrar, no está
listo (`adminSchedules.ts:60-86,117-121`). El propio panel muestra la línea "listo" para una sonda lenta; `readinessSlow`
sirve para la monitorización.

**Quién puede leer la clave.** Con `uc`, solo el service principal de la app (el dueño); los metastore admins y quien tiene
`MANAGE` no pueden leer un valor, pero pueden concederse `READ SECRET`, lo que se audita. Con `secret_scope`, el service
principal de la app **y todo administrador del workspace** pueden leer el scope sin ningún grant (la plataforma da `MANAGE` en
todo scope a los administradores del workspace), y quien un titular de `MANAGE` añada. Esas lecturas se auditan, no se
impiden. Es el costo aceptado del peldaño del secret scope en un metastore en el modelo de privilegios 1.0.

## Solución de problemas

Cada código de abajo aparece en la ejecución, en la tarjeta o en la vista del admin. **Renovar** significa: abre **Mis
tareas programadas** y elige **Renovar** (la misma ventana de un clic que la primera vez).

### La página de consentimiento muestra un nombre ilegible y la autorización falla

Una integración creada por un deploy antiguo tiene un nombre con punto medio. La página de consentimiento de Databricks lo muestra ilegible y luego rechaza la
autorización (`Unexpected consent data received`), así que no llega ningún callback. El deploy ahora la nombra en ASCII puro (`AI Prism - <app> - agendamentos`).
Volver a ejecutar `./deploy.sh --account-profile ...` reconoce la antigua y avisa, pero no la reemplaza, porque reemplazarla termina todas las autorizaciones
guardadas. Ejecuta con `--recreate-integration` cuando estés listo: cada usuario entonces autoriza de nuevo. No ejecutes dos primeros deploys de la misma app a la vez,
porque cada uno puede crear una integración; si ocurre, conserva una y borra la otra.

### Códigos de autorización (`GrantCode`, `shared/schedulesOauth.ts`)

Lo que ocurre con un horario vencido está en `grantDisposition` (`server/domains/schedules/grantDispatch.ts`): **pausa** (las
programaciones del dueño se pausan como `paused_system` con este motivo), **reintento** (se reintenta en el siguiente tick
dentro del período de gracia; después la ejecución queda `skipped`; nada se pausa) u **omitir** (se omite el horario; nada se
cuenta como fallo; nada se pausa).

| Código | Horario | Significado | Solución |
|---|---|---|---|
| `not_authorized` | pausa | Sin autorización (nunca autorizó, o Desactivar) | Programa de nuevo o **Renovar** |
| `grant_expired` | pausa | La autorización de 365 días terminó, el refresh caducó (90 días sin uso), o la fila estaba en una clave retirada | **Renovar** |
| `grant_revoked` | pausa | La plataforma respondió que la autorización fue revocada, **o se recreó la integración**: el client id de la autorización ya no coincide, así que no se envía nada a la plataforma y no se escribe nada (`server/domains/schedules/offlineGrant.ts:518`) | **Renovar**; si es inesperado, consulta el [runbook](#runbook-de-incidente) |
| `owner_inactive` | pausa | El dueño no es un miembro activo del workspace | Reactiva la cuenta y luego reanuda las programaciones |
| `app_access_revoked` | pausa | El dueño ya no tiene `CAN_USE` en la app | Concede `CAN_USE` y reanuda |
| `grant_identity_mismatch` | pausa | La cuenta que autorizó no es el usuario con sesión (un navegador compartido) | Entra como el usuario correcto y **Renovar** |
| `grant_scope_invalid` | pausa | A la autorización le falta un scope offline o trae uno prohibido | Un admin vuelve a ejecutar el script de despliegue (scopes) y luego **Renovar** |
| `grant_undecryptable` | pausa | No se puede descifrar la fila (su clave ya no existe) | **Renovar**; si son muchos usuarios, revisa el llavero en la tarjeta del admin |
| `oauth_not_configured` | omitir | Nivel admin: la integración no existe o está desactivada (`invalid_client`) | Un account admin ejecuta `scripts/schedules-oauth.sh --account-profile <ACCOUNT_PROFILE> --recreate-integration <PROFILE>`; los usuarios no se pausan |
| `token_endpoint_unavailable` | reintento | El endpoint de token respondió 5xx o agotó el tiempo | Nada; transitorio |
| `key_unavailable` | reintento | La API de secretos de Unity Catalog es inalcanzable y no hay llavero en caché | Nada; transitorio, nunca es culpa del usuario |
| `lease_lost` | reintento | Otro proceso estaba renovando la misma autorización | Nada; transitorio |

### Rutas y la ventana de autorización

| Código (HTTP) | Dónde | Significado |
|---|---|---|
| `feature_off` (200, campo `capability`) | `GET /api/schedules/grant` | `SCHEDULES_ENABLED` no es `'1'`; la interfaz muestra el estado apagado |
| `schedules_disabled` (404) | todas las demás `/api/schedules/grant*` | `SCHEDULES_ENABLED` no es `'1'` |
| `invalid_state` / `state_expired` / `state_used` (400) | callback | El retorno no es el que inició este navegador, pasó de 10 minutos o ya se usó. Empieza de nuevo |
| `denied` (400) | callback | El usuario rechazó en la ventana |
| `grant_scope_invalid` / `grant_expired` / `grant_revoked` / `grant_undecryptable` / `not_authorized` (400) | callback | Consulta la tabla anterior |
| `app_access_revoked` / `owner_inactive` / `grant_identity_mismatch` (403) | callback | Consulta la tabla anterior |
| `key_unavailable` (503, `Retry-After: 30`) | start, callback | Transitorio; inténtalo de nuevo (`server/domains/schedules/routes/schedulesGrant.ts:151,228`) |
| `token_endpoint_unavailable` (503, `Retry-After: 30`) | callback | Transitorio; empieza de nuevo |
| `oauth_not_configured` (503, sin `Retry-After`) | start, callback | Nivel admin; el administrador debe corregir la integración |
| `admin_off` (403) | start, callback | El interruptor del administrador está apagado: no empieza ninguna autorización y no se intercambia nada (`server/domains/schedules/routes/schedulesGrant.ts:219,261`) |
| `invalid_return` / `invalid_request` (400) | start | La ruta de retorno no es una ruta hash permitida |
| `internal_error` (500) | cualquiera | El log del servidor tiene un código fijo; inténtalo de nuevo y luego revisa la base de datos y el log de la app |

**Cuando la ventana de autorización no puede empezar.** Una navegación del navegador a `GET /api/schedules/grant/start` (el
popup, o la redirección en la misma pestaña) que se rechace por cualquiera de los códigos anteriores recibe **una página corta
localizada** (portugués, inglés o español) en lugar de JSON sin procesar: trae solo un código fijo y una de dos frases fijas
("El servicio no está disponible por ahora. Inténtalo de nuevo en unos instantes." para los códigos que admiten reintento,
`key_unavailable` y `token_endpoint_unavailable`, y "No pudimos completar la autorización." para cualquier otro rechazo,
incluidos la integración sin configurar y el interruptor apagado), avisa a la página de programaciones al instante por el id de
la pestaña (`BroadcastChannel`, con `localStorage` de respaldo) y se cierra sola, o, tras cerca de un segundo, muestra la frase
y un enlace "Volver a AI Prism" si el navegador no la cierra. `Retry-After: 30` solo se envía para los dos códigos que admiten
reintento. La página nunca trae causa, host ni secreto. Los llamadores programáticos (fetch/XHR) siguen recibiendo el JSON
(`server/domains/schedules/routes/schedulesGrant.ts:59,88-91,121-154,200-235`).

`token_expired`, `turn_limit`, `turn_start_failed`, `turn_failed` y `no_turn_starter` describen el turno en sí: el chat muestra
el error, `turn_limit` espera un slot libre y, tras el umbral de fallos, la programación se pausa como `failing`. Un access
token que se agota a mitad de un lote se emite de nuevo una vez.

## Auditoría

Cada emisión de token aparece bajo la integración en el log de auditoría de la cuenta. Cada creación, lectura, actualización y borrado de un secreto de clave aparece en `system.access.audit`. Con el key store `uc`, con `service_name = 'unityCatalog'` y `action_name` `createSecret`, `getSecret`, `updateSecret` o `deleteSecret`, el secreto en `request_params['full_name']` y la entidad en `user_identity.email`. Solo el service principal de la app debería tocar una clave. En un SQL
warehouse (requiere acceso a las system tables):

```sql
SELECT event_time, user_identity.email, action_name, request_params
FROM system.access.audit
WHERE service_name = 'unityCatalog'
  AND action_name IN ('createSecret', 'getSecret', 'updateSecret', 'deleteSecret')
  AND request_params['full_name'] LIKE '%.schedules_token_key_%'
  AND user_identity.email <> '<app service principal application id>'
```

Con el key store `secret_scope` el servicio es `secrets` y el scope va en `request_params['scope']` (la clave en
`request_params['key']`); `getSecret`, `putAcl` y `deleteScope` son los que importan:

```sql
SELECT event_time, user_identity.email, action_name, request_params
FROM system.access.audit
WHERE service_name = 'secrets'
  AND action_name IN ('getSecret', 'putAcl', 'deleteScope')
  AND request_params['scope'] = '<scope>'
  AND user_identity.email <> '<app service principal application id>'
```

Un `getSecret` inesperado: haz el paso 1 del [runbook](#runbook-de-incidente). Un `putAcl` inesperado: quita esa entrada de ACL
(la tarjeta entonces limpia `key_store_exposed`). Todo administrador del workspace puede leer este scope sin un grant, así que
un `getSecret` de un administrador puede ocurrir y es exactamente lo que muestra esta consulta. Las filas aparecen unos 70
minutos después del evento. `getSecret` también se registra al leer los metadatos de un secreto, así que no distingue la lectura de un valor de la de metadatos: trata cualquier fila de otra entidad como digna de revisar. Los metastore admins y quien
tiene `MANAGE` no pueden leer un valor, pero pueden concederse `READ SECRET`; ese grant también se audita, así que crea una
alerta para cualquier fila que devuelva esta consulta. La tarjeta del admin también cuenta "posible reutilización de token":
un `invalid_grant` en una autorización renovada hace menos de una vida de refresh. No se distingue de una caída entre la
renovación y el commit, que la barrera de la base de datos vuelve rara; la señal, por tanto, es un pico y no un evento
aislado.

## Runbook de incidente

Acciones puntuales. Nada de esto es rutina.

1. **Sospecha de compromiso de la app o de lectura de la clave** (una fila inesperada en la consulta de auditoría, o un pico de
   posible reutilización):
   1. un administrador **apaga** el sobre;
   2. un account admin borra la integración (`databricks account custom-app-integration delete <id>`): todo refresh token se rechaza (`401 invalid_client`);
   3. un administrador elige **Rotar clave ahora** en la tarjeta del admin (`POST /api/admin/schedules/rotate-key`, auditado antes de actuar), para que la siguiente clave sea nueva;
   4. un account admin ejecuta `scripts/schedules-oauth.sh --account-profile <ACCOUNT_PROFILE> --recreate-integration <PROFILE>` (la integración nueva tiene un
      client id nuevo, así que toda autorización antigua queda inutilizable por construcción);
   5. un administrador **enciende** el sobre. Cada usuario elige **Renovar** una vez.
2. **Sospecha sobre la autorización de un usuario:** un administrador borra la autorización de ese dueño (la fila desaparece).
   El token de la plataforma vive hasta su TTL de una hora, a menos que se haga el paso 1.2 para todos o el proveedor de
   identidad desactive al usuario.
3. **Una clave leída por otra persona:** revoca el acceso de esa entidad y luego haz el paso 1.
4. **La integración se borró por error:** haz el paso 1.4. Los usuarios hacen **Renovar** una vez.

**Rechazado a propósito** (registrado en el [modelo de amenazas](security-threat-model.md#322-programaciones-offline-el-borde-de-la-autorización-offline)):
un client secret (no se puede rotar), una clave en un secret scope (texto plano en la página Environment de la app), un job o
notebook por usuario (ejecución de código como el usuario) y cualquier scope que escriba archivos o ejecute jobs.

## Limpieza de jobs bridge que hayan quedado

El diseño anterior creaba un job bridge serverless por usuario. Si queda alguno de un build anterior, lleva las tags
`ai_prism_app=<app name>` y `ai_prism_kind=schedule_bridge` y se puede listar y borrar por tag (ejecútalo como administrador
del workspace; revisa la lista antes):

```bash
APP=ai-prism   # el nombre de tu app (la tag ai_prism_app)
databricks jobs list --output json -p <PROFILE> \
  | jq -r --arg app "$APP" '.[] | select(.settings.tags.ai_prism_kind=="schedule_bridge" and .settings.tags.ai_prism_app==$app) | "\(.job_id)\t\(.creator_user_name)\t\(.settings.name)"'

# Tras revisar la lista, borra:
databricks jobs list --output json -p <PROFILE> \
  | jq -r --arg app "$APP" '.[] | select(.settings.tags.ai_prism_kind=="schedule_bridge" and .settings.tags.ai_prism_app==$app) | .job_id' \
  | xargs -I{} databricks jobs delete {} -p <PROFILE>
```

Los archivos de script quedan en `/Users/<user>/.ai-prism/` de cada usuario; pueden borrarlos.

## La página de la conexión OAuth, incorporada

Esta página sustituye a `oauth-connection.md`. La conexión que describía aquella página (una integración para programaciones
offline y un aviso de uso de budget) es ahora solo la integración de programaciones de arriba: un cliente público sin nada
que rotar. El aviso de uso de budget no forma parte de la 2.0.0 y sigue oculto. Sin la integración la app funciona por
completo, y las programaciones aparecen como *no configuradas* (la pestaña queda desactivada, con un hover que dice que el
administrador aún no las configuró).

## Referencias

- [Modelo de amenazas](security-threat-model.md#322-programaciones-offline-el-borde-de-la-autorización-offline): el borde de la autorización offline y las alternativas rechazadas.
- [Onboarding y despliegue](onboarding-deployment.md): los requisitos y el paso único.
- [Tags y atribución de costos](tags.md): las tags de los jobs bridge que hayan quedado.
- [Agentes](agents.md): agentes programados (otra función, con programador propio; también se ejecutan como el dueño, mediante esta autorización, ADR-0031).
