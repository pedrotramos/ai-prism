<!-- i18n: source=CONTRIBUTING.md source-hash=7d49ff18bf07987b248ef24f95b4c658f423b6f8 status=current -->
# Cómo contribuir a AI Prism

[English](../../CONTRIBUTING.md) · [Português (Brasil)](../pt-BR/CONTRIBUTING.md) · **Español**

> Esta traducción fue hecha con ayuda de IA y espera revisión nativa. En caso de duda, la [versión en inglés](../../CONTRIBUTING.md) es la referencia.

¡Gracias por tu interés en contribuir! Esta guía explica cómo preparar el entorno, el flujo
de desarrollo y las convenciones que seguimos en el repositorio.

> AI Prism es un **acelerador de soluciones de código abierto**, no un producto oficial de
> Databricks. Cada persona despliega su propia copia en su propio workspace. Consulta el
> [README](../../README.es.md) y el [onboarding de despliegue](../onboarding-deployment.md).

## Índice

- [Código de conducta](#código-de-conducta)
- [Requisitos previos](#requisitos-previos)
- [Configurar el entorno](#configurar-el-entorno)
- [Flujo de desarrollo](#flujo-de-desarrollo)
- [Mapa de módulos del servidor](#mapa-de-módulos-del-servidor)
- [TypeScript](#typescript)
- [Convenciones de commit](#convenciones-de-commit)
- [Pruebas y QA](#pruebas-y-qa)
- [Abrir un pull request](#abrir-un-pull-request)
- [Reportar bugs y sugerir funcionalidades](#reportar-bugs-y-sugerir-funcionalidades)
- [Seguridad](#seguridad)

## Código de conducta

Este proyecto adopta el [Contributor Covenant](../../CODE_OF_CONDUCT.md). Al participar,
aceptas mantener las interacciones respetuosas y acogedoras.

## Requisitos previos

- **Node.js 22.18+** para desarrollar (`engines` en `package.json`). Desde la 22.18, Node
  ejecuta archivos `.ts` directamente quitando los tipos; con una 22 anterior, las pruebas, el
  QA y el servidor de desarrollo fallan al importar `shared/*.ts` (`ERR_UNKNOWN_FILE_EXTENSION`).
  [`.nvmrc`](../../.nvmrc) fija la línea que usa la CI (22.23; `nvm use` la elige). La app desplegada
  ejecuta el bundle compilado (`server-dist/appkit.mjs`), que no contiene ningún `.ts`, así que
  no depende de esto; y npm solo avisa (`EBADENGINE`) si el runtime de Databricks Apps es más
  antiguo, sin bloquear la instalación. `shared/typescript.test.js` falla si `.nvmrc` o
  `engines` bajan de la 22.18.
- **PostgreSQL 17 + pgvector** (`brew install postgresql@17 pgvector`); no requiere Docker.
- **Databricks CLI ≥ 1.20** para desplegar y para ejecutar la app contra un workspace real.
- Acceso a un workspace de Databricks con AI Gateway, Serverless SQL y Lakebase habilitados,
  si quieres ejercitar el flujo completo (el QA offline no necesita workspace).

## Configurar el entorno

```bash
nvm use                 # Node de la versión indicada en .nvmrc
npm install
cp .env.local.example .env.local
npm run local:up
npm run dev:local
# en otra terminal: npm run local:seed
```

Vite hace proxy de `/api` a `http://localhost:8000`. Fuera del runtime de la Databricks App,
el modo local usa Postgres nativo en `127.0.0.1:55432` y no requiere tokens de Lakebase.
Usa [`.env.example`](../../.env.example) + `npm run dev` solo para desarrollo híbrido contra
recursos reales del workspace.

## Flujo de desarrollo

1. Crea una rama a partir de `main` con un nombre descriptivo y un prefijo de tipo:
   `feat/…`, `fix/…`, `docs/…`, `chore/…`, `perf/…`.
2. Haz los cambios manteniendo el estilo del código alrededor (comentarios, nombres, idioma).
3. Ejecuta el [QA](#pruebas-y-qa) y valida localmente lo que se vea afectado.
4. Haz commits pequeños y cohesivos siguiendo las [convenciones de commit](#convenciones-de-commit).
5. Abre un [pull request](#abrir-un-pull-request) contra `main`.

La app ejecuta artefactos **compilados** (`client/dist` + `server-dist/appkit.mjs`).

**Nunca hagas commit de `client/dist` ni de `server-dist`.** Son salida de build, están en
`.gitignore` y el repositorio no tiene ninguno. La CI ejecuta `npm run bundle` en cada PR
(el build debe pasar). `databricks.yml` envía las dos carpetas al workspace con
`sync.include`, aunque git las ignore.

**Cada despliegue compila antes.** `deploy.sh` y `deploy.ps1` ejecutan
`npm ci --include=dev` y `npm run bundle` antes de `bundle deploy`, y se detienen con un
Node anterior al 22. Si ejecutas `bundle deploy` / `apps deploy` a mano, haz antes ese
build. De un clon limpio a una app funcionando: [docs/setup.md](setup.md).

## Mapa de módulos del servidor

El servidor Express (`server/`) está dividido por responsabilidad. `server/app.ts` solo arma
la app: instala el middleware, registra los módulos de rutas en el orden de la lista `routes`,
sirve el frontend estático e instala el manejador de errores final.

| Módulo | Qué contiene |
| --- | --- |
| `server/app.ts` | Crea la `app`, `installMiddleware(app)`, la lista `routes`, el frontend estático, el manejador de errores final. Exporta `buildApp()` y nunca escucha (`server/appkit.ts` la monta). |
| `server/lifecycle.ts` | El plugin AppKit `aiPrism()`: `setup()` inicia el planificador de agentes, el motor de tareas programadas y el hub de eventos; `shutdown()` (único dueño de SIGTERM) drena los turnos vivos, envía `bye` a los streams de eventos y detiene los planificadores, dentro del presupuesto de 10 s del plugin en AppKit. `buildApp()` no inicia ninguno. |
| `server/middleware/index.ts` | `installMiddleware(app)` en este orden: request id, encabezados de seguridad, `security`, guarda CSRF en `/api`, validación numérica de `:id`/`:messageId`, `express.json`. También exporta `upload` (multer) y `fixFilename`. |
| `server/middleware/auth.ts` | `auth`: identidad del proxy, vínculo correo↔token y alcance del taxímetro. |
| `server/middleware/requireAdmin.ts` | `requireAdmin`: 403 para quien no es administrador. |
| `server/middleware/ensureReady.ts` | `ensureReady`: crea el schema una vez por proceso (latch de promesa: las solicitudes simultáneas esperan el mismo DDL) e intenta los grants del SP en cada solicitud. |
| `server/middleware/{requestId,security}.js` | Puntos de extensión que, por ahora, solo pasan la solicitud al siguiente paso. |
| `server/domains/schedules/` | El dominio de programaciones: el motor y el programador de agentes (`index.ts`, también la superficie pública del dominio), grants y rotación de claves, la tool y la directiva de programación, `routes/` (dueño, propuestas, grant, rotate-key, admin) y los lints de identidad. |
| `server/domains/agents/` | El dominio de agentes: definiciones, fuentes y flujo de agentes (`agents/`, `agentFlow/`), el cliente, el guard, los secrets y el OAuth de A2A, `routes/` (agentes, studio, catálogo, comparticiones, admin, OAuth A2A). Otro dominio solo lo importa por `index.ts`. |
| `server/domains/artifacts/` | El dominio de artefactos y comparticiones: acceso, cabeceras, lease, persistencia, rechazo, tools y lista de artefactos, acceso, auditoría, expiración y snapshot de comparticiones, la política de compartición, `thumbnails/`, `routes/` (artefactos, versiones, miniaturas, comparticiones, versiones de compartición, admin) e `index.ts`, la superficie pública del dominio. |
| `server/db/<feature>.ts` | Las consultas de Postgres, un archivo por funcionalidad (`sessions`, `messages`, `search`, `decks`, `skills`, `mcpCatalog`, etc.). `pool.ts` tiene la conexión, la identidad y `withTx`; `lifecycle.ts` tiene `ensureSchema` y el keep-alive. No existe el barrel `server/db.ts`: importa el archivo de la funcionalidad que necesites. |
| `server/sse.ts` | `openSse(res)` y `makeSend(res)`: encabezados y escritura de eventos SSE de las rutas de turno. |
| `server/domains/chat/turn.ts` | Las tres rutas que generan una respuesta (`POST /api/chat`, `/api/sessions/:id/continue`, `/api/sessions/:id/messages/:messageId/regenerate`) y lo que comparten: ventana de historial, herramientas, `runAssistantTurn`, avisos, deck por outline y persistencia de artefactos. |
| `server/models.ts` | Caché del catálogo de modelos del usuario, `getUserModels`, `resolveModelId`, `invalidateUserModels`. |
| `server/lib/tweak.ts` | Utilidades de los "tweaks" de IA (deck, hoja de cálculo, documento). |
| `server/lib/embeddings.ts` | Embeddings de sesión y de mensaje, y el backfill del historial. |
| `server/routes/admins.ts` | `/api/me` y los administradores de la app. |
| `server/routes/models.ts` | Modelos de chat e imagen, política de herramientas, resumen de costos y catálogo de modelos del admin. |
| `server/domains/chat/routes/sessions.ts` | Sesiones: lista, búsqueda, keep-alive, mensajes, compactación, edición y eliminación. |
| `server/domains/chat/routes/toolsSearch.ts` | Búsqueda de herramientas adjuntables (UC Functions, Genie, Vector Search, MCP externo). |
| `server/domains/mcp/routes/mcpConnections.ts` | Conexiones MCP del usuario. |
| `server/domains/mcp/routes/mcpCatalog.ts` | Catálogo MCP del admin. |
| `server/domains/projects/` | El dominio de proyectos: contexto del proyecto en el turno (`projectContext.ts`) y `routes/projects.ts`. |
| `server/domains/memory/` | El dominio de memoria: extracción e inyección de las memorias del usuario (`memory.ts`) y `routes/memory.ts`. |
| `server/domains/skills/` | El dominio de skills: skills de autor (`skills.ts`), skills de Unity Catalog (`ucSkills/`) y secretos (`ucSecrets.ts`), y `routes/` (skills, admin y usuario de las UC skills). |
| `server/routes/deckTemplates.ts` | Design systems (plantillas de presentación). |
| `server/routes/decks.ts` | Deck Studio: lectura, edición, tweak y exportación `.pptx`. |
| `server/routes/images.ts` | Bytes de las imágenes generadas. |
| `server/routes/spreadsheets.ts` | Estudio de hojas de cálculo. |
| `server/routes/documents.ts` | Estudio de documentos. |
| `server/domains/chat/routes/messages.ts` | Variante activa, edición de prompt y respuestas de `deck-questions`. |
| `server/routes/static.ts` | `client/dist` y el fallback de la SPA; se registra después de todas las rutas de API. |

Reglas:

- **Endpoint nuevo** = archivo nuevo `server/routes/<nombre>.js` que exporta `register(app)` +
  **una línea** al final de la lista `routes` en `server/app.ts`.
- Las rutas se registran **directamente en `app`**, no en un `express.Router`: `app.param(['id', 'messageId'])`
  no aplica dentro de un router, y las rutas perderían la validación numérica de los ids.
- El guarda CSRF va **antes** de cualquier parser de cuerpo; no cambies el orden de `installMiddleware`.
- El posprocesamiento del turno (bloques, deck, costo, título) aplica a **las tres** rutas de
  `server/domains/chat/turn.ts`; el stream SSE sale siempre de `server/sse.ts`.
- **Límites entre módulos** (`tests/moduleBoundaries.test.mjs`): un dominio llega a otro dominio solo por su `domains/<d>/index.ts`, y nada fuera de `server/domains/` importa un dominio. Las excepciones actuales están en `tests/fixtures/moduleBoundaries.allowlist.json`; la lista solo puede encogerse, así que el test falla ante una violación nueva y también cuando una entrada ya no aplica.
- `server/routes/routeTable.test.ts` fija la tabla de rutas (método, ruta y cadena de middleware).
  Al agregar o cambiar una ruta, actualiza la lista esperada en el mismo PR.

## TypeScript

El código pasa a TypeScript **por responsable**: el archivo que te pertenece y que cambias de
forma relevante se convierte en `.ts` en el mismo PR. La decisión y sus motivos están en el
[ADR 0006](../adr/0006-typescript.md). `shared/**` ya está en TypeScript.

- **Receta de conversión (módulos del servidor).** Sigue los pasos en este orden:
  1. `git mv server/foo.js server/foo.ts` y su prueba: `git mv server/foo.test.js server/foo.test.ts`.
  2. Tipa con `tsc` como juez: `npm run typecheck`. Da tipos explícitos de parámetros y retorno
     a los exports, declara como `interface`/`type` las formas que el módulo hace circular y
     mantenlas privadas al módulo: usa `export` en un tipo solo si otro módulo realmente lo
     importa (una conversión no debe ampliar la API del módulo). Nunca cambies una firma, un nombre exportado ni la forma de un retorno (es una conversión,
     no una refactorización).
  3. Nada de `any` sin un comentario de una línea que explique por qué; nada de `// @ts-ignore`;
     `@ts-expect-error` solo con motivo.
  4. Actualiza cada importador a la extensión real (`./foo.ts`, `../foo.ts` y el
     `import('./foo.ts')` dinámico). Conserva un shim `foo.js` de una línea
     (`export * from './foo.ts'`, más `export { default } from './foo.ts'` si hay default) solo
     cuando algún importador no pueda importar `.ts`. `shared/**` ya no tiene shims (eliminados en RS-3).
  5. Revisa los tres consumidores: `npm run typecheck`, `node tests/run.mjs --list` (aparece
     `foo.test.ts`) y `npm run bundle` (esbuild compila el `.ts` hacia `server-dist`; nunca
     hagas commit de `client/dist` ni `server-dist`).
  6. Un módulo sin prueba propia recibe un `foo.test.ts` mínimo en el mismo PR.
- **Receta de conversión (módulos del cliente: `client/src/lib`, `hooks`, módulos de la raíz y luego los componentes).**
  Las mismas reglas de la receta del servidor (pasos 2 a 4), más lo específico del código del navegador:
  1. `git mv client/src/lib/foo.js client/src/lib/foo.ts` (y `foo.test.js` a `foo.test.ts`).
     Un archivo con JSX pasa de `.jsx` a `.tsx`; un módulo simple o un hook sin JSX queda `.ts`.
  2. **Los tipos de React y de Vite ya están instalados.** `@types/react` y `@types/react-dom`
     (React 18) son devDependencies, y `tsconfig.json` lista `vite/client` junto a `node` en
     `types`, así que `import.meta.env`, los imports `?raw` y `?url` y los imports de `*.css` pasan
     el typecheck. Un solo `tsconfig.json` revisa servidor, shared y cliente juntos; los archivos
     del cliente usan la `lib` del DOM, que es global e inofensiva para el servidor. No quites
     `node` ni `strict` para callar un error.
  3. **Props.** Declara `interface FooProps { … }` sobre el componente, mantenla privada al módulo
     (`export` solo si otro módulo la importa) y escribe `function Foo({ a, b }: FooProps)`. No uses
     `React.FC`; no hagas opcional una prop que todo llamador pasa. Los hijos son
     `children?: ReactNode` (`import type { ReactNode } from 'react'`).
  4. **Eventos y refs.** Usa los tipos de React: `React.ChangeEvent<HTMLInputElement>`,
     `React.KeyboardEvent<HTMLElement>`, `React.MouseEvent<HTMLButtonElement>`;
     `useRef<HTMLDivElement>(null)` para una ref del DOM y `useState<Item[]>([])` siempre que el
     valor inicial solo infiera `never[]` o `null`. Los listeners nativos (`addEventListener`)
     usan los tipos del DOM (`KeyboardEvent`, `FocusEvent`), no los de React.
  5. **JSON del servidor.** `r.json()` es `any`; los helpers de `client/src/api.ts` devuelven
     `Promise<T>` con `T = unknown` por defecto. Dale a `T` la forma que lee el llamador
     (`getJSON<Session[]>(…)`) en vez de castear después.
  6. **Catálogos de idioma.** `en/<dominio>.ts` es la fuente de las claves. `pt/` y `es/` se tipan
     `Record<keyof typeof en, string>`: una clave que falta o sobra es un error de tipo antes de que
     corra la prueba de paridad. El objeto en tiempo de ejecución no cambia.
  7. **Pruebas.** Un `*.test.ts` importa su módulo con la extensión real (`./foo.ts`) y corre de
     forma nativa con `node --test` (Node quita los tipos). Node no carga `.tsx`/`.jsx`; por eso la
     prueba de un componente lo empaqueta antes con esbuild (ver `client/src/lib/i18n.test.ts`).
     Los dobles de objetos del navegador (`fetch`, `FileReader`) llevan un único cast, con comentario:
     `as unknown as typeof fetch`.
  8. **Revisa los consumidores:** `npm run typecheck`, `node tests/run.mjs --list` (la prueba
     renombrada aparece), `npm run build:client` (Vite compila el `.ts`/`.tsx`) y los specs de humo
     de `client/e2e`. Los scripts que recorren archivos de código por extensión (como
     `client/src/a11yBudget.test.ts`) deben cubrir `.jsx` y `.tsx`.
- **`strict` se aplica solo a `.ts`.** [`tsconfig.json`](../../tsconfig.json) activa `strict`,
  `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `erasableSyntaxOnly` y
  `allowImportingTsExtensions`. El JavaScript restante no se verifica (`checkJs: false`).
- **Solo sintaxis borrable.** Nada de `enum`, `namespace` ni parameter properties: en
  desarrollo, Node ejecuta el `.ts` quitando los tipos y nada más. Usa uniones de literales
  (`'a' | 'b'`) u objetos `as const`.
- **Importa con la extensión real.** Entre archivos `.ts`, usa `./bar.ts`; para un módulo que
  sigue en JS, `./baz.js`. Los tipos entran con `import type { … }` (lo exige
  `verbatimModuleSyntax`).
- **Un índice puede ser `undefined`.** Con `noUncheckedIndexedAccess`, `arr[i]` y `obj[clave]`
  tienen tipo `T | undefined`. Trata el caso; usa `!` solo donde el invariante esté garantizado
  en ese punto (por ejemplo, `i < arr.length`) y no cambies el comportamiento en tiempo de
  ejecución al convertir.
- **Las pruebas son `*.test.ts`.** `tests/run.mjs` descubre `*.test.js`, `*.test.mjs`,
  `*.test.ts` y `*.test.mts`; CI las ejecuta en el job de pruebas unitarias, y
  `tests/runner.test.mjs` falla si un `*.test.*` versionado no está en la lista descubierta (una
  prueba que nunca se ejecuta pasa para siempre). Los archivos de prueba pasan por el typecheck
  como cualquier `.ts`. Los `.test.js`/`.test.mjs` existentes se quedan como están hasta que se
  convierta su módulo.
- **Cómo se ejecuta:** en desarrollo y en las pruebas, Node ≥ 22.18 quita los tipos; en el
  build, esbuild (`server-dist/appkit.mjs`) y Vite (`client/dist`) compilan el `.ts`. No se
  genera ningún `.js` en el repositorio.
- **Antes del PR:** `npm run typecheck` (`tsc --noEmit`) debe terminar con 0 errores, además de
  `npm test`, `npm run qa` y `npm run bundle`.

## Convenciones de commit

Usamos [Conventional Commits](https://www.conventionalcommits.org/). El scope es opcional
pero recomendado; la descripción puede estar en portugués.

<!-- i18n: code-translated en=c3a8a92f8237 -->
```
<tipo>(<ámbito>): <descripción en imperativo>
```

Tipos usados en el proyecto: `feat`, `fix`, `docs`, `chore`, `perf`, `refactor`, `test`.

Ejemplos reales del historial:

```
feat(deck): Fase 3 — tweaks de IA melhores (região, prévia, recompor, histórico)
fix(blocks): documento com bloco de código vazava JSON cru no chat
perf: fluidez de streaming + TTFT
```

Los cambios relevantes para quien usa o despliega la app llevan un **fragmento de
changelog**: un archivo `docs/release/upcoming_changes/<tarea-o-rama>.md` con las mismas secciones que
[notas de versión](../release/index.md) (`### Added`, `### Fixed`…). No edites los archivos
de notas directamente. Con varios PR abiertos, todos editando las mismas líneas, cada
rebase terminaba en un conflicto. Los fragmentos se consolidan en un nuevo
`docs/release/<versión>-notes.md` en el release; consulta [`docs/release/upcoming_changes/README.md`](../release/upcoming_changes/README.md).

## Pruebas y QA

Todo lo siguiente funciona **sin conexión y sin workspace**. La CI ejecuta las mismas
verificaciones ([`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)).

| Comando | Qué cubre | Necesita |
|---|---|---|
| `npm test` | Todos los `*.test.js`/`*.test.mjs`/`*.test.ts`/`*.test.mts` de `server`, `shared`, `scripts`, `tests` y `client/src`: unitarias, aislamiento entre dos usuarios, rutas HTTP, el gateway falso | Un Postgres local con pgvector para aislamiento y rutas (`npm run local:up`). Sin él, esas suites se omiten y el resumen lo indica |
| `npm run qa` | Verificaciones deterministas de deck, hoja de cálculo y UDF Python | nada |
| `npm run typecheck` | `tsc --noEmit`: los archivos `.ts` con `strict` (consulta [TypeScript](#typescript)) | nada |
| `npm run smoke` | El recorrido real de un usuario contra una URL (ver abajo) | un servidor en marcha |
| `npm run test:e2e` | Flujos en el navegador + la vara de accesibilidad | Node ≥ 22.19 (requisito de Lighthouse), `npm run build:client` y `npx playwright install chromium` |

### Pruebas unitarias y de rutas

```bash
npm run local:up        # Postgres 17 + pgvector en 127.0.0.1:55432 (una vez)
export PGPORT=55432     # obligatorio: las pruebas de BD no asumen puerto por defecto, así no tocan tu BD de desarrollo por error
npm test                # descubre y ejecuta todo; muestra archivos, totales y omitidas
node tests/run.mjs --list                                          # solo lista los archivos
node tests/run.mjs --fail-on-skip --expect server/isolation.test.js=19 --expect server/rls.test.js=16   # igual que la CI: falla ante cualquier omisión, salvo las '[infra-skip:' (advertencias)
```

Compila el cliente una vez antes (`npm run build:client`): las pruebas de rutas estáticas y de
cabeceras de seguridad sirven `client/dist`, que el repositorio no incluye, y sin él se omiten
o fallan.

Usa siempre `npm test` (o `node tests/run.mjs`), no `node --test` sin argumentos. Sin
lista de archivos, Node usa su glob por defecto, que también coincide con
`scripts/load-test.mjs` (`*-test.mjs`).

`node tests/run.mjs` mata su hijo `node --test` cuando vence un watchdog, para que un archivo colgado no
consuma un job entero. El presupuesto es de 60 minutos para una ejecución local completa (la suite tarda unos
15 minutos en una máquina libre y más de 30 en una ocupada) y `60 / n` minutos, nunca menos de 15, para
`--shard i/n` (el CI usa 4 shards, es decir, 15). Define `TEST_RUN_TIMEOUT_MS` (un número positivo de
milisegundos) para sobrescribirlo. Un timeout no prueba que haya un cuelgue: el runner indica en qué archivo
estaba, y un archivo que corre solo hasta el final solo está lento.

Las pruebas de rutas (`tests/routes.test.mjs`) levantan la `app` real en un puerto
efímero (`LOCAL_DEV_MODE=1`), con el gateway falso y dos usuarios
`*.test.invalid`. Las filas creadas se borran al final.

### Gateway falso de IA

`scripts/fake-gateway.mjs` responde con los formatos que lee `server/llm.ts`:
- streaming: `delta.content`, `reasoning_content`, `tool_calls` indexados, `usage` y `[DONE]`;
- sin streaming: `message.content`;
- embeddings de 1024 dimensiones y el listado de endpoints.

El comportamiento depende del último mensaje del usuario:
- pedir un documento genera un bloque `document`;
- `[fake:tool]` genera una llamada a una tool;
- `[fake:error]` genera un HTTP 503.

```bash
npm run fake-gateway -- --port 8787
DATABRICKS_HOST=http://127.0.0.1:8787 npm run dev:server:local   # toda la app sin workspace
```

Los formatos están fijados en `tests/fixtures/gateway-shapes.live.json`, una grabación de
un gateway real que solo guarda rutas de claves y tipos. Para volver a grabarla cuando el
gateway cambie (6 llamadas pequeñas a modelos baratos; el token nunca se imprime):

```bash
DATABRICKS_HOST=https://<workspace> \
DATABRICKS_TOKEN="$(databricks auth token -p <PROFILE> -o json | jq -r .access_token)" \
node tests/live/record-gateway-shapes.mjs
```

### Smoke local

El mismo script del post-despliegue, contra el servidor local y el gateway falso:

```bash
npm run fake-gateway -- --port 8787 &
LOCAL_DEV_MODE=1 DATABRICKS_HOST=http://127.0.0.1:8787 PGHOST=127.0.0.1 PGPORT=55432 \
  PGUSER=ai_prism PGPASSWORD=ai_prism PGDATABASE=ai_prism PGSSLMODE=disable node server/appkit.ts &
APP_URL=http://127.0.0.1:8000 SMOKE_SKIP_ARTIFACT=0 npm run smoke
```

### E2E y accesibilidad (`client/e2e/`)

El navegador ejecuta el **cliente compilado** (`client/dist`) detrás de
`client/e2e/fixture-server.mjs`. Ese servidor responde `/api/*` con fixtures grabadas
(`client/e2e/fixtures/api.json`), así que no hace falta backend, base de datos ni gateway.

```bash
npm run build:client
npx playwright install chromium
npm run test:e2e                         # flujos + vara de accesibilidad
E2E_STRICT=1 npm run test:e2e            # también falla ante cualquier violación serious/critical
```

- `flows.spec.mjs` cubre:
  - una respuesta en streaming (el shim de `fetch` alimenta `/api/chat` con eventos SSE reales);
  - un HTTP 500 al enviar;
  - Configuración y Slides Studio;
  - el historial en móvil;
  - ninguna petición sin fixture.
- `a11y.spec.mjs` ejecuta axe en bienvenida, chat, Configuración y Slides Studio, en tema
  oscuro y claro, a 1440 y 390 px (16 ejecuciones). También mide:
  - los objetivos táctiles de menos de 24 px;
  - los elementos interactivos sin nombre;
  - Lighthouse (accesibilidad) en bienvenida, chat e historial;
  - los estilos sueltos de `client/src` (`token-audit.mjs`).
- **Vara de regresión:** `client/e2e/baseline.json` guarda los números por sistema
  operativo. El job falla si sube cualquier conteo o baja una nota de Lighthouse. Cuando
  mejores alguno, graba la nueva vara con `E2E_UPDATE_BASELINE=1 npm run test:e2e` y haz
  commit de `baseline.json`.
- Informe: `client/e2e/.output/a11y-report.json` y `client/e2e/.output/report/`
  (en la CI, el artefacto `e2e-report`).

Cuando una pantalla empiece a llamar a un endpoint nuevo, falla la prueba de cobertura de
fixtures. Vuelve a grabarlas contra un servidor local con datos sembrados:

```bash
npm run local:up
npm run fake-gateway -- --port 8787 &
# servidor local con DATABRICKS_HOST=http://127.0.0.1:8787 y
# DATABRICKS_USER_EMAIL=e2e-user@example.com APP_OWNER_EMAIL=e2e-user@example.com
DATABRICKS_USER_EMAIL=e2e-user@example.com npm run local:seed
IDS=$(node client/e2e/record/seed-rich.mjs)
APP_URL=http://127.0.0.1:8000 IDS="$IDS" node client/e2e/record/record-fixtures.mjs
```

El grabador se niega a guardar fixtures que contengan tokens, hosts de workspace o
correos `@databricks.com`.

Ejecuta el QA antes de abrir un PR que toque la generación de decks, hojas de cálculo o
documentos. Para cambios de UI, ejecuta `npm run test:e2e`. Valida contra un workspace
real con `bundle deploy` cuando tenga sentido.

## Abrir un pull request

- Completa la [plantilla de PR](../../.github/pull_request_template.md).
- Describe **qué** y **por qué**, no solo el *cómo*.
- Indica cómo lo probaste (QA, desarrollo local, despliegue en un workspace).
- Los PR pequeños y enfocados se revisan más rápido.
- La [CI](../../.github/workflows/ci.yml) debe estar en verde, con al menos una aprobación
  antes del merge. Ejecuta:
  - `npm test` (sin omisiones inesperadas: una omisión cuyo motivo empieza con `[infra-skip:` es solo una advertencia; aislamiento 19/19, RLS 16/16) y `npm run qa`;
  - el build (`npm run bundle`, y después la prueba de arranque y la guarda de privacidad sobre lo que escribió);
  - el smoke contra el gateway falso;
  - `npm audit` (solo informe);
  - el job E2E + accesibilidad y el typecheck.
- El workflow [Lakebase branch](../../.github/workflows/lakebase-branch.yml) ejecuta las migraciones
  (up, down hasta 0, up) y las suites de aislamiento + RLS contra una branch efímera de Lakebase. Se
  omite con un aviso, y sigue en verde, cuando los secrets `LAKEBASE_CI_*` no existen (forks,
  repositorios sin service principal de CI). Consulta
  [operations.md](operations.md#ci-rama-efímera-de-lakebase).
- La CI también exige un fragmento en `docs/release/upcoming_changes/` (o una edición de un `docs/release/<versión>-notes.md`).
  Si el cambio no es relevante para quien usa o despliega la app (docs, chore, ajustes de
  CI), aplica la etiqueta `skip-changelog` al PR para omitir esta verificación.

## Reportar bugs y sugerir funcionalidades

Usa las plantillas de issue en `.github/ISSUE_TEMPLATE/`. Para bugs, incluye los pasos
para reproducirlos, el comportamiento esperado frente al obtenido y el entorno (cloud,
versión de la CLI, modelo).

## Seguridad

**No** abras issues públicos para vulnerabilidades. Sigue la
[política de seguridad](../../SECURITY.md).
