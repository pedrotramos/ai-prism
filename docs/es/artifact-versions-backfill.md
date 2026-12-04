<!-- i18n: source=docs/artifact-versions-backfill.md source-hash=784119d0c2280c00201dc1cbc2b90176f2a120dc status=machine -->
# Backfill de las versiones de artefactos (operación)

[English](../artifact-versions-backfill.md) · [Português (Brasil)](../pt-BR/artifact-versions-backfill.md) · **Español**

> Esta traducción fue hecha con ayuda de IA y espera revisión nativa. En caso de duda, la [versión en inglés](../artifact-versions-backfill.md) es la referencia.

Desde la 2.0, editar una presentación, hoja de cálculo o documento mantiene una sola identidad y añade una versión numerada. Antes de la
2.0, una edición por el chat creaba una **copia nueva**, así que un artefacto revisado en el chat dejaba una cadena de duplicados. El
comando de abajo, ejecutado por el dueño de la base, une esas cadenas y da a cada artefacto antiguo su primera versión. La app no lo
necesita para funcionar (un artefacto sin versión se sella como v1 con su primera escritura versionada), pero hasta que se ejecute los
duplicados antiguos siguen apareciendo en las listas.

## Qué hace

- **Encuentra las cadenas** en `chat_tool_calls`: el `deck_id`, `spreadsheet_id` o `document_id` de la llamada `update_*`, emparejado con el id
  que la misma respuesta grabó en el bloque del artefacto. Solo ese linaje une dos filas. Dos artefactos con el mismo título nunca se unen.
- **Mantiene la fila más nueva como identidad.** El contenido actual de las filas más antiguas se copia en ella como v1..vk (origen
  `backfill`) y su propio contenido es la versión siguiente. Las filas antiguas reciben `superseded_by`: salen de las listas, sus tarjetas
  en el chat dicen «copia antigua, abre la actual» y **nunca se fusionan ni se borran**.
- **Da un v1 a todo otro artefacto sin versión**, con su contenido actual.
- **Nunca renumera.** Una cadena cuya fila más nueva ya tiene versiones (creadas tras la actualización, o selladas por un autoguardado)
  solo se une, sin copiar nada en ella.
- **Nunca toca un artefacto bloqueado.** Una cadena con algún miembro bajo una concesión (lease) de edición activa se omite y se informa; lo
  mismo vale para un artefacto sin versión bajo una concesión. El comando no define ninguna salida del bloqueo. Ejecútalo de nuevo cuando
  terminen las ediciones.
- **Nunca oculta una copia en uso.** Si una copia antigua de una cadena tiene versiones propias (alguien la guardó o editó tras la
  actualización), toda la cadena se omite y se informa como `skippedActiveChains`: el usuario aún trabaja en esa copia, así que déjalo
  para que él lo resuelva.
- **Deja en reposo toda cabeza que toca.** Una cabeza cuya concesión (lease) de edición expiró aún puede mostrar una fase «generating» o
  «reviewing» vieja. El comando la vuelve a `idle` en las cabezas que versiona (y, en `--undo`, en las que restaura), solo cuando no hay
  una concesión activa, y lo cuenta en `stalePhasesReset`. Nunca confirma una cabeza tocada en otra fase.
- **Mantiene el linaje verdadero.** Cada versión copiada registra la versión de la que se editó (`base_version_no`), así que una cadena
  que se ramificó (un origen editado dos veces) muestra los dos hijos basados en la misma versión.
- **Omite una respuesta que no puede leer.** Si las llamadas de herramienta de artefacto y los bloques de artefacto de una respuesta no
  se emparejan uno a uno, esa respuesta no une nada y se cuenta.

Imprime solo recuentos. Nunca escribe el contenido ni el título de un artefacto en la terminal ni en los logs.

## Antes de ejecutarlo

1. La migración `0036_artifact_versions` está aplicada (`node scripts/migrate.mjs status`).
2. Haz una rama de Lakebase o una copia de seguridad si los datos importan: el comando escribe filas, aunque `--undo` las restaura.
3. Ejecútalo como la identidad que hace el despliegue, miembro del rol dueño, fuera del horario pico. Lee las filas de todos los usuarios,
   lo que la seguridad por fila niega al rol de la app, así que se niega a ejecutarse como el service principal de la app.
