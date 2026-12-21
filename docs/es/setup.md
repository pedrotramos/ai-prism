<!-- i18n: source=docs/setup.md source-hash=d83e6b302fa043d43b4b4105168644290b8d3d17 status=current -->
# Setup: de un clon limpio a una app funcionando

[English](../setup.md) · [Português (Brasil)](../pt-BR/setup.md) · **Español**

> Esta traducción fue hecha con ayuda de IA y espera revisión nativa. En caso de duda, la [versión en inglés](../setup.md) es la referencia.

Este es el camino único de configuración de AI Prism. Te lleva de una máquina con solo una
terminal a una app que responde en tu propio workspace de Databricks. El repositorio no
incluye salida de build: el script de despliegue compila la app en tu máquina y la envía,
así que siempre despliegas exactamente el código que clonaste.

Páginas de referencia para lo que viene después del primer despliegue: [detalles de
onboarding y despliegue](onboarding-deployment.md), [operación](operations.md), [etiquetas
de recursos](tags.md).

## 1. Qué necesitas

- **Un workspace de Databricks** (AWS, Azure o GCP) con Unity Catalog, AI Gateway /
  Foundation Model APIs y **Lakebase Autoscaling** disponibles en su región.
- **Node.js 22.18 o más nuevo** y **npm** en la máquina que despliega. El build se ejecuta
  allí; el workspace nunca compila nada.
- **Databricks CLI 1.20 o más nueva** (el bundle está verificado en la 1.28 y la 1.30).
  `databricks --version` muestra la tuya.
- **Python 3** (el script de despliegue lo usa para ediciones pequeñas).
- **Acceso de red al registry de npm** (`registry.npmjs.org`) desde esa máquina.
- **Permisos** en el workspace: crear una Databricks App, un SQL Warehouse, un proyecto de
  Lakebase y un Job (el bundle crea los cuatro) y usar un catálogo de Unity Catalog (ver el
  paso 4).
- **`git`** para clonar el repositorio.

## 2. Clonar y autenticarse

```bash
git clone https://github.com/pedrotramos/ai-prism.git
cd ai-prism
databricks auth login --host https://<your-workspace-host> --profile <PROFILE>
databricks current-user me -p <PROFILE>
```

El último comando debe imprimir tu correo. No se escribe ningún host en el repositorio: el
workspace es siempre el del perfil que pasas con `-p` (o como primer argumento de
`./deploy.sh`).

## 3. Lakebase: Autoscaling es el valor por defecto

No creas la base de datos a mano. `./deploy.sh` ejecuta `databricks bundle deploy`, que
crea un proyecto **Lakebase Autoscaling** llamado `ai-prism` (una rama `production` y un
endpoint de lectura y escritura `primary`, de 0,5 a 16 CU, escala a cero tras 10 minutos
sin uso por defecto). Dos cosas que comprobar antes del primer despliegue:

```bash
databricks postgres list-projects -p <PROFILE>
```

- El comando debe funcionar (una lista vacía está bien). Un error significa que Lakebase
  Autoscaling no está disponible para tu perfil o región; consulta al admin del workspace.
- Si un `bundle destroy` anterior dejó un proyecto `ai-prism` en soft-delete, el despliegue
  se detiene antes de cambiar nada e imprime los dos comandos para restaurarlo o purgarlo.
  Nunca purga por su cuenta.

**Las instancias Provisioned** (`database_instances`) no las crea este bundle, y la app lee
su conexión del endpoint Autoscaling que inyecta el recurso `lakebase` de la app. Trata
Autoscaling como el camino soportado.

Para cambiar el tiempo sin uso, pasa `--lakebase-suspend-minutes N` al script de despliegue.

## 4. Catálogo y schema

La app mantiene una UDF de Python y un Volume para imágenes generadas en Unity Catalog. Por
defecto usa un catálogo llamado `ai_prism` y un schema llamado `default`.

- **Puedes crear catálogos** (`CREATE CATALOG` en el metastore): no hagas nada, el valor
  por defecto funciona.
