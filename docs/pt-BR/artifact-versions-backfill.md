<!-- i18n: source=docs/artifact-versions-backfill.md source-hash=466a473a40d862f5375e79e8aaf1b9127f717ce3 status=current -->
# Backfill das versões de artefatos (operação)

[English](../artifact-versions-backfill.md) · **Português (Brasil)** · [Español](../es/artifact-versions-backfill.md)

Desde a 2.0, editar uma apresentação, planilha ou documento mantém uma só identidade e acrescenta uma versão numerada. Antes da 2.0,
uma edição pelo chat criava uma **cópia nova**, então um artefato revisado no chat deixava uma cadeia de duplicatas. O comando abaixo,
executado pelo dono do banco, liga essas cadeias e dá a cada artefato antigo a sua primeira versão. O app não depende dele para
funcionar (um artefato sem versão é selado como v1 pela primeira escrita versionada), mas, até ele rodar, as duplicatas antigas
continuam aparecendo nas listas.

## O que ele faz

- **Encontra as cadeias** em `chat_tool_calls`: o `deck_id`, `spreadsheet_id` ou `document_id` da chamada `update_*`, pareado com o id que a
  mesma resposta gravou no bloco do artefato. Só essa linhagem liga duas linhas. Dois artefatos com o mesmo título nunca são ligados.
- **Mantém a linha mais nova como identidade.** O conteúdo atual das linhas mais antigas é copiado para ela como v1..vk (origem
  `backfill`) e o conteúdo dela é a versão seguinte. As linhas antigas recebem `superseded_by`: saem das listas, os cartões delas no
  chat dizem «cópia antiga, abra a atual» e **nunca são mescladas nem apagadas**.
- **Dá um v1 a todo outro artefato sem versão**, com o conteúdo atual.
- **Nunca renumera.** Uma cadeia cuja linha mais nova já tem versões (criadas depois da atualização, ou seladas por um autosave) só é
  ligada, sem copiar nada para ela.
- **Nunca toca num artefato travado.** Uma cadeia com algum membro sob uma concessão (lease) de edição ativa é pulada e reportada; o mesmo
  vale para um artefato sem versão sob concessão. O comando não define nenhuma saída da trava. Rode de novo quando as edições terminarem.
- **Pula uma resposta que não consegue ler.** Se as chamadas de ferramenta de artefato e os blocos de artefato de uma resposta não
  casam um a um, essa resposta não liga nada e é contada.

Ele imprime só contagens. Nunca escreve o conteúdo nem o título de um artefato no terminal ou nos logs.

## Antes de rodar

1. A migração `0036_artifact_versions` está aplicada (`node scripts/migrate.mjs status`).
2. Faça um branch do Lakebase ou um backup se os dados importam: o comando grava linhas, embora `--undo` as restaure.
3. Rode como a identidade que faz o deploy, membro do papel dono, fora do horário de pico. Ele lê as linhas de todos os usuários, o que a
   segurança por linha nega ao papel do app, então se recusa a rodar como o service principal do app.
4. Ele mantém locks `ACCESS EXCLUSIVE` nas tabelas de artefatos, nas versões, em `chat_messages` e em `chat_tool_calls` até terminar: as
   requisições do app sobre chats esperam nesse meio-tempo. A simulação (dry run) pega os mesmos locks e desfaz tudo.

## Rodar

Simulação (o padrão): informa o que faria e não grava nada.

```bash
node scripts/migrate.mjs backfill-artifact-versions
```

Aplicar:

```bash
node scripts/migrate.mjs backfill-artifact-versions --apply
```

Desfazer:

```bash
node scripts/migrate.mjs backfill-artifact-versions --undo
```

Aplicar de novo é seguro: grava 0 linhas quando não há mais nada a fazer (`writes=0`).

## Lendo as contagens

| Contagem | Significado |
|---|---|
| `chains` | cadeias que ainda têm trabalho a fazer |
| `linkOnlyChains` | dessas, as cadeias cuja linha mais nova já tem versões: só são ligadas |
| `olderRowsToLink` | linhas antigas que recebem `superseded_by` |
| `headsToSeal` | artefatos que passam de «sem versão» ao primeiro número de versão |
| `versionsToWrite` | linhas de versão a inserir (o histórico das cadeias e as primeiras versões) |
| `skippedLeasedChains`, `skippedLeasedRows` | puladas porque há uma concessão de edição ativa; rode de novo depois |
| `skippedMessages` | respostas cujas chamadas de ferramenta e blocos de artefato não casam um a um |
| `droppedEdges` | ligações de linhagem cujo artefato não existe ou está em outro chat |
| `keptHeads` | só no `--undo`: artefatos mantidos (veja abaixo) |
| `writes` | linhas gravadas; sempre 0 numa simulação |

## Desfazer

`--undo` limpa `superseded_by`, apaga as versões `backfill` e devolve os artefatos que ele versionou ao estado sem versão, então o banco
volta ao que era antes do `--apply`. Ele **mantém** um artefato (`keptHeads`) que tem uma versão própria feita depois do apply, ou cuja
versão de backfill um compartilhamento lista, porque apagar isso deixaria um buraco na numeração ou no compartilhamento. A cadeia dele
continua ligada. O undo também pode rodar duas vezes com segurança.

## Se ele parar

Roda numa única transação: um erro ou um timeout de lock (10 s para obter os locks) deixa o banco como estava. Rode de novo quando o app estiver quieto.
