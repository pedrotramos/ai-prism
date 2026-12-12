<!-- i18n: source=docs/oauth-connection.md source-hash=a3994e76fad75886209e6d969eb84625a3eb9ddd status=current -->
# Conexión OAuth de la app (opcional)

[English](../oauth-connection.md) · [Português (Brasil)](../pt-BR/oauth-connection.md) · **Español**

> **Planificado para una versión futura.** AI Prism 2.0.0 no incluye la conexión OAuth de la app: la tarjeta de
> administración, la fila del menú de la cuenta y el aviso de presupuesto están ocultos, y la app no hace ninguna
> solicitud a `/api/oauth-connection`. Esta página describe la funcionalidad planificada y no aplica a 2.0.0.

AI Prism funciona por completo sin esta conexión. Existe para dos funcionalidades opcionales que necesitan el token de
Databricks del propio usuario cuando este no está en la app:

- **Programaciones a su hora (offline)**: una programación que lee datos de la empresa se ejecuta a la hora marcada, con
  los permisos de su dueño.
- **Consumo del presupuesto**: mostrar cuánto del presupuesto de Unity AI Gateway ha usado el usuario.

Sin la conexión, la app queda en el **modo sin conexión**: una programación que lee datos de la empresa se ejecuta
cuando su dueño abre AI Prism (no a la hora marcada), y el menú de la cuenta dice que el presupuesto no se muestra, con
el motivo. Tus límites siguen vigentes en Unity AI Gateway de todos modos. Las programaciones que no usan datos de la
empresa no cambian.

> **Estado en esta versión:** las dos funcionalidades están marcadas como *aún no disponibles en esta versión* (las
> banderas de compilación `OAUTH_CONNECTION_SUPPORTED` en `shared/oauthConnection.ts` son `false`). La tarjeta de
> administración y los avisos existen para que el estado sea explícito; las casillas quedan deshabilitadas hasta que una
> versión futura active la funcionalidad.

## Qué decide el administrador

Configuración → Administradores → **Conexión OAuth**:

1. El encabezado siempre dice que la funcionalidad requiere una integración OAuth (una *custom OAuth app*) creada por un
   **account admin** de Databricks, con el redirect y los scopes que se muestran allí.
2. **Habilitar conexión OAuth** es el interruptor. Apagado es el valor por defecto. Cada funcionalidad tiene su propia
   casilla; una que esta versión no soporta queda deshabilitada y lo dice.
3. **Verificar** hace una llamada al endpoint de token del workspace con las credenciales de la app y un código de
   autorización inválido a propósito. `invalid_grant` significa que la integración reconoció al cliente;
   `invalid_client` significa que el client ID o el secret son incorrectos. No cambia nada y nunca muestra un secreto.
4. La línea de estado dice cuál caso aplica: *apagada*, *incompleta* (qué falta), *inalcanzable* (un código fijo y la
   hora), *configurada, aún sin verificar* o *funcionando* (cuántos usuarios autorizaron o deben autorizar de nuevo;
   nunca quiénes).

Cada cambio queda en la pista de auditoría de administración (`oauth_connection.update`). No hay verificación en segundo
plano: el estado cambia solo con una llamada real al token o cuando pulsas Verificar.

## Crear la integración (account admin)

1. En la consola de la cuenta de Databricks, abre **Settings → App connections** y agrega una **custom app connection**.
2. Hazla un **cliente confidencial** (con client secret).
3. **Redirect URL:** `https://<url-de-tu-app>/api/oauth-connection/callback`.
4. **Scopes:** `openid`, `email`, `offline_access`, más los scopes de las funcionalidades que habilites. La tarjeta
   lista el conjunto exacto que se pedirá. Nunca `all-apis`.
   - Programaciones a su hora: `sql`, `dashboards.genie`, `vector-search`, `ai-gateway`.
   - Consumo del presupuesto: `billing`.
5. **Duración del token:** deja el TTL del access token corto (el valor por defecto de la plataforma sirve). Los valores
   por defecto de AI Prism para una autorización offline son **renovación deslizante de 30 días** y **tope absoluto de
   90 días**, con aviso al usuario **7 días antes** del tope. Pasado ese tiempo el usuario autoriza de nuevo.

## Configurar la app (operador)

Tres valores llegan a la app como variables de entorno, desde recursos de secret, nunca como literales en `app.yaml`
(mira las entradas comentadas allí y `bundle/optional/oauth-connection.yml.example`):

| Variable | Contenido |
|---|---|
| `OAUTH_CONNECTION_CLIENT_ID` | el client ID de la integración |
| `OAUTH_CONNECTION_CLIENT_SECRET` | el client secret de la integración |
| `AI_PRISM_TOKEN_KEYS` | `k1:<base64 de 32 bytes aleatorios>[,k0:<…>]`: la primera clave cifra los tokens guardados, todas descifran |

La tarjeta de administración muestra solo si cada uno está presente, nunca su valor. Un valor ausente o mal formado
aparece como *incompleta* y todos los usuarios quedan en el modo sin conexión.

**Rotar el client secret** significa crear una nueva integración (nuevo client ID y secret) y actualizar las dos
variables; todos los usuarios autorizan de nuevo (su autorización anterior pertenece al cliente anterior). Para rotar
las claves de token, pon la nueva primero y conserva la anterior hasta que los usuarios renueven.

## Qué ven los usuarios

- Mientras el administrador no haya configurado la conexión, los usuarios **no ven ningún elemento de presupuesto**, y la
  entrada Programaciones (visible para todos) queda desactivada, con una ayuda al pasar el mouse y al enfocar con el
  teclado: *Las programaciones están desactivadas porque el administrador aún no configuró la conexión OAuth de la
  app.* Toda programación se ejecuta con la credencial del propio usuario, así que sin la conexión ninguna corre.
- Cuando la conexión está configurada pero falla, o el usuario debe actuar, el menú de la cuenta lo dice (*Autorizar*,
  *Autorizar de nuevo*).
- Con la conexión funcionando y una funcionalidad activa, una fila muestra *autorizada* o *no autorizada* con
  *Autorizar*, *Renovar* o *Revocar*. Los administradores también ven una línea cuando la conexión está habilitada pero
  no funciona.
- Nada de esto está en el camino del login ni del chat: abrir el menú es lo único que pide el estado, una vez.