- **No puedes** (metastore compartido, la mayoría de las cuentas corporativas): elige un
  catálogo que ya exista y donde tengas `USE CATALOG` y `CREATE SCHEMA`, y pásalo como
  segundo argumento en el paso 6. La app crea su schema y su Volume dentro de él.

```bash
databricks catalogs list -p <PROFILE>
```

## 5. Clave del hash de auditoría (recomendado)

Sin clave, el registro de auditoría de admin guarda hashes de correos sin sal, y la app
registra `APP_AUDIT_HASH_KEY is not set` al arrancar. Con clave, los hashes llevan clave y
no se revierten con un diccionario de correos. Defínela una vez, antes del primer
despliegue:

```bash
databricks secrets create-scope ai-prism-audit -p <PROFILE>
printf %s "$(openssl rand -base64 48)" | databricks secrets put-secret ai-prism-audit audit-hash-key -p <PROFILE>
cp bundle/optional/audit-hash-key-secret.yml.example bundle/optional/audit-hash-key-secret.yml
export BUNDLE_VAR_audit_hash_key_scope=ai-prism-audit BUNDLE_VAR_audit_hash_key_name=audit-hash-key
```

Después descomenta la entrada `APP_AUDIT_HASH_KEY` (`valueFrom: 'audit-hash-key'`) en
`app.yaml` y despliega en el paso siguiente, desde este mismo shell (las variables
exportadas deben estar presentes). Hacerlo ahora garantiza que el primer evento de
auditoría, el que te hace admin, ya salga con clave. Mantén la misma clave en cada
despliegue posterior: una clave nueva cambia todo hash nuevo, y los hashes escritos antes
nunca se vuelven a firmar. Nunca pases el valor con `--string-value`; aparecería
en el historial de tu shell.

## 6. Desplegar

```bash
./deploy.sh <PROFILE> [CATALOG]
```

En Windows: `.\deploy.ps1 <PROFILE> [CATALOG]`. El script comprueba primero Node 22 y npm y
se detiene antes de tocar nada si faltan o son antiguos. Después, en orden:

1. comprueba que el proyecto de Lakebase no esté en soft-delete;
2. ejecuta `npm ci --include=dev` y `npm run bundle` (build del cliente y del servidor; las
   devDependencies se piden explícitamente porque `.npmrc` las omite);
3. ejecuta `databricks bundle deploy` (Lakebase, SQL Warehouse, la app, los dashboards de
   costos y de operación, el job de auto-config) e inicia la app;
4. ejecuta el job de auto-config, que crea el rol de Postgres del service principal de la
   app, la UDF y el Volume, y te deja a **ti** como primer admin;
5. publica el código y ejecuta el smoke test contra la URL de la app;
6. aplica los grants de mínimo privilegio en la base de datos.

Es seguro ejecutarlo de nuevo. La primera ejecución tarda de 10 a 20 minutos (dependencias,
build, Lakebase, arranque de la app, smoke). Las opciones (etiquetas, usage policy, cluster
clásico, `--skip-smoke`) están en `./deploy.sh --help` y en los [detalles de onboarding y
despliegue](onboarding-deployment.md).

