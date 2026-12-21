<!-- i18n: source=docs/cost-reconciliation.md source-hash=813698173bb7d50729b2b5bb0be0d8ee4aadf492 status=current -->
# Conciliación de costos: por qué difieren las cifras y qué cuenta cada una

[English](../cost-reconciliation.md) · [Português (Brasil)](../pt-BR/cost-reconciliation.md) · **Español**

AI Prism muestra costo en cuatro lugares. Tres leen la misma tabla (`usage_ledger`); el cuarto
lee las system tables de Databricks y es costo **facturado**, que llega con retraso. Esta página
dice qué cuenta cada uno, para poder conciliar los números. Los números de línea se refieren al
código al momento de escribirla.

## Las cuatro superficies

| Superficie | Fuente | Ventana | Precio | Formato |
|---|---|---|---|---|
| **Pie de la respuesta** (`~$0.03` bajo la respuesta) | `chat_messages.cost_usd`, escrito en el commit a partir de las filas `chat` del turno en el ledger (`server/domains/chat/turn.ts:1562` `costUsd: turnAnswerCost(req.usageScope)`, guardado por `server/ownerScopedWrites.ts:404`, leído de vuelta en `server/db.ts:735` y `:797`). Los mensajes anteriores (antes de la migración 0032) no tienen valor y usan una estimación del cliente (`client/src/components/Message.tsx:362`, `client/src/components/CostBadge.tsx:35-43` `estimateCost`): `prompt_tokens × in + salida × out` a precio de lista por 1M de tokens, sin descuento de caché y sin los conteos de caché ni de total, porque el mensaje guarda solo `prompt_tokens` y `completion_tokens`. | El propio mensaje. El costo de una respuesta no cambia con el calendario. | Precio del ledger (`server/usage.ts:246-251` `costOf`): los tokens en caché forman parte de `prompt_tokens` y solo esa parte recibe descuento, con las tasas de la familia (`:222-224` `cacheRates`): Claude lee a 0,1× y escribe a 1,25×, GPT lee a 0,1× y escribe a 1×, cualquier otra familia paga precio completo. Salida cobrada = `max(completion_tokens + image_output_tokens, total_tokens − prompt_tokens)`, con el segundo término solo cuando `total_tokens` es distinto de cero (`:235-237` `normalizeUsage`), porque los tokens de razonamiento y de imagen de Gemini llegan fuera de `completion_tokens`. Congelado al momento de la llamada. | `fmtCost`: `toFixed(2)`, `<$0.01` bajo un centavo (`CostBadge.tsx:25-28`) |
| **Barra lateral "Gastado en <mes>"** | `SELECT SUM(cost_usd) … FROM usage_ledger WHERE user_email = $1 AND created_at >= $2` (`server/db.ts:1810-1818`, llamado por `server/usage.ts:447` `getUsageSummary` ← `server/routes/models.ts:173` ← `client/src/components/CostMeter.tsx:38`) | Mes calendario de `USAGE_TIMEZONE` (por defecto UTC), desde el día 1 a las 00:00 sin límite superior (`usage.ts:290` `monthWindow`, `usage.ts:314` `usageTimeZone`). Se reinicia el día 1. | Mismo precio del ledger | `fmtCost` (2 decimales) |
| **Diálogo `/cost`, "Este mes"** (esta conversación) | La misma tabla y el mismo `$2`/`since`: `SUM(cost_usd) FILTER (WHERE created_at >= $3)` por conversación (`server/db.ts:1821-1828`, `month_usd` en la línea 1823) | **La misma ventana y la misma zona horaria de la barra lateral** | Igual | `fmtCost` |
| **Diálogo `/cost`, "Total del chat"** (esta conversación) | La misma consulta sin la ventana: `WHERE user_email = $1 AND session_id = $2 GROUP BY kind` (`server/db.ts:1822-1826`), y sus líneas de Respuestas/Overhead/por tipo | Toda la vida de la conversación | Igual | `fmtCost` |
| **Pestaña Costos** (admins) | `system.serving.endpoint_usage` ⨝ `system.billing.usage` × `system.billing.list_prices` para IA, más la infraestructura con tag (`server/domains/costs/costs.ts:118-160`, `GET /api/costs` en `server/domains/costs/routes/costs.ts:61`) | El período elegido, en fechas UTC, hasta 366 días (`server/domains/costs/costs.ts:28`); el dato llega cerca de una hora después de la llamada | DBUs facturadas del endpoint a precio de lista × (tokens de entrada + salida de AI Prism ÷ todos los tokens de entrada + salida del endpoint ese día, de cualquier llamador) (`server/domains/costs/costs.ts:124`, `:138`, `:164-165`) | `formatUsd`: 2 decimales, 4 bajo un centavo (`client/src/components/costs/costsData.ts:71-79`); sumas redondeadas a 4 decimales en SQL (`costs.ts:216`, `:235`) |

## Qué incluye el ledger

Cada llamada al gateway hecha por un usuario escribe una fila (`server/usage.ts:338` `recordUsage`), sea cual sea el `kind`:

