<!-- i18n: source=docs/schedules.md source-hash=e1604f2db8aeac6e7bb9a3315f5eff905321609c status=current -->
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

**Lo que un turno programado no puede hacer.** Tiene un conjunto de permisos más estrecho que el de un chat: no escribe
archivos, no inicia jobs y no toca el workspace (consulta [qué se guarda y dónde](#qué-se-guarda-y-dónde)). Una herramienta
que necesita uno de esos permisos falla con un motivo explícito; la tarjeta lo dice antes de que confirmes. Hoy eso aplica a
la generación de imágenes en el volumen de Unity Catalog y a las skills leídas desde archivos.

**Desactiva** cuando quieras en **Mis tareas programadas**: se borra la autorización y todas tus programaciones se pausan.

## El paso único del despliegue

Dos personas, una vez. Nada de esto se repite.

1. **Un account admin crea la integración** (una integración de app OAuth pública en tu cuenta de Databricks) y quien
   despliega concede al service principal de la app lo que necesita en Unity Catalog. Un comando hace ambas cosas:

   ```bash
   ./deploy.sh --account-profile <ACCOUNT_PROFILE> <PROFILE>
   ```

   Ejecuta `scripts/schedules-oauth.sh`, que es idempotente: encuentra la integración por nombre o la crea
   (`confidential: false`, PKCE S256, refresh tokens de un solo uso, refresh deslizante de 90 días y sin tope absoluto),
   mantiene la URL de redirección (`<app url>/api/schedules/grant/callback`) y los scopes al día con la app, y escribe el
   **client id** (no es un secreto) como valor simple `OAUTH_CONNECTION_CLIENT_ID` en `app.yaml`.
2. **Grants de Unity Catalog para el service principal de la app**, sobre el schema de la app (los hace el script cuando quien
   despliega es su dueño; si no, un dueño del schema los ejecuta una vez):

   ```sql
   GRANT USE CATALOG ON CATALOG <catalog> TO `<app service principal application id>`;
   GRANT USE SCHEMA, CREATE SECRET ON SCHEMA <catalog>.<schema> TO `<app service principal application id>`;
   ```

   Nadie más recibe `READ SECRET`. La app es dueña de lo que crea, así que puede leer, actualizar y borrar sus propios
   secretos de clave.

**Sin un account admin**, `deploy.sh` igualmente termina e imprime una línea con el comando que ejecuta un account admin
(`./deploy.sh --account-profile <ACCOUNT_PROFILE> --schedules-oauth-only <PROFILE>`). Hasta entonces las programaciones
aparecen como *no configuradas*: la pestaña queda desactivada, con un hover que dice que el administrador aún no las
configuró.

**Comprobación:** Configuración → Administradores muestra la integración (pública, client id, política), el llavero y un
botón **Verificar** (`POST /api/admin/oauth-connection/verify`, una llamada a propósito inválida, nunca cambia nada).

## Nada que rotar

Después de ese paso nadie rota nada, nunca.

- **Sin client secret.** La integración es un *cliente público*: no hay secreto que venza ni que se filtre, y tampoco habría
  forma de rotarlo (la plataforma no tiene llamada de rotación; el único camino a un secreto nuevo es una integración
  nueva, lo que haría que todos los usuarios autoricen de nuevo). La RFC 9700 §2.2.2 acepta un cliente público cuyos
  refresh tokens rotan, y estos rotan.
- **Refresh tokens de un solo uso.** Cada uso devuelve un refresh token nuevo e invalida el anterior; el nuevo se guarda en la
  misma transacción de la base de datos antes de usar el access token.
- **Vigencia deslizante de 90 días, sin tope absoluto.** Un refresh token vale 90 días desde su último uso. La app lo mantiene
  vivo sola: como máximo una vez por hora, una autorización no renovada en 7 días se usa una vez (el access token se
  descarta), pero solo para un dueño que aún tiene una programación activa, que sigue activo y que sigue con `CAN_USE` en
  la app. Un usuario que no vuelve y no tiene programación no se mantiene vivo: su autorización caduca y su fila se borra
  junto con su última programación.
- **La clave de cifrado se rota sola.** Los refresh tokens se cifran con una clave que vive en los **secretos de Unity
  Catalog** (nunca en una variable de entorno, un secret scope ni la base de datos), llamada
  `<catalog>.<schema>.schedules_token_key_k<N>`. La app crea `k1` la primera vez, crea `k(N+1)` cuando la clave más nueva
  supera los 90 días, y cada réplica la adopta en minutos (la lista de claves se guarda en caché 10 minutos). Las filas pasan
  a la clave nueva en su siguiente escritura, que el keep-alive garantiza al menos cada semana. `kN` se borra cuando ninguna
  fila la usa o 97 días después de su sucesora, lo que ocurra primero; una fila que aún esté en ella para entonces pasó 90
  días sin renovarse y se marca como vencida. Una rotación que falla deja funcionando la clave anterior. Solo una réplica
  rota a la vez (un advisory lock) y la base de datos no guarda material de clave, solo ids y fechas.

**Nada vence**, así que no hay aviso de vencimiento para el administrador ni banner de vencimiento para los usuarios.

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

**La lista de scopes permitidos.** Un turno programado se ejecuta exactamente con los scopes de `OFFLINE_SCOPES`
(`shared/schedulesOauth.ts`): model serving, SQL, Genie, dashboards (Genie), vector search, AI Gateway y lectura del usuario
actual. Nunca tiene `all-apis`, `jobs`, `workspace`, `sandbox`, `files`, `apps`, `clusters`, `pipelines` ni `postgres`
(`FORBIDDEN_SCOPES`): nada que pueda escribir o ejecutar código como el usuario. Esto se impone tres veces: el script de
despliegue, una prueba de lint sobre las dos listas y el callback de autorización, que rechaza una autorización que traiga
alguno (`grant_scope_invalid`).

## Límites y el sobre del administrador

- **Como máximo una ejecución por hora por programación.** Una frecuencia cuyas dos próximas ejecuciones, en 7 días, quedan a
  menos de 60 minutos una de otra se rechaza con `frequency_too_high`. El mínimo del administrador solo puede subirlo. **No
  hay total por usuario**: tres programaciones por hora están bien.
- **Por usuario:** un máximo de programaciones (sobre). **Por ejecución:** el tope de costo (`maxRunCostUsd`) y los budgets
  del usuario, como en el chat.
- **Sobre (admin, Configuración → Agentes → Tareas programadas):** encendido/apagado, costo máximo por ejecución, máximo de
  programaciones por usuario, piso por hora. Apagarlo detiene al instante las reclamaciones y las emisiones de token:
  **cero llamadas de token mientras esté apagado**. Enciende o apaga las programaciones solo ahí (o con
  `PUT /api/admin/schedules/settings`): la escritura y cada reclamación se serializan en la base de datos, así que ninguna
  ejecución nueva empieza después de confirmado el apagado. Un `UPDATE` manual de `schedules_enabled` en SQL se salta esa
  barrera.
- **Costo.** Cero cómputo de jobs: no hay job, notebook ni clúster. El costo del LLM recae en el usuario (`requester` es el
  usuario, con el contexto de uso de la app) en el ledger de uso con el tipo `scheduled`, y se aplican los budgets del
  usuario.

## Encender y apagar

1. Requisitos: secretos de Unity Catalog disponibles en el metastore (consulta [el plan B](#si-los-secretos-de-unity-catalog-no-están-disponibles)),
   usuarios con `CAN_USE` en la app, y que la app alcance el host del workspace para el endpoint de token.
2. Haz el [paso único del despliegue](#el-paso-único-del-despliegue), define `SCHEDULES_ENABLED` como `'1'` en `app.yaml` y vuelve a desplegar.
3. Un administrador activa el sobre en **Configuración → Agentes → Tareas programadas**.
4. **Interruptores, del más suave.**
   - *Sobre apagado* (inmediato): nada se reclama, emite ni ejecuta. Las programaciones y las autorizaciones se conservan;
     al volver a encenderlo se reanudan sin recuperar horarios perdidos.
   - *Quitar `SCHEDULES_ENABLED` y volver a desplegar*: las rutas responden 404 y el motor se detiene. Las tablas quedan.
   - *Borrar la integración* (un account admin, `databricks account custom-app-integration delete <id>`): todo refresh token
     muere, en unos 30 minutos. Consulta el [runbook](#runbook-de-incidente).
   - Mientras no se retire el bridge por usuario anterior, `SCHEDULES_IDENTITY=bridge` lo restaura. El valor por defecto es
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

## Si los secretos de Unity Catalog no están disponibles

En un metastore sin secretos de Unity Catalog, o cuando falta el grant anterior, **las programaciones quedan desactivadas**:
la pestaña se apaga y la tarjeta del admin dice "Secretos de Unity Catalog no disponibles para la app". Es deliberado: AI
Prism nunca guarda esta clave en un secret scope del workspace. (Un operador que acepte ese costo puede definir
`SCHEDULES_KEY_STORE=secret_scope` y poner el llavero en `AI_PRISM_TOKEN_KEYS`; nunca es el valor por defecto, la tarjeta lo
informa y es la única configuración que exige rotar la clave a mano.)

## Solución de problemas

Cada código de abajo aparece en la ejecución, en la tarjeta o en la vista del admin. **Renovar** significa: abre **Mis
tareas programadas** y elige **Renovar** (la misma ventana de un clic que la primera vez).

### Códigos de autorización (`GrantCode`, `shared/schedulesOauth.ts`)

Lo que ocurre con un horario vencido está en `grantDisposition` (`server/scheduler/grantDispatch.ts`): **pausa** (las
programaciones del dueño se pausan como `paused_system` con este motivo), **reintento** (se reintenta en el siguiente tick
dentro del período de gracia; después la ejecución queda `skipped`; nada se pausa) u **omitir** (se omite el horario; nada se
cuenta como fallo; nada se pausa).

| Código | Horario | Significado | Solución |
|---|---|---|---|
| `not_authorized` | pausa | Sin autorización (nunca autorizó, o Desactivar) | Programa de nuevo o **Renovar** |
| `grant_expired` | pausa | El refresh caducó (90 días sin uso, o se recreó la integración), o la fila estaba en una clave retirada | **Renovar** |
| `grant_revoked` | pausa | La plataforma respondió que la autorización fue revocada | **Renovar**; si es inesperado, consulta el [runbook](#runbook-de-incidente) |
| `owner_inactive` | pausa | El dueño no es un miembro activo del workspace | Reactiva la cuenta y luego reanuda las programaciones |
| `app_access_revoked` | pausa | El dueño ya no tiene `CAN_USE` en la app | Concede `CAN_USE` y reanuda |
| `grant_identity_mismatch` | pausa | La cuenta que autorizó no es el usuario con sesión (un navegador compartido) | Entra como el usuario correcto y **Renovar** |
| `grant_scope_invalid` | pausa | A la autorización le falta un scope offline o trae uno prohibido | Un admin vuelve a ejecutar el script de despliegue (scopes) y luego **Renovar** |
| `grant_undecryptable` | pausa | No se puede descifrar la fila (su clave ya no existe) | **Renovar**; si son muchos usuarios, revisa el llavero en la tarjeta del admin |
| `oauth_not_configured` | omitir | Nivel admin: la integración no existe o está desactivada (`invalid_client`) | Un account admin ejecuta `scripts/schedules-oauth.sh --recreate-integration`; los usuarios no se pausan |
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
| `oauth_not_configured` / `token_endpoint_unavailable` / `key_unavailable` (503, `Retry-After: 30`) | start, callback | Nivel admin o transitorio; inténtalo de nuevo |
| `invalid_return` / `invalid_request` (400) | start | La ruta de retorno no es una ruta hash permitida |
| `internal_error` (500) | cualquiera | El log del servidor tiene un código fijo; inténtalo de nuevo y luego revisa la base de datos y el log de la app |

`token_expired`, `turn_limit`, `turn_start_failed`, `turn_failed` y `no_turn_starter` describen el turno en sí: el chat muestra
el error, `turn_limit` espera un slot libre y, tras el umbral de fallos, la programación se pausa como `failing`. Un access
token que se agota a mitad de un lote se emite de nuevo una vez.

## Auditoría

Cada emisión de token aparece bajo la integración en el log de auditoría de la cuenta. Cada lectura de una clave aparece en
`system.access.audit` con `action_name = 'getSecret'`. Solo el service principal de la app debería leer una clave. En un SQL
warehouse (requiere acceso a las system tables):

```sql
SELECT event_time, user_identity.email, action_name, request_params
FROM system.access.audit
WHERE action_name = 'getSecret'
  AND request_params['full_name'] LIKE '%.schedules_token_key_%'
  AND user_identity.email <> '<app service principal application id>'
```

La clave de `request_params` que nombra el secreto es un supuesto por confirmar en tu workspace. Los metastore admins y quien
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
   2. un account admin borra la integración (`databricks account custom-app-integration delete <id>`): todo refresh token
      muere, en unos 30 minutos;
   3. un administrador ejecuta la acción **Rotar clave ahora** de la tarjeta del admin, para que la siguiente clave sea nueva;
   4. un account admin ejecuta `scripts/schedules-oauth.sh --recreate-integration <PROFILE>` (la integración nueva tiene un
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
- [Agentes](agents.md): agentes programados (otra función: el programador de la plataforma, el service principal de la app).