Con escalado horizontal (más de una instancia de la app), deja `EVENTS_POLL_MS` en su valor por defecto: es lo que permite a una pestaña en una instancia
enterarse de que una ejecución programada terminó en otra ([operations §6.23](operations.md#623-eventos-en-tiempo-real-210-events_push-events_poll_ms)).

Si prefieres los comandos manuales, mira la Opción B de esa página; el paso de build allí
son los mismos dos comandos.

## 7. Grants del service principal de la app

El despliegue ya le da al service principal lo que necesita en Lakebase (rol, grants de
mínimo privilegio, row-level security) y en Unity Catalog (el catálogo, el schema y el
Volume que usa). Mantenlo así: **el service principal no debe tener más que ese mínimo.**
Los agentes programados se ejecutan hoy con él, así que cualquier tabla extra que le
concedas se puede leer a través de una programación.

Los usuarios llegan a la app, no a los datos, mediante el permiso de la app: dale a tu
equipo **CAN_USE** en la app (workspace, Compute, Apps, `ai-prism`, Permissions). Su acceso
a los datos sigue dependiendo de sus propios permisos de Unity Catalog.

## 8. Primer inicio de sesión y el primer admin

Abre la URL de la app (`databricks apps get ai-prism -p <PROFILE>` la imprime) e inicia
sesión con la misma cuenta que ejecutó el despliegue. El job de auto-config ya añadió esa
cuenta a la lista de admins (`app_admins`), así que *Settings* muestra las pestañas de
admin. Para hacer admin a otra persona, usa *Settings, Administrators*. Si faltan las
pestañas de admin, ejecuta de nuevo `databricks bundle run ai_prism_auto_config -p <PROFILE>`.

Después, como admin: habilita los modelos que tu equipo debe ver (*Settings, Models*) y
publica el dashboard "AI Prism, Operations" en el workspace si lo quieres.

## 9. Verificar

- [ ] `./deploy.sh` terminó con `Done: <app URL>` y código 0 (la tabla del smoke dice `All 8 checks passed`).
- [ ] La URL de la app abre tras el inicio de sesión del workspace y muestra el chat.
- [ ] `/api/health` responde `200` con `"db":"ok"` (ver [operación](operations.md), sección 1).
- [ ] *Settings* muestra las pestañas de admin para la cuenta que desplegó.
- [ ] Hay un modelo habilitado y una pregunta de una línea recibe respuesta.
- [ ] `databricks apps get ai-prism -p <PROFILE>` muestra `app_status` `RUNNING` y `compute_status` `ACTIVE`.

## 10. Solución de problemas

| Síntoma | Causa | Solución |
|---|---|---|
| `Node ... is too old` o `npm not found` | el build necesita Node 22 o más nuevo en esta máquina | instala Node 22 (nodejs.org) y ejecuta de nuevo; no se desplegó nada |
| `npm ci failed`, `ETIMEDOUT`, `ENOTFOUND` | la máquina no llega al registry de npm, o un proxy lo reescribe | comprueba que `npm config get registry` sea `https://registry.npmjs.org/`; detrás de un proxy, usa `npm config set proxy` / `https-proxy`; no edites `package-lock.json` |
| `External authorization failed` en el chat o en el log de la app | el service principal de la app no puede iniciar sesión en Lakebase (no se creó su rol), o los scopes OAuth del usuario no se desplegaron | ejecuta `databricks bundle run ai_prism_auto_config -p <PROFILE>`; despliega con el bundle (los scopes viven en `databricks.yml`, en `user_api_scopes`, no en `app.yaml`) |
| `Unable to determine workspace context` | el workspace o el perfil apunta a un workspace que ya no existe, o el perfil no tiene un host válido | `databricks auth login --host <url> --profile <PROFILE>` de nuevo; confirma que el workspace sigue existiendo |
| `workspace_id ... does not match the connected workspace` | `workspace_id` obsoleto en `~/.databrickscfg` | corrige o elimina esa línea del perfil y ejecuta de nuevo |
| El proyecto de Lakebase está en soft-delete | un `bundle destroy` anterior | el script imprime los comandos de restaurar y de purgar; nunca purga por su cuenta |
| `CREATE CATALOG` denegado | sin permiso en este metastore | pasa un catálogo existente como segundo argumento (paso 4) |
| La app abre pero un cambio de código no tiene efecto | sigue desplegado el build antiguo | ejecuta de nuevo `./deploy.sh <PROFILE>`; compila cada vez |
| La página carga pero la API devuelve 404 | las carpetas de build no se enviaron | confirma que `databricks.yml` sigue teniendo `sync.include` para `client/dist/**` y `server-dist/**`, y vuelve a desplegar |

Más síntomas, con los comandos exactos, están en la tabla de problemas de los [detalles de
onboarding y despliegue](onboarding-deployment.md).
