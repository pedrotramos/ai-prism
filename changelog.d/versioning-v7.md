### Added

- **Comando do dono para ligar as duplicatas antigas de artefatos: `node scripts/migrate.mjs backfill-artifact-versions [--apply | --undo]`.**
  Antes da 2.0, uma edição pelo chat de uma apresentação, planilha ou documento criava uma cópia nova. O comando
  reconstrói essas cadeias a partir das chamadas `update_*` registradas (nunca por título), mantém a linha mais nova
  como identidade, copia o conteúdo das mais antigas como v1..vk (origem `backfill`) e marca as antigas com
  `superseded_by` (ligadas, nunca mescladas nem apagadas). Todo outro artefato sem versão ganha a v1 com o conteúdo atual.
  Por padrão é uma simulação que só informa contagens; `--apply` é idempotente (a segunda execução grava 0 linhas) e
  `--undo` restaura o estado anterior, mantendo o artefato que já ganhou versões próprias ou cuja versão um
  compartilhamento lista. Recusa-se sem os direitos do dono, pula (e informa) a cadeia que tem uma concessão de
  edição ativa, nunca renumera um artefato que já tem versões e não escreve conteúdo nem título em nenhum log.
  Procedimento em `docs/artifact-versions-backfill.md` (pt-BR, en e es).
  Também confere, antes de confirmar, que os números de versão não têm buracos, que cada última versão bate com a sua linha e
  que toda cabeça tocada está ociosa e que os seis gatilhos de versão voltaram a ficar ligados (senão desfaz tudo); pula a cadeia cuja cópia antiga já tem versões
  próprias; registra a linhagem verdadeira em `base_version_no`; o `--undo` mantém o artefato com autosave posterior e respeita
  as concessões; e toda execução informa `lockHeldMs` (se a simulação segurou os locks por mais de 30 s, pare o app para o `--apply`).
  Uma fase velha («generating» ou «reviewing», sem concessão ativa) nas cabeças que o comando versiona ou restaura volta para `idle` e é contada em `stalePhasesReset`.
