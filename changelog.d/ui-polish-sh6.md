### Added

- **Compartilhar conversas e artefatos como cópia (snapshot) pela interface.** Um botão "Compartilhar" no
  cabeçalho da conversa, nos cartões da aba Artefatos e nos estúdios de deck, planilha e documento abre o
  diálogo de compartilhamento: o modo cópia (padrão, sempre somente leitura, com um ícone que explica cópia
  versus ao vivo; "ao vivo" aparece desativado, "em breve"), a busca de pessoas e grupos, a validade (7, 30 ou
  90 dias) e a lista de fontes de dados que precisa ser confirmada antes de compartilhar. Numa conversa com
  mais de uma pessoa, o diálogo avisa que a cópia inclui quem enviou cada mensagem. O painel de gerenciamento
  lista os compartilhamentos, adiciona e remove pessoas, muda a validade e revoga (só o dono).
- **Abrir uma cópia recebida: `#/s/<token>`.** A visualização é somente leitura, mostra quem compartilhou e
  quando expira, e oferece "Fazer minha cópia". Qualquer falha (link inexistente, expirado, revogado ou de quem
  não é destinatário) mostra a mesma tela de "não está mais disponível".
- **Aba Artefatos: "Compartilhados comigo" e "Compartilhados por mim".** Cada cartão mostra o modo e o seu
  papel. Ao apagar um artefato, a confirmação conta as cópias de conversa compartilhadas que continuam com
  ele (`GET /api/artifacts/:kind/:id/chat-snapshots`).
- **Cartão de compartilhamento no painel de administração.** Lista os compartilhamentos ativos (só metadados:
  tipo, modo, quem criou, datas e número de pessoas, nunca título, link ou conteúdo) e permite revogar
  (`GET /api/admin/shares`, `DELETE /api/admin/shares/:id`, auditado como `share.revoke` com `by: admin`).
- **Quem criou uma conversa de projeto vê e revoga a cópia que um gerente do projeto fez dela**, e só isso
  (não muda validade nem pessoas).
- **Migração `0029_share_owner_admin` (DDL, sem dados).** Duas políticas para o criador da conversa, duas
  funções SECURITY DEFINER para o administrador (`aip_admin_list_shares`, `aip_admin_revoke_share`; não existe
  política de admin em `shares`) e o `aips_share_guard` mais estreito. A política de auditoria
  `aipa_share_audit_insert` ganha um único ramo: o criador da conversa registra só o próprio `share.revoke`
  da cópia do gerente, nenhuma outra ação `share.*`. Rollback: `node scripts/migrate.mjs down --to 28`
  desfaz só a 0029.

### Changed

- `GET /api/shares/preview` devolve `authorCount`; `GET /api/shares` marca com `sourceOwnerOnly` o
  compartilhamento feito por outra pessoa sobre uma conversa sua. `GET /api/artifacts` aceita os escopos
  `shared_with_me` e `shared_by_me`.
- Os códigos de erro dos compartilhamentos (`ephemeral_chat`, `copy_disabled`, `too_many_recipients`,
  `image_unavailable`, `scim_unavailable` com `Retry-After` e os demais) têm texto em pt-BR, en e es.
