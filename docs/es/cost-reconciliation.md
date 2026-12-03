<!-- i18n: source=docs/cost-reconciliation.md source-hash=3d901aa81baee7876c57287a6cd1b98bf2fcba0d status=current -->
# Conciliación de costos: por qué difieren las cifras y qué cuenta cada una

[English](../cost-reconciliation.md) · [Português (Brasil)](../pt-BR/cost-reconciliation.md) · **Español**

AI Prism muestra costo en cuatro lugares. Tres leen la misma tabla (`usage_ledger`); el cuarto
lee las system tables de Databricks y es costo **facturado**, que llega con retraso. Esta página
dice qué cuenta cada uno, para poder conciliar los números. Los números de línea se refieren al
código al momento de escribirla.

## Las cuatro superficies

| Superficie | Fuente | Ventana | Precio | Formato |
|---|---|---|---|---|
| **Pie de la respuesta** (`~$0.03` bajo la respuesta) | `chat_messages.cost_usd`, escrito en el commit a partir de las filas `chat` del turno en el ledger (`server/turn.ts` `commitTurnAnswer`, `server/usage.ts:156` `turnAnswerCost`). Los mensajes anteriores (antes de la migración 0032) no tienen valor y usan una estimación del cliente: tokens × precio de lista (`client/src/components/Message.tsx:362`, `CostBadge.tsx:35`). | El propio mensaje, sin ventana | Precio del ledger: lectura de caché 0,1× y escritura 1,25× en Claude, lectura 0,1× en GPT, salida de Gemini/imagen = `total − prompt` (`usage.ts:220-251`). Congelado al momento de la llamada. | `fmtCost`: 2 decimales, `<$0.01` bajo un centavo (`CostBadge.tsx:25`) |
| **Barra lateral "Gastado en <mes>"** | `SELECT SUM(cost_usd) FROM usage_ledger WHERE user_email = $1 AND created_at >= <inicio del mes>` (`server/db.ts` `usageTotals`, llamado por `usage.ts:447` `getUsageSummary` ← `server/routes/models.ts:173` ← `CostMeter.tsx:38`) | Mes calendario de `USAGE_TIMEZONE` (por defecto UTC), desde el día 1 a las 00:00 sin límite superior (`usage.ts:290` `monthWindow`, `usage.ts:314`). Se reinicia el día 1. | Mismo precio del ledger | `fmtCost`, 2 decimales |
| **Diálogo `/cost`** (esta conversación) | Misma tabla, `WHERE session_id = $2`, agrupada por `kind` (`usageTotals`) | Toda la vida de la conversación (sin ventana de mes) | Igual | `fmtCost` |
| **Pestaña Costos** (admins) | `system.serving.endpoint_usage` ⨝ `system.billing.usage` × `system.billing.list_prices` para IA, más la infraestructura con tag (`server/costs.ts:118-160`) | El período elegido, en fechas UTC, hasta 366 días (`costs.ts:28`); el dato llega cerca de una hora después de la llamada | DBUs facturadas del endpoint a precio de lista × la parte de tokens de AI Prism en ese endpoint ese día | `formatUsd`: 2 decimales, 4 bajo un centavo (`costsData.ts:71`); sumas redondeadas a 4 decimales en SQL |

## Qué incluye el ledger

Cada llamada al gateway hecha por un usuario escribe una fila (`usage.ts:338` `recordUsage`), sea cual sea el `kind`:

- `chat`: las llamadas de modelo que producen respuestas (cada ronda de tools, las llamadas por slide de un deck). Son las **respuestas**.
- Overhead, todo en la barra lateral y en `/cost`, nada en el pie de una respuesta: `intent` e
  `intent_openjev` (enrutador de intención), `title`, `embedding` (búsqueda y memoria), `memory`,
  `media` (transcripción de audio/video), `image`, `tweak` (ediciones por IA en los estudios), `artifact`,
  `asset_label`, `genie_seed`, `web_search` (precio por llamada, sin tokens, `usage.ts:396`), `scheduled`.
- Filas sin conversación: un primer turno que falló antes de que existiera la conversación, y las filas
  de una conversación borrada después (`session_id` pasa a `NULL`, así borrar una conversación nunca devuelve el gasto del mes).
  Están en el mes, en ninguna conversación.
- No se registra: un turno cancelado por el usuario no deja fila (`usage.ts` `dropTurnUsage`).
- Las filas de un modelo sin precio tienen `cost_usd NULL`: cuentan como cero y encienden el aviso "sin precio".
- Las filas `estimated` aproximan los tokens por el largo del texto cuando el endpoint no los informó (aparece `≈`).

## Por qué no coincidían los números (causas raíz)

1. **El pie reprecificaba los tokens brutos a precio de lista** e ignoraba el descuento de caché; un
   turno con mucho caché (18k de 20k tokens de prompt en caché) aparecía unas 3,6× por encima del costo
   del ledger. Sumar los pies superaba la barra lateral. También perdía los tokens de salida de
   Gemini/imagen que el ledger cuenta. **Corregido**: el pie es la cifra del propio ledger (`chat_messages.cost_usd`).
2. **Los pies dejaban fuera el overhead** (títulos, enrutamiento, embeddings, búsqueda web…) que la
   barra lateral incluye. **Corregido nombrándolo**: el diálogo y el mes separan *Respuestas* y *Overhead*.
3. **Ventanas distintas**: los pies y `/cost` cubren toda la vida de la conversación; la barra lateral, solo el
   mes en curso. Sumar los pies de conversaciones antiguas siempre supera el mes. Es por diseño, ahora etiquetado ("en este mes calendario").
4. **Filas sin sesión y de conversaciones borradas** están en el mes, pero en ninguna conversación (`unattributedUsd`).
5. **La lista del diálogo omitía algunos kinds** (`artifact`, `web_search`, `memory`…), así que las líneas
   no cerraban con el total. **Corregido**: se lista cada kind, el resto como "Otros".
6. **La pestaña Costos es otra medición**: DBUs facturadas, con una hora o más de retraso, repartidas por
   la parte de tokens entre todos los llamadores del endpoint, e incluye infraestructura. Es normal que
   difiera del ledger; la pestaña ahora se llama "Facturado (system tables, con retraso)" y explica el motivo.

## La identidad que se cumple

Para un usuario, en el mismo mes y con el mismo redondeo:

- total del mes = Σ de las conversaciones de (respuestas + overhead) + sin conversación
- respuestas de una conversación = Σ pies de sus respuestas (+ el gasto de turnos fallidos)

`server/costCohesion.test.ts` siembra un ledger y comprueba ambas al centavo.

## Redondeo

Todo se guarda con 6 decimales (`NUMERIC(14,6)`) y se redondea **una sola vez, para mostrar**, a 2
decimales. Sumar a mano cifras mostradas puede diferir un centavo del total; los totales son sumas de los valores sin redondear.

## Zona horaria

El mes empieza a la medianoche local de `USAGE_TIMEZONE` (nombre IANA como `America/Sao_Paulo`, por
defecto UTC). La pestaña Costos usa fechas UTC. En el cambio de mes los dos pueden diferir hasta un día.
