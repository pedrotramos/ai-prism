<!-- i18n: source=docs/schedules.md source-hash=443d3a2bc196961cc1892a315fee42adb78b8dbc status=current -->
# Tareas programadas

[English](../schedules.md) · [Português (Brasil)](../pt-BR/schedules.md) · **Español**

> Esta traducción fue hecha con ayuda de IA y espera revisión nativa. En caso de duda, la [versión en inglés](../schedules.md) es la referencia.

Una tarea programada es un prompt que AI Prism ejecuta por ti en el horario que elijas (todos los lunes a las 8:00, el
día 1 de cada mes). La respuesta llega a un chat tuyo, con un punto de no leído en **Mis tareas programadas**. El turno
se ejecuta **como tú**: con tus propios permisos sobre cada tabla, herramienta y modelo, exactamente como si hubieras
escrito el prompt con la sesión iniciada.

Esta página explica cómo funciona, qué debe saber un administrador antes de activarlo, qué puede y qué no puede hacer
la app, cuánto cuesta, cómo limpiar y cómo resolver cada código de error.

> **Estado: desactivado por defecto.** Define `SCHEDULES_ENABLED` como `'1'` en `app.yaml` (hay una línea comentada),
> vuelve a desplegar y pide a un administrador que active el sobre (envelope) en Configuración. Consulta
> [Activar y desactivar](#activar-y-desactivar).

## Cómo funciona

Las Databricks Apps solo reciben la identidad de un usuario mientras ese usuario está en el navegador. Para ejecutar un
turno más tarde, como el usuario, sin contraseña ni refresh token guardados, AI Prism usa un pequeño ayudante por
persona, llamado **bridge**.

```mermaid
sequenceDiagram
    participant S as AI Prism (scheduler)
    participant J as Bridge job (runs as the user)
    participant A as AI Prism (/api/schedules/fire)
    S->>J: run-now (dispatch id) as the app service principal
    J->>J: exchange its own run credential for a token (the app's scopes, 1 h)
    J->>A: fire {dispatchId}, authenticated as the user
    A->>A: the turn runs as the user, in a new chat per schedule
```

1. **Un bridge por usuario.** La primera vez que una persona activa las tareas programadas, ejecuta una vez una página de
   activación (consulta [Activación](#activación)). Crea **un job serverless en su propia carpeta personal del
   workspace**, de su propiedad, que se ejecuta como ella, **sin cron**, con una ejecución concurrente, una cola, sin
   reintentos y sin notificaciones por correo. Un script, `bridge.py`, vive en `/Users/<tú>/.ai-prism/`.
2. **Run-now.** En el momento previsto, el service principal de la app llama a la API Jobs `run-now` sobre ese único job
   con un solo parámetro, un dispatch id (un UUID). El id es el token de idempotencia, así que un reintento nunca puede
   iniciar una segunda ejecución. Si dos tareas de la misma persona vencen en el mismo minuto, comparten **un** dispatch
   (hasta 5 ejecuciones).
3. **Fire.** El script intercambia su propia credencial de ejecución por un token de usuario cuyos scopes son
   exactamente los scopes actuales de la app (nunca `all-apis`) y luego llama a `POST /api/schedules/fire` en la app con
   el dispatch id. La app solo acepta un dispatch del propio llamador, todavía `dispatched`, de como máximo 30 minutos.
4. **El turno se ejecuta como el usuario.** Cada tarea vencida inicia su propio chat por el mismo camino de turno de
   `/api/chat`, con la identidad, las herramientas, las verificaciones de admisión y el tope de costo del usuario. La
   app nunca ejecuta un turno programado con la identidad de su propio service principal.
5. **Los fallos son visibles.** Si el bridge nunca hace fire, un watchdog a los 30 minutos del dispatch registra
   `bridge_run_failed` y AI Prism lo muestra en la ejecución (la plataforma no envía correo).

Sin cron en el job, **un bridge inactivo o huérfano no cuesta nada.** El propio scheduler lee la base de datos solo al
iniciar, en un horario vencido, en el watchdog o aprovechando una solicitud de usuario.

## Activación

Las tareas programadas son opt-in por persona.

1. El usuario abre **Mis tareas programadas** (o guarda una tarea desde una tarjeta del chat) y elige **Activar**. El
   diálogo abre la página de activación en el workspace (en una pestaña nueva). El enlace se construye con
   `DATABRICKS_HOST` y la ruta de activación. `deploy.sh` / `deploy.ps1` escriben esa ruta
   (`<archivos del bundle>/bundle/schedules/activate`) en `bundle/schedules/_app.json`, que se sincroniza con la app y el
   servidor lee al arrancar; la variable de entorno `SCHEDULES_ACTIVATE_PATH` la sobrescribe. Si no existe ninguna (por
   ejemplo, tras un `bundle deploy` a secas), el diálogo no muestra enlace y muestra el mensaje de estado roto (falla de
   forma cerrada).
2. Ejecuta una vez la(s) celda(s) de la página. Requiere **notebooks serverless** y **permiso para crear jobs**.
3. La página escribe `bridge.py`, crea el job, concede al service principal de la app `CAN_MANAGE_RUN` (nada más) y
   registra el job en la app. La app lee el job como service principal y lo rechaza salvo que sea exactamente lo que
   produce la activación (consulta los códigos más abajo).
4. El diálogo consulta el estado (cada 5 segundos, como máximo 5 minutos, solo mientras está abierto) y muestra
   **activo**.

Una tarea guardada antes de la activación queda pausada (`paused_system('not_activated')`) y se reanuda sola cuando se
verifica el bridge.

**Desactivar:** el usuario ejecuta la página de desactivación (elimina el job y el script) y elige **Desactivar**; la
app solo borra su propio registro y pausa las tareas de la persona. La app no puede eliminar el job (no tiene verbo de
escritura).

## Qué puede y qué no puede hacer el service principal de la app

| Puede | No puede |
|---|---|
| Iniciar el job bridge del usuario (`run-now`) y leer su estado (`CAN_MANAGE_RUN`) | Editar el código, la tarea, el schedule, `run_as`, los tags ni los permisos del job |
| Leer la configuración del job (`jobs/get`) para verificarlo cada 24 h | Escribir `bridge.py` ni nada en la carpeta personal del usuario |
| Recibir la llamada `fire` del usuario | Escribir en la carpeta `schedules` del bundle (**no** tiene ningún permiso allí) |

- **Solo `CAN_MANAGE_RUN`. Nunca amplíes esa ACL.** `CAN_MANAGE` (o la propiedad) permitiría a la app, o a quien tenga
  esa concesión, cambiar el código que se ejecuta **como el usuario**. Usuarios y administradores nunca deben conceder
  al service principal de la app, ni a ningún otro principal, más que `CAN_MANAGE_RUN` en un job bridge.
- La verificación de registro rechaza un bridge donde el service principal tenga más (`sp_permission_too_broad`).
- **Nunca `workspace.workspace`, `jobs` ni `all-apis`** en `user_api_scopes` (un test hace fallar el build). La app no
  puede crear jobs como un usuario ni escribir en su carpeta personal.
- No se guarda ningún secreto: ningún secreto nuevo, nada en Lakebase, nada en los parámetros del job salvo el dispatch
  id. Ningún prompt ni respuesta entra en el job.

**Riesgo residual (registro de diseño, hechos de T2).** `CAN_MANAGE_RUN` no puede leer la lista de permisos del job, así
que la app no ve las ediciones de ACL hechas *después* del registro. Solo el dueño del job o un administrador del
workspace pueden hacerlas (el service principal no puede subir su propio nivel). Tres mitigaciones lo acotan: (1) la
app relee la configuración del job como máximo cada 24 h y pausa las tareas del dueño (`bridge_unverified`) si cambió
la ruta de la tarea, `run_as`, cron, trigger o tags; (2) `bridge.py` se ejecuta como el dueño, **lee la ACL de su
propio job en cada fire** y se niega a hacer fire (la ejecución termina FAILED) si el service principal tiene más que
`CAN_MANAGE_RUN` o si otro no administrador puede administrar el job; (3) el freno de 1.200 fires / 24 h de abajo. Una ACL
ampliada con el script sin cambios se detecta en el siguiente fire; un script reescrito se detecta con la verificación
de configuración en un máximo de 24 h.

## Costo por fire

- **LLM:** recae en el usuario (`requester` = el usuario, con el contexto de uso de la app), en el ledger de uso con
  kind `scheduled`. El tope de costo por ejecución (`maxRunCostUsd`) y los presupuestos por usuario se aplican como en
  el chat.
- **Cómputo del bridge:** una ejecución de job serverless por **dispatch** (no por tarea): unos **0,0035 DBU** por
  ejecución en la sonda de diseño. *pendiente de volver a medir* con el bridge real en un workspace (la cifra se reemplaza tras la
  medición en vivo). Atribución: `system.billing.usage`, por `identity_metadata.run_as` y los tags del job de abajo.
- **Inactivo:** cero. El job no tiene cron.

## Límites y sobre (envelope) del administrador

- **Como máximo un fire por hora por tarea.** Es la regla del producto y un piso rígido: una cadencia (preset, intervalo o cron) se
  rechaza con `frequency_too_high` cuando dos fires consecutivos, en los próximos 7 días, quedarían a menos de 60 minutos. La
  frecuencia mínima del administrador solo puede subir ese piso. **No hay un total por usuario**: tres tareas cada hora son válidas.
- **1.200 fires cada 24 h por bridge** es un freno contra descontrol, no un límite de producto (24 × el tope de 50 tareas por
  usuario): el script cuenta desde el historial de ejecuciones del propio job, que la app no puede editar (`rate_limited`).
- **Por usuario:** un máximo de tareas (envelope), una ejecución concurrente del bridge (en cola), como máximo 5
  ejecuciones por dispatch.
- **Envelope (admin, Configuración):** activado/desactivado, costo máximo por ejecución, máximo de tareas por usuario,
  piso horario. Desactivar el envelope detiene los dispatches y las lecturas de base de datos en los horarios; los
  usuarios ven el estado deshabilitado. Los administradores pueden pausar y reanudar las tareas de un usuario; cada
  acción escribe una fila de auditoría sin contenido. La pantalla es **Configuración → Agentes → Tareas programadas**.
  Activa o desactiva las tareas **solo ahí** (o con `PUT /api/admin/schedules/settings`): la escritura de
  activar/desactivar y cada claim y dispatch se serializan en la base de datos, así que ninguna ejecución nueva empieza
  después de confirmado el apagado (una ejecución ya iniciada termina). Un `UPDATE` manual en SQL de la configuración
  `schedules_enabled` se salta esa protección y puede dejar pasar un dispatch más de un claim que ya estaba en curso.
- **Degradado:** 3 o más `bridge_run_failed` consecutivos en el workspace en 24 horas muestran el banner "Las tareas
  programadas están inestables". Una causa probable es el acceso de salida bloqueado (consulta los
  [Requisitos previos](onboarding-deployment.md#1-requisitos-previos-5-min)).

## Activar y desactivar

1. Requisitos previos en el workspace: jobs serverless y notebooks serverless habilitados; usuarios autorizados a crear jobs
   (el valor por defecto); usuarios con `CAN_USE` en la app; y acceso de salida desde el cómputo serverless a
   `*.databricksapps.com` no bloqueado por una serverless network policy (**no se probó** en todos los workspaces: sin
   él, cada fire falla y el estado pasa a degradado).
2. Define `SCHEDULES_ENABLED` como `'1'` en `app.yaml` y vuelve a desplegar. Despliega con `./deploy.sh` / `deploy.ps1`
   (escriben el archivo que lee la página de activación y ejecutan el job de configuración posterior al despliegue).
3. Un administrador activa el envelope en **Configuración → Agentes → Tareas programadas** (con `SCHEDULES_ENABLED` apagado nada se ejecuta, diga lo que diga el envelope).
4. **Rollback:** quita la línea y vuelve a desplegar el mismo build. El dispatcher se detiene, las tablas permanecen, los
   jobs bridge quedan inactivos (sin cron, sin costo).

**Un `databricks bundle deploy` a secas que omita el job de configuración posterior al despliegue**
(`ai_prism_auto_config`) deja la carpeta `bundle/schedules` solo con los permisos de quien despliega. Eso **falla de
forma cerrada**: los usuarios no pueden abrir la página de activación, así que siguen *sin activar*, y la app sigue sin
acceso de escritura. Ejecuta el job (o usa `deploy.sh`) para dar al grupo `users` `CAN_RUN` en la carpeta. El mismo
paso hace fallar el despliegue si el service principal de la app tiene algún permiso en esa carpeta. Un despliegue que se salta los scripts tampoco genera `bundle/schedules/_app.json`, así que también falta el enlace de activación (la ruta devuelve `activateUrl: null`) hasta que despliegues con los scripts o definas `SCHEDULES_ACTIVATE_PATH`.

## Baja de personas (offboarding)

- **Usuario desactivado:** el siguiente `run-now` se rechaza ("not an active member"), el código es `owner_inactive` y,
  en una sola transacción, **todas** las tareas de la persona pasan a `paused_system('owner_inactive')`. La lista de
  administración las muestra en "inactivos". Nada se ejecuta como el service principal.
- **El usuario pierde `CAN_USE` en la app:** el proxy rechaza `fire` (403); el watchdog registra `app_access_revoked` y
  pausa de la misma forma.
- **El usuario pierde una concesión de datos:** la herramienta falla dentro del turno, como en el chat.
- **Usuario reactivado:** el dueño reanuda las tareas (un administrador reanuda las `paused_admin`).
- **App eliminada:** su service principal desaparece, así que nada puede disparar los jobs. Quedan inactivos sin costo;
  límpialos con el fragmento de abajo.

## Tags y limpieza por tag

Cada job bridge lleva: `ai_prism_app=<nombre de la app>`, `ai_prism_kind=schedule_bridge`,
`ai_prism_bridge_version=<N>`, más los resource tags del bundle ([tags](tags.md)). Ningún correo va en un tag
(`run_as` ya lleva la identidad).

Lista y elimina los bridges de una instalación (como administrador del workspace; revisa primero la lista):

```bash
APP=ai-prism   # el nombre de tu app (la tag ai_prism_app)
databricks jobs list --output json -p <PROFILE> \
  | jq -r --arg app "$APP" '.[] | select(.settings.tags.ai_prism_kind=="schedule_bridge" and .settings.tags.ai_prism_app==$app) | "\(.job_id)\t\(.creator_user_name)\t\(.settings.name)"'

# Tras revisar la lista, elimina:
databricks jobs list --output json -p <PROFILE> \
  | jq -r --arg app "$APP" '.[] | select(.settings.tags.ai_prism_kind=="schedule_bridge" and .settings.tags.ai_prism_app==$app) | .job_id' \
  | xargs -I{} databricks jobs delete {} -p <PROFILE>
```

Los archivos del script permanecen en `/Users/<usuario>/.ai-prism/` de cada usuario; pueden borrarlos.

## Solución de problemas

Cada código de abajo aparece en la app (un banner con la solución, o en la ejecución). "Reactivar" significa: abre
**Mis tareas programadas** → **Activar** y ejecuta la página de nuevo.

### La página de consentimiento muestra un nombre ilegible y la autorización falla

Una integración creada por un deploy antiguo tiene un nombre con punto medio. La página de consentimiento de Databricks lo muestra ilegible y luego rechaza la
autorización (`Unexpected consent data received`), así que no llega ningún callback. El deploy ahora la nombra en ASCII puro (`AI Prism - <app> - agendamentos`).
Volver a ejecutar `./deploy.sh --account-profile ...` reconoce la antigua y avisa, pero no la reemplaza, porque reemplazarla termina todas las autorizaciones
guardadas. Ejecuta con `--recreate-integration` cuando estés listo: cada usuario entonces autoriza de nuevo.

### Códigos del bridge (el registro y la verificación de 24 h)

| Código | Significado | Solución |
|---|---|---|
| `not_run_as_owner` | El job fue creado por, o se ejecuta como, alguien distinto del dueño | Desactiva y activa de nuevo, como el dueño |
| `sp_permission_too_broad` | El service principal de la app (u otro no administrador) tiene más que `CAN_MANAGE_RUN` | Quita la concesión extra (nunca amplíes) y reactiva |
| `sp_permission_missing` | El service principal de la app no puede iniciar el job (sin `CAN_MANAGE_RUN`) | Reactiva; verifica que no se haya quitado el service principal de la app |
| `script_outside_home` | El script de la tarea no es un archivo simple en `/Users/<dueño>/.ai-prism/` | Reactiva; no edites la tarea del job |
| `script_outdated` | `bridge.py` es más antiguo de lo que la app acepta | Reactiva para escribir el script actual |
| `owner_inactive` | El dueño no es un miembro activo del workspace | Reactiva la cuenta y luego reanuda las tareas |
| `bridge_missing` | El job ya no existe | Reactiva (el usuario pudo haberlo eliminado) |
| `serverless_unavailable` | El cómputo serverless no está disponible para este usuario | Un administrador habilita jobs y notebooks serverless |
| `bridge_unverified` | El job se desvió de lo que produce la activación (cron o trigger añadido, notificaciones, concurrencia, cola, reintentos, tareas, tags) o el autorreporte falta o está mal formado | Reactiva; no edites el job |

### Códigos de dispatch (un horario vencido)

| Código | Significado | Tratamiento y solución |
|---|---|---|
| `bridge_missing` | `run-now` dice que el job no existe | Las tareas se pausan; reactiva |
| `bridge_unverified` | Falló la verificación previa al dispatch | Las tareas se pausan; reactiva |
| `owner_inactive` | "not an active member" | Todas las tareas del dueño se pausan |
| `sp_permission_missing` | 403: al service principal le falta `CAN_MANAGE_RUN` | Reactiva |
| `sp_permission_denied` | 403 por `run_as` o una regla más estricta | Reactiva; revisa las políticas del workspace sobre service principals |
| `jobs_unavailable` | Jobs 5xx o fallo de red (transitorio) | Lo reintenta el siguiente tick dentro del período de gracia; luego la ejecución queda `skipped` |
| `rate_limited` | Jobs 429 o límite de concurrencia (transitorio) | Igual que arriba |
| `bridge_run_failed` | La ejecución comenzó pero nunca hizo fire en 30 minutos | Revisa la ejecución en la página del job; normalmente es salida bloqueada a `*.databricksapps.com`, un pool serverless no disponible o un error del script |

### Códigos de fire, almacenamiento y enlace

| Código (HTTP) | Dónde | Significado |
|---|---|---|
| `feature_off` (200, campo `capability`) | `GET /bridge` | `SCHEDULES_ENABLED` no es `'1'`: la lectura responde con normalidad y la interfaz muestra el estado desactivado |
| `schedules_disabled` (404) | `POST` / `DELETE /bridge`, `POST /fire` | `SCHEDULES_ENABLED` no es `'1'` |
| `internal_error` (500) | cualquier `/api/schedules/*` | Fallo inesperado al leer, registrar, eliminar o disparar; el log del servidor tiene la causa. Reintenta y, si persiste, revisa la base de datos y el log de la app |
| `invalid_bridge` (400) | `POST /bridge` | Cuerpo de registro mal formado |
| `jobs_unavailable` (503) | `POST /bridge` | La app no pudo leer el job (transitorio); inténtalo de nuevo |
| `invalid_dispatch` (400) | `POST /fire` | El id no es un UUID |
| `schedules_unavailable` (503) | `POST /fire` | El camino de fire no está conectado en este proceso (base de datos o runner no disponibles) |
| `not_found` (404) | `POST /fire` | No existe ese dispatch para el llamador (no es suyo, o es desconocido) |
| `not_dispatched` (409) | `POST /fire` | El dispatch no está en el estado `dispatched` |
| `dispatch_expired` (410) | `POST /fire` | Tiene más de 30 minutos; la ejecución queda `failed` |
| `activateUrl: null` | `GET /bridge` | Falta `SCHEDULES_ACTIVATE_PATH` o `DATABRICKS_HOST`: el diálogo no muestra enlace |
| `token_expired`, `turn_limit`, `turn_start_failed`, `turn_failed`, `no_turn_starter` | la ejecución | El turno falló o no pudo iniciar: el chat muestra el error; `turn_limit` espera un lugar libre. Tras el umbral de fallos la tarea se pausa como `failing` |

Un segundo `POST /fire` del mismo dispatch no es un error: responde 200 con `{status: 'already_started'}` y nada se ejecuta dos veces.

Motivos de salida del script bridge (visibles en la página de la ejecución del job): `bad_dispatch_id`, `bad_args`,
`exchange_failed_<status>`, `exchange_no_token`, `acl_unreadable`, `acl_too_broad`, `bad_scopes`, `bad_app_name`, `bad_app` (la app respondió con un nombre o formato inesperado: comprueba que `_app.json` y
el script correspondan a la app desplegada y vuelve a activar), `rate_limited` (el
freno de 1.200 / 24 h). Una ejecución que termina FAILED después de recibido su fire no es un fallo de la tarea.

Errores de la página de activación: `app_unavailable`, `app_unreachable_<status>`, `script_outdated`,
`register_<status>`, `unregister_failed`, `unregister_<status>`, o el código del bridge que devuelve la app.

## Referencias

- [Modelo de amenazas de seguridad](security-threat-model.md): el nuevo borde y las alternativas rechazadas.
- [Etiquetas y atribución de costos](tags.md): los tres tags del bridge.
- [Despliegue](onboarding-deployment.md): los requisitos previos.
- [Agentes](agents.md): agentes programados (otra función: el scheduler de la plataforma, sin bridge).