4. Mantiene bloqueos `ACCESS EXCLUSIVE` en las tablas de artefactos, en sus versiones, en `chat_messages` y en `chat_tool_calls` hasta
   terminar: toda consulta de chat espera mientras tanto, lo que en la práctica pausa todos los chats. La simulación (dry run) toma los
   mismos bloqueos y lo deshace todo, y cada ejecución imprime `lockHeldMs`, cuánto tiempo se mantuvieron. **Ejecuta primero la
   simulación. Si mantuvo los bloqueos más de 30 segundos, detén la app para el `--apply`** (el procedimiento de mantenimiento de la
   documentación de despliegue) en lugar de confiar en el horario valle.

## Ejecutar

Simulación (el valor por defecto): informa lo que haría y no escribe nada.

```bash
node scripts/migrate.mjs backfill-artifact-versions
```

Aplicar:

```bash
node scripts/migrate.mjs backfill-artifact-versions --apply
```

Deshacer:

```bash
node scripts/migrate.mjs backfill-artifact-versions --undo
```

Aplicar otra vez es seguro: escribe 0 filas cuando no queda nada por hacer (`writes=0`).

## Leer los recuentos

| Recuento | Significado |
|---|---|
| `chains` | cadenas que aún tienen trabajo por hacer |
| `linkOnlyChains` | de esas, las cadenas cuya fila más nueva ya tiene versiones: solo se unen |
| `olderRowsToLink` | filas antiguas que reciben `superseded_by` |
| `headsToSeal` | artefactos que pasan de «sin versión» a su primer número de versión |
| `versionsToWrite` | filas de versión por insertar (el historial de las cadenas y las primeras versiones) |
| `skippedLeasedChains`, `skippedLeasedRows` | omitidas porque hay una concesión de edición activa; ejecútalo de nuevo más tarde |
| `skippedActiveChains` | cadenas omitidas porque una copia antigua tiene versiones propias |
| `stalePhasesReset` | cabezas cuya fase vieja no en reposo (sin concesión activa) se devolvió a `idle` |
| `skippedMessages` | respuestas cuyas llamadas de herramienta y bloques de artefacto no se emparejan uno a uno |
| `droppedEdges` | enlaces de linaje cuyo artefacto no existe o está en otro chat |
| `keptHeads` | solo en `--undo`: artefactos conservados (ver abajo) |
| `lockHeldMs` | milisegundos con los bloqueos mantenidos, en todo modo |
| `writes` | filas escritas; siempre 0 en una simulación |

## Deshacer

`--undo` limpia `superseded_by`, borra las versiones `backfill` y devuelve los artefactos que versionó al estado sin versión, así que la
base vuelve a como estaba antes de `--apply`. **Conserva** un artefacto (`keptHeads`) que tiene una versión propia hecha después del
apply, cuya versión de backfill lista un recurso compartido, o que se autoguardó después (la versión de backfill es entonces la única
copia de lo que el autoguardado reemplazó), porque borrarla perdería contenido o dejaría un hueco en su numeración o en el recurso
compartido. Su cadena sigue unida. Como `--apply`, omite un artefacto o cadena bajo una concesión de edición activa y lo informa. El undo también se puede ejecutar dos veces sin riesgo.

## Si se detiene

Corre en una sola transacción: un error, una cancelación, una conexión perdida o un timeout de bloqueo (10 s para obtener los bloqueos) deja la base como estaba. Mientras escribe, apaga los dos disparadores de versión de las tablas de artefactos dentro de esa transacción; antes de confirmar comprueba que los números de versión no tienen huecos, que cada última versión coincide con su fila, que toda cabeza tocada está en reposo, que los enlaces son coherentes y que exactamente esos seis disparadores están encendidos de nuevo, y lo deshace todo si una comprobación falla. Ejecútalo de nuevo cuando la app esté tranquila.
