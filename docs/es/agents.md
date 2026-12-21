<!-- i18n: source=docs/agents.md source-hash=dc6e7e3d78df1fd9e14d1422c26439c67dfc3a4d status=current -->
# Agentes

[English](../agents.md) · [Português (Brasil)](../pt-BR/agents.md) · **Español**

> Esta traducción fue hecha con ayuda de IA y espera revisión nativa. En caso de duda, la [versión en inglés](../agents.md) es la referencia.

AI Prism tiene un solo lugar para los agentes: la pestaña **Agentes** (`#/agents`). Lista todos los agentes que una
persona puede usar, vengan de donde vengan, y cualquiera de ellos se puede llamar desde un chat. Esta página explica las
tres fuentes, cómo se construyen, versionan y comparten los agentes de Agent Studio, cómo se registran los agentes A2A y
qué credencial usa cada uno, y cómo funcionan los [agentes programados](#agentes-programados).

Dos reglas valen para toda fuente, y son las que hay que leer antes que cualquier otra cosa:

- **Una ejecución actúa como la persona que la inició, con sus credenciales.** Esto vale para los agentes de Studio, los
  agentes de Unity Gateway y los agentes A2A en `databricks-obo` o `oauth2-user`. Compartir un agente nunca comparte el
  acceso a los datos: quien lo ejecuta usa su propio token, así que ve solo los datos que ya podía ver. Hay una
  excepción, y es visible: un agente A2A en `app-credential` se ejecuta como la app (muestra **Se ejecuta como la
  app**). Un [agente programado](#agentes-programados) también actúa como su **dueño**, mediante la autorización offline de este.
- **No se permite que un agente llame a otro agente.** La ejecución tiene un solo nivel: dentro de ella no se ofrece
  como herramienta ningún agente de Studio, A2A ni Unity.

## El catálogo unificado

El catálogo tiene tres fuentes. Cada tarjeta lleva una **insignia de fuente**, la única diferencia entre ellas en la
interfaz.

| Insignia | Qué es | Quién la ve |
|---|---|---|
| **Studio** | Un agente construido en Agent Studio. | Su dueño, las personas y los grupos con quienes se compartió y todos los de un uso compartido de workspace o de cuenta aprobado por un administrador. |
| **A2A** | Un agente externo que habla el protocolo A2A, registrado y activado por un administrador. | Todos, mientras esté activo. |
| **Unity Gateway** | Un endpoint de agente de Model Serving del workspace. | Quienes tienen `CAN_QUERY` en el endpoint. |

La pestaña tiene búsqueda y los filtros **Todos**, **Míos**, **Compartidos conmigo**, **Unity Gateway** y **A2A**. La tarjeta
muestra el estado (**Listo**, **Requiere inicio de sesión**, **Sin acceso**, **No disponible**, **Tarjeta no válida**) y,
para un agente A2A que usa la credencial de la propia app, la insignia **Se ejecuta como la app**. **Usar en el chat** (o
`@` en el cuadro de mensaje) pone al agente en la conversación, y el modelo también puede llamarlo como herramienta. Si
una fuente está lenta o caída, las demás siguen listando y la pestaña dice cuál falló.

La lista viene de `GET /api/agent-catalog`. Solo un `false` explícito en la configuración `agents_catalog_enabled` apaga
todo el catálogo; las rutas pasan a responder `404 agents_disabled`.

## Agent Studio

Agent Studio (`#/agents/studio/:id`, que se abre con **Crear agente**) es un editor de grafos. La paleta tiene nodos en
cinco categorías: disparador, IA, lógica, **Aprobación** y salida. Los conectas en el lienzo, configuras cada nodo en el
inspector y ves los problemas marcados en los nodos. Una persona puede tener 25 agentes de Studio.

**Cada guardado es una versión.** Guardar escribe la siguiente versión inmutable del grafo; nada se sobrescribe. Guardar
lo que la última versión ya es no crea otra. Dos personas que guardan a la vez reciben `409 version_conflict`, y el
editor ofrece recargar. **Publicar** fija una versión existente: la que ejecutan las personas con quienes compartiste el
agente. Publicar nunca crea una versión, y un borrador con problemas abiertos se puede guardar pero no publicar. **Cargar
como borrador** copia una versión antigua de vuelta al editor.

El panel lateral tiene tres pestañas:

- **Nodo**: la configuración del nodo seleccionado.
- **Ejecutar**: escribe una entrada y pulsa **Ejecutar**. Los pasos aparecen en vivo con sus tiempos de trabajo y de
  espera, y **Detener** cancela. Si el editor tiene cambios sin guardar, **Guardar y ejecutar** los guarda antes como una
  versión nueva, de modo que lo que corre es lo que ves. El dueño y los editores ejecutan cualquier versión guardada; las
  demás personas ejecutan la publicada.
- **Versiones**: la lista, con **Publicar**, **Ejecutar esta versión** y **Cargar como borrador**.

**Nodos de aprobación.** Un nodo **Pedir aprobación** pausa la ejecución hasta que la persona que la inició pulse
**Aprobar** o **Rechazar**. Un nodo que puede enviar datos fuera del workspace (un conector) también pregunta antes de
enviar, y el diálogo muestra lo que está por enviarse. La ejecución está limitada por el tiempo activo (270 s por
defecto), por el tiempo que pasa esperando a personas (300 s y 20 aprobaciones por defecto) y por un techo total
(`agent_studio_wall_budget_ms`, 570 s por defecto), así que quien se ausenta no deja una ejecución abierta. Cada persona
puede tener tres ejecuciones a la vez en una instancia de la app (cada proceso cuenta las suyas, así que el límite no se comparte entre instancias).

Solo un `false` explícito en `agent_studio_enabled` apaga Studio (`404 agents_disabled`).

## Compartir un agente de Studio

**Compartir** en Studio abre el diálogo de uso compartido. Hay dos tipos.

**Personas y grupos.** El dueño añade personas (por correo) y grupos, cada uno como **Usuario** (ejecuta la versión
publicada) o **Editor** (también edita, guarda y publica). Los nombres se comprueban en el workspace con el token del
dueño antes de guardar nada; si el workspace no puede confirmarlos, no se guarda nada. Vale al instante, y caben hasta
200 personas y grupos por agente. Solo el dueño cambia la lista. El nombre se guarda sin espacios en los extremos y en
minúsculas, para personas y grupos, así que "Data Team" y "data team" son el mismo miembro; después de **Guardar
accesos** la lista muestra la escritura que se guardó.

**Todo el workspace o toda la cuenta.** El dueño elige una versión y le pide a un administrador un uso compartido de
**workspace** o de **cuenta**. Es una solicitud, no una concesión:

1. Un administrador la revisa en **Configuración → Agentes → Usos compartidos amplios de agentes**. La pantalla muestra
   la definición de esa versión exacta (solo lectura) y los conectores a los que puede enviar datos. El agente nunca se
   ejecuta ahí.
2. **Aprobar esta versión** envía el hash de la versión que el administrador leyó. Si el dueño cambió algo, la respuesta
   es `409 hash_mismatch` y no se aprueba nada.
3. **Rechazar** y **Revocar** exigen un motivo de hasta 500 caracteres.
4. **No hay autoaprobación.** El dueño del agente no decide su propia solicitud (`403 own_request`), así que un
   despliegue necesita un segundo administrador.
5. El dueño recibe aviso en la campana (**Notificaciones**). Puede retirar una solicitud pendiente o **Dejar de
   compartir** una aprobada en cualquier momento.

Quien recibe el agente por un uso compartido ejecuta la versión aprobada, con su propio token. Solo un `false` explícito
en `agent_broad_share_enabled` apaga esa cola.

## Agentes A2A

[A2A](https://a2a-protocol.org) es un protocolo abierto para hablar con agentes que corren en otro lugar. Un
administrador los registra en **Configuración → Herramientas → Agentes A2A**; después las personas los usan como
cualquier otro agente.

- **El registro** pide la **URL de la tarjeta del agente** (https), como quién se ejecuta la llamada y un nombre para
  mostrar opcional. La app lee la tarjeta sin credencial y solo desde su propio host. Una entrada nueva queda apagada
  hasta que se verifiquen la tarjeta y, si hace falta, el secreto (**Verificar la tarjeta y el secreto**); solo entonces
  un administrador activa **Disponible en el chat**. Quitar un agente retira el acceso al instante.
- **Streaming y polling.** Si la tarjeta dice que el agente hace streaming, la app usa una llamada en streaming; si no,
  envía el mensaje y consulta la tarea. **Detener** en el chat envía una cancelación a la tarea remota (`CancelTask`).
- **Seguridad.** Toda solicitud pasa por la protección de salida de la app. La tarjeta no puede desviar una credencial a
  otro host, y lo que dice el agente remoto se trata como texto no confiable: se limita y nunca va a un error ni a un
  log.

### Las tres estrategias de credencial

| Estrategia | Envía | A qué hosts | La llamada se ejecuta como |
|---|---|---|---|
| `databricks-obo` | El token de Databricks de la propia persona. | Solo este workspace, sus Apps y hosts listados como `databricks:` en `A2A_ALLOWED_HOSTS`. Nunca un host externo. | La persona. |
| `oauth2-user` | El token de la propia persona en el proveedor, obtenido por una autorización (PKCE). | Solo los patrones de host del proveedor. | La persona. |
| `app-credential` | Un secreto que la app lee de Unity Catalog. | Solo el host del propio agente. | **La app.** El agente remoto pierde la autorización por persona, por eso un administrador lo activa agente por agente y la tarjeta muestra **Se ejecuta como la app**. |

Un token de Databricks nunca es la credencial de un agente externo y nunca es el plan B cuando otra estrategia no tiene
qué enviar: la llamada falla con una solicitud de inicio de sesión.

### Configurar `databricks-obo`

Registra la tarjeta con **La persona que lo usa (inicio de sesión de Databricks)**. El host de la tarjeta debe ser este
workspace o uno de sus Apps. Para permitir otros hosts de Databricks, el operador los lista en `A2A_ALLOWED_HOSTS`,
separados por coma, cada uno como `databricks:<patrón de host>`. Las entradas sin el prefijo `databricks:` se ignoran.

### Configurar `oauth2-user`

1. El operador define `A2A_TOKEN_ENC_KEY` (32 bytes aleatorios en base64, de un recurso de secreto, nunca un literal en
   `app.yaml`). Sella en reposo los tokens de cada persona (AES-256-GCM). Define `A2A_OAUTH_REDIRECT_BASE` solo para
   cambiar la dirección a la que el proveedor devuelve a las personas; por defecto la app usa `DATABRICKS_APP_URL`.
2. El administrador agrega el proveedor en **Proveedores de inicio de sesión (OAuth)**, junto a los agentes A2A
   (identificador, URLs de autorización y de token, client id, scopes, los patrones de host a los que se puede enviar el
   token y, si hace falta, el secreto del cliente como referencia de Unity Catalog). La pantalla muestra la dirección de
   retorno que hay que registrar en el proveedor.
3. El administrador registra el agente con **La persona, mediante inicio de sesión en un proveedor** y el nombre del
   proveedor. Los patrones de host del proveedor deben incluir el host del propio agente.

Para la persona: cuando el agente necesita acceso, el chat muestra una tarjeta con **Autorizar** (**Autorizar de nuevo**
si expiró). Cuando el proveedor la devuelve a la app, **Intentar de nuevo** repite la llamada. **Configuración →
Conexiones MCP → Mis conexiones** lista cada proveedor con **Conectar**, **Reconectar** y **Desconectar**; Desconectar
borra los tokens guardados.

Cómo se protegen los tokens: el `state` del flujo va sellado, atado a la persona y al navegador, vale diez minutos y se
usa una sola vez, registrado en un libro en Postgres para que valga en todas las réplicas. Un token se renueva poco antes
de expirar, y un token expirado nunca se envía. Si el proveedor rechaza la renovación (`invalid_grant`), la app borra
exactamente la credencial que intentó renovar, de modo que una más nueva guardada mientras tanto no se pierde, y la
persona autoriza de nuevo. Un proveedor que solo está caído no desconecta a nadie.

### Configurar `app-credential`

1. En Unity Catalog, crea un secreto (`catalog.schema.secret`) con la credencial del agente.
2. Registra el agente con **La propia app (un secreto de Unity Catalog)** y la referencia. Solo se guarda la referencia.
3. Si la app aún no puede leer el secreto, la entrada muestra qué falta y la sentencia que hay que ejecutar (**Copiar el
   GRANT**). Ejecútala en un editor SQL como alguien que pueda conceder sobre ese esquema, con el service principal de la
   app en lugar de `<sp>`:

   ```sql
   GRANT USE CATALOG ON CATALOG `catalog` TO `<sp>`;
   GRANT USE SCHEMA, READ SECRET ON SCHEMA `catalog`.`schema` TO `<sp>`;
   ```

4. **Verifica la tarjeta y el secreto** otra vez y activa el agente. No se puede activar hasta que el secreto sea
   legible.

Quien lee el secreto en el momento de la llamada es el service principal de la app, nunca el token de una persona. El
valor queda solo en memoria, durante `A2A_SECRET_TTL_MS` (por defecto cinco minutos, entre 10 segundos y 15 minutos), y
nunca se escribe en la base, en un log ni en una respuesta. Si Unity Catalog falla después de que la entrada expiró, no
se usa el valor viejo. Si el agente remoto lo rechaza, la app lo lee una vez más, así que un secreto rotado funciona
sin reiniciar.

Otras configuraciones opcionales: `A2A_REQUEST_TIMEOUT_MS` y `A2A_STREAM_TIMEOUT_MS` (límites de tiempo de solicitud y de
streaming).

## Agentes de Unity Gateway

Los endpoints de Model Serving que son agentes aparecen como tarjetas **Unity Gateway**. Se listan y se llaman con el
token de la propia persona, así que es la plataforma la que decide quién los ve y los consulta (`CAN_QUERY`); el service
principal de la app nunca se usa. Si la plataforma responde 403 para un endpoint, esa tarjeta queda oculta para esa
persona durante diez minutos.

Los **servicios de agente** de Unity Catalog todavía no se ofrecen. Su documentación dice que la invocación en tiempo
de ejecución no está disponible (Beta), así que la app no los lista ni los llama. Es una comprobación fija en el código,
que cambia el día en que exista una ruta de invocación.

## Agentes programados

Los agentes programados cambiaron de lugar: están en `#/agents/schedules` (**Agentes programados** en la pestaña Agentes y en la
barra lateral), sin mezclarse con el catálogo. Es una funcionalidad aparte, con su propia aprobación, descrita a
continuación.




Un agente programado es un prompt guardado que AI Prism ejecuta por sí solo, en un horario definido, sin nadie frente
al teclado. Cada ejecución crea un chat nuevo en el historial del dueño, con la respuesta y cualquier deck, hoja de
cálculo o documento que haya producido.

La funcionalidad viene **desactivada**. Esta página explica como quién actúa una ejecución sin supervisión y a qué datos
llega, porque esa es la decisión que toma el administrador al aprobar un agente.

### Cómo activarla

Dos interruptores, los dos son necesarios:

1. El operador define `AGENTS_ENABLED=1` en el entorno de la app (`app.yaml`) y vuelve a desplegar. Sin eso las rutas
   responden `404 agents_disabled`, no se inicia ningún programador y la interfaz queda oculta. La única excepción es
   `GET /api/agents/status`, que responde `200` con `{"enabled": false, "reason": "env_off"}` para que la interfaz sepa
   que la funcionalidad está apagada y la oculte.
2. Un administrador activa los agentes en Configuración (el ajuste `agents_enabled`). Mientras esté desactivado, un
   agente aún puede escribirse y enviarse a aprobación, pero no puede habilitarse y "ejecutar ahora" se rechaza.

Para revertir, desactive el ajuste (suave) y luego quite `AGENTS_ENABLED` y vuelva a desplegar (completo). Ambos
caminos conservan todas las definiciones y el historial de ejecuciones.

Los administradores también definen, en el mismo lugar:

| Ajuste | Predeterminado | Rango | Significado |
|---|---|---|---|
| `agents_max_run_cost_usd` | 1.0 | 0.05 – 50 | Una ejecución que alcanza este costo se detiene en la siguiente llamada al modelo; la respuesta hasta ese punto se conserva, con un aviso. |
| `agents_approval_days` | 90 | 1 – 365 | Cuánto dura una aprobación. Después, el agente se detiene y el dueño debe volver a enviarlo. |

Cada cambio de ajustes y cada decisión escribe una fila en la auditoría de administración.

### Ciclo de vida de un agente

1. El dueño escribe el agente (instrucciones, prompt, modelo, herramientas, programación opcional) y lo guarda como
   **borrador**. Cada dueño puede tener 10 agentes.
2. El dueño lo **envía**. Pasa a **pendiente**.
3. Un administrador revisa la definición y **aprueba**, **rechaza** (con un motivo) o, más adelante, **revoca**. La
   pantalla envía el hash de la definición que mostró; si el dueño editó el agente entretanto, la aprobación se rechaza
   con `409` y no se escribe nada, de modo que el administrador nunca aprueba algo que no leyó.
4. El dueño **habilita** la programación. Se rechaza salvo que el agente esté aprobado, la aprobación no haya vencido y
   el ajuste esté activado. Habilitar calcula la próxima ejecución a partir de la programación y su zona horaria.
5. **Ejecutar ahora** pone en cola una ejecución manual de un agente aprobado. Mientras haya una ejecución en cola o en
   curso, otra se rechaza con `409 busy`.

**Cualquier edición de lo que el administrador aprobó anula la aprobación.** La propia base de datos devuelve el agente
a borrador y lo desactiva en la misma sentencia, así que ninguna ruta puede olvidarlo. Solo el nombre y la descripción
cambian sin nueva aprobación. Una ejecución siempre corre la instantánea aprobada, nunca la fila en edición, y comprueba
al inicio que la aprobación siga vigente.

### Como quién actúa una ejecución sin supervisión

| Parte de la ejecución | Identidad |
|---|---|
| El gateway de modelos, cada herramienta y cada llamada MCP | **El dueño**, mediante su autorización offline (la misma de las tareas programadas) |
| El chat, sus mensajes y artefactos, el registro de uso | El **dueño**: las filas son suyas, como si hubiera enviado el mensaje |
| Reclamar un horario, el lease y el registro del resultado | La identidad de sistema del planificador (solo contabilidad en la base; sin plano de datos) |
| El registro de que la ejecución empezó y terminó | Un actor de sistema en la auditoría de administración (solo códigos e ids, sin correo ni texto), con `run_as: user` |

Nadie tiene la sesión abierta cuando empieza una ejecución, así que usa la **autorización offline** del dueño: la que dio
en **Mis programaciones** (ADR-0026, ADR-0031). La app genera un token de corta duración para el dueño en cada ejecución y
genera otro una vez si el token no durara hasta el final. **No hay respaldo al service principal de la app ni un
interruptor para reactivarlo**; el interruptor del recurso sigue siendo `AGENTS_ENABLED`.

Si la autorización del dueño no existe, expiró o fue revocada, la ejecución falla con `grant_required` y el agente se
**desactiva** (la tarjeta dice que necesita autorización; el dueño autoriza de nuevo y lo activa). Si el endpoint de
tokens solo no está disponible (`grant_unavailable`), la ejecución cuenta como fallo transitorio y el siguiente horario
lo intenta de nuevo. Mientras el administrador no configure la integración (`grant_held`), las ejecuciones se omiten sin
contar como fallo.

#### Qué puede hacer

- Crear un chat nuevo del dueño, con el nombre del agente y la hora de la ejecución en el título.
- Escribir los mensajes, las llamadas a herramientas y los artefactos de ese chat.
- Leer la plantilla de deck y el modelo de imagen que el dueño tiene seleccionados.
- Llamar al modelo y a las herramientas que el administrador aprobó.

#### Qué no puede hacer

- Leer los otros chats del dueño: la ejecución empieza en un chat nuevo y vacío, y la búsqueda en el historial entre
  chats no se usa.
- Leer o escribir las memorias del dueño, ni usar el contexto de proyectos.
- Usar las conexiones MCP adoptadas por el dueño que no estén en la lista del agente: una ejecución tiene exactamente las
  herramientas que el administrador aprobó.
- Usar servicios MCP cuya clase de credencial sea `per_user`, `shared` o `unverified`. Solo se admite la clase
  `databricks`, y solo servicios del catálogo MCP de los administradores.
- Llamar a `web_search` mientras la política de herramientas de la organización la tenga desactivada.
- Ejecutar una definición distinta de la aprobada, ni sobrevivir a su aprobación.

### A qué datos llega una ejecución sin supervisión

Este es el punto que hay que leer antes de aprobar.

`genie_one` y las herramientas MCP de clase `databricks` leen datos de Unity Catalog **con los permisos del dueño**,
exactamente como si el dueño las ejecutara en el chat. Un agente programado nunca ve datos que su dueño no ve: una tabla
que el dueño no puede leer hace fallar la llamada de la herramienta, como le fallaría al dueño.

Lo que se deduce para los administradores:

- **Actualizar desde la 2.0.x cambia como quién se leen los datos.** Antes, los agentes programados leían mediante el
  service principal de la app. Un agente que dependía de datos que solo el service principal alcanzaba ahora falla con un
  error claro (`owner_permission_denied` de la herramienta, o `grant_required` cuando el dueño nunca autorizó). Dé al dueño
  acceso a los datos, o pídale que autorice en **Mis programaciones**, y active el agente de nuevo. Las ejecuciones
  pasadas conservan `run_as = app_sp` en el historial.
- La pantalla de aprobación lista cada herramienta del agente y marca las que leen datos del workspace. Apruébelas con
  criterio: se ejecutan con el acceso del dueño.
- Un agente que solo usa `web_search`, `generate_image` o las herramientas de deck, hoja de cálculo y documento no lee
  datos del workspace.
- El resultado va solo al chat del dueño. No existe canal de entrega por correo, webhook ni otro.
- Trate la salida de las herramientas como no confiable: una página o una tabla puede contener texto que intente dirigir
  al agente. Por eso el conjunto de herramientas se fija en la aprobación y cada herramienta tiene el mínimo de privilegio.

AI Prism no cambia ningún permiso en el workspace.

### Referencia: API HTTP

Dueños (`/api/agents`): `GET status`, listar, crear, obtener, `PATCH` (exige `revision`; una desactualizada responde
`409 conflict`), eliminar, `submit`, `enable`, `disable`, `run`, `runs`, `tool-options` (solo lectura: los tipos de herramienta y los servicios del catálogo administrados por Databricks que
puede usar un agente, con la política de herramientas de la organización aplicada) y `schedule-preview` (solo lectura: describe una programación y lista sus próximas tres
ejecuciones con las mismas funciones del programador, sin tocar ningún registro). Un registro que no es del solicitante responde
`404 not_found`, exactamente como uno que no existe.

Administradores (`/api/admin/agents`): la cola de revisión con el hash actual y la identidad de cada herramienta,
`approve` (`expectedHash`, `days` opcional), `reject` (`reason`), `revoke` y `settings` (lectura y escritura).

Los errores llevan un código estable en `error` y en `code`; la interfaz lo traduce. Errores de ejecución que
desactivan la programación de inmediato: `approval_expired`, `approval_changed`, `grant_required`, `tool_not_admitted`,
`model_not_allowed`, `sp_model_denied`, `sp_no_user_credentials`, `owner_permission_denied`. Tres fallos transitorios
seguidos (`grant_unavailable`, `gateway_error`, `timeout`, `lease_lost`, `lease_expired`, `db_error`) también la
desactivan.