- `chat`: las llamadas de modelo que producen respuestas (cada ronda de tools, las llamadas por slide de un deck). Son las **respuestas**.
- Overhead, todo en la barra lateral y en `/cost`, nada en el pie de una respuesta: `intent` e
  `intent_openjev` (enrutador de intención), `title`, `embedding` (búsqueda y memoria), `memory`,
  `media` (transcripción de audio/video), `image`, `tweak` (ediciones por IA en los estudios), `artifact`,
  `asset_label`, `genie_seed`, `web_search` (precio por llamada, sin tokens, `usage.ts:396`), `scheduled`.
- Filas sin conversación: un primer turno que falló antes de que existiera la conversación, y las filas
  de una conversación borrada después (`session_id` pasa a `NULL`, así borrar una conversación nunca devuelve el gasto del mes).
  Están en el mes, en ninguna conversación (`unattributedUsd`, `db.ts:1815`).
- No se registra: un turno cancelado por el usuario no deja fila (`usage.ts:145` `dropTurnUsage`).
- Las filas de un modelo sin precio tienen `cost_usd NULL`: cuentan como cero y encienden el aviso "sin precio".
- Las filas `estimated` aproximan los tokens por el largo del texto cuando el endpoint no los informó (aparece `≈`).

## Por qué no coincidían los números (causas raíz)

1. **El pie reprecificaba los tokens brutos a precio de lista** e ignoraba el descuento de caché; un
   turno con mucho caché (18k de 20k tokens de prompt en caché) aparecía unas 3,6× por encima del costo
   del ledger. Sumar los pies superaba la barra lateral. También perdía los tokens de salida de
   Gemini/imagen que el ledger cuenta. **Corregido**: el pie es la cifra del propio ledger (`chat_messages.cost_usd`).
2. **Los pies dejaban fuera el overhead** (títulos, enrutamiento, embeddings, búsqueda web…) que la
   barra lateral incluye. **Corregido nombrándolo**: el diálogo y el mes separan *Respuestas* y *Overhead*.
3. **Ventanas distintas**: el total de una conversación cubre toda su vida; la barra lateral, solo el
   mes en curso. Sumar los totales de conversaciones antiguas siempre supera el mes. **Corregido
   mostrando ambos, etiquetados**: el diálogo `/cost` muestra **Este mes** (el gasto de la conversación
   dentro de la ventana y la zona horaria de la barra lateral) y **Total del chat** (toda su vida). Los
   pies por respuesta no tienen ventana: una respuesta cuesta lo que costó.
4. **Filas sin sesión y de conversaciones borradas** están en el mes, pero en ninguna conversación (`unattributedUsd`).
5. **La lista del diálogo omitía algunos kinds** (`artifact`, `web_search`, `memory`…), así que las líneas
   no cerraban con el total. **Corregido**: se lista cada kind, el resto como "Otros".
6. **La pestaña Costos es otra medición**: DBUs facturadas, con una hora o más de retraso, repartidas por
   la parte de tokens entre todos los llamadores del endpoint, e incluye infraestructura. Es normal que
   difiera del ledger; la pestaña ahora se llama "Facturado (system tables, con retraso)" y explica el motivo.

## Las identidades que se cumplen

Para un usuario, con la misma ventana, la misma zona horaria y el mismo redondeo:

- el total de la barra lateral = Σ de las conversaciones del usuario de **Este mes** + el gasto sin conversación del mes;
- el **Total del chat** de una conversación = sus Respuestas + su Overhead = la suma de sus líneas por tipo;
- Σ de los pies de una conversación = sus Respuestas en el **Total del chat** (toda variante regenerada también se cobró).

**No se espera que el Total del chat iguale el mes**: incluye los meses anteriores de la conversación.
Por eso el diálogo muestra ambos. `server/costCohesion.test.ts` ejecuta turnos reales en `/api/chat`,
`/continue` y `/regenerate`, luego escribe filas cruzando el cambio de mes y comprueba las tres, al centavo.

## Precisión y redondeo

- **Guardado**: seis decimales. `usage_ledger.cost_usd` es `NUMERIC(14,6)`
  (`server/migrations/0001_baseline.up.sql:435`), `chat_messages.cost_usd` es `NUMERIC(14,6)`
  (`server/migrations/0032_message_cost.up.sql:9`), y el costo del turno se redondea a seis decimales
  una sola vez antes de guardarse (`server/usage.ts:159`).
- **Sumado**: en Postgres como `float8` (`server/db.ts:1811`, `:1814`, `:1815`, `:1822`, `:1823`),
  nunca a partir de valores redondeados.
- **Mostrado**: redondeado **una sola vez**, en el borde, a 2 decimales (`fmtCost`, `CostBadge.tsx:25-28`; el
  `money` del diálogo, `CostDialog.tsx:14`), con `<$0.01` bajo un centavo. La pestaña Costos usa `formatUsd`
  (2 decimales, 4 bajo un centavo, `costsData.ts:71-79`).
- Sumar a mano cifras mostradas puede diferir un centavo del total; los totales son sumas de los valores sin redondear.

## Zona horaria

El mes empieza a la medianoche local de `USAGE_TIMEZONE` (nombre IANA como `America/Sao_Paulo`, por
defecto UTC). La barra lateral y el **Este mes** del diálogo usan el mismo `since` (`usage.ts:456-457`),
así que siempre coinciden. La pestaña Costos usa fechas UTC; en el cambio de mes puede diferir de ellos hasta un día.
