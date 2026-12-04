### Added

- **API de versões dos artefatos (sem tela ainda).** Para deck, planilha e documento:
  `GET /api/artifacts/:kind/:id/state` (fase da concessão e `retryAfterMs` só enquanto ela está viva; nunca o token),
  `GET …/versions` (mais nova primeiro, 50 por página, cursor por chave; uma linha legada lista uma v1 sintética),
  `GET …/versions/:n` (uma versão com conteúdo; é o que um cartão antigo do chat abre, só leitura) e
  `GET …/versions/:n/export` (a versão passa pelos mesmos exportadores: `.xlsx` de planilha, `.docx` ou `.md` de
  documento). O `.pptx` nativo de uma versão de deck sai por `POST …/versions/:n/export` com as operações de pintura que
  o cliente extrai dos slides, como o `export-html` faz com o deck atual; o número de slides enviados tem de ser o da
  versão (`400 export_slides_mismatch` se não for), o que também limita o trabalho do exportador.
- **«Salvar versão» e «Restaurar».** `POST …/versions` sela o rascunho (autosave não salvo) como a versão N+1, e
  `POST …/versions/:n/restore` grava a N+1 com o conteúdo da versão K, selando antes um rascunho pendente na mesma
  transação. Sempre no **mesmo artefato**: nenhuma das duas cria uma linha nova, e o histórico só cresce. A resposta
  traz `created` (`false` quando «Salvar versão» não tinha rascunho e nada foi gravado). Exigem o cabeçalho
  `If-Match` (428 sem ele; um `baseRevision` no corpo não vale, e um validador fraco `W/"9"` é recusado com 400), não tomam concessão e, se outra edição segura o artefato, respondem
  `409 <tipo>_busy {phase, retryAfterMs}` pelo mesmo helper das rotas de salvar; revisão velha dá `409 <tipo>_conflict`.
- **Erros sem conteúdo, em pt, en e es.** «Não existe» e «não é seu» são o mesmo 404; `404 version_not_found` cobre
  versão ausente, aberta, de outro artefato ou ilegível. A língua vem de `Accept-Language` (pt por padrão), e a falha
  de banco (500 `internal_error`) também traz `code` e `message` nas três línguas, sem detalhe.

### Changed

- `busyBody` aceita a língua e devolve a mensagem de `<tipo>_busy` também em en e es (pt continua o padrão).
