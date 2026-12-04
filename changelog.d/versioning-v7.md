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
