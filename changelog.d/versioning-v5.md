### Added

- **Compartilhar versões de um artefato.** `POST /api/shares` de um deck, planilha ou documento aceita `access`:
  `edit` e `manage` (ao vivo, com o papel), `all_versions` (ao vivo, só leitura: vê todas as versões, as futuras também)
  e `versions` (uma cópia congelada que lista só as versões escolhidas em `versionNos`, de 1 a 20, só as já salvas).
  Quem recebe `versions` lê exatamente essas versões e nunca a versão atual: `GET /api/shares/:token/versions`,
  `…/versions/:n` e `…/versions/:n/export` (`.xlsx`, `.docx`, `.md`); o `.pptx` de um deck sai por
  `POST …/versions/:n/export` com as operações de pintura, com o mesmo guarda de quantidade de slides da API de versões.
  Versão não listada, a versão atual, e share inválido, expirado ou revogado dão o mesmo 404. Um artefato anterior ao
  histórico ganha a sua v1 na própria transação do share (com os mesmos 409 `<kind>_busy` e `<kind>_conflict`).
  «Fazer minha cópia» de um share de versões leva `versionNo` e cria um artefato novo (v1, origem `fork`).
- **Escolha de acesso no diálogo de compartilhar** (deck, planilha e documento): «Só estas versões» (com a lista de
  versões para marcar), «Pode ver todas as versões» e «Pode editar» (com «também pode gerenciar»), em pt, en e es.
  Quem recebe «Só estas versões» vê um seletor limitado às versões listadas, exporta e copia a versão aberta.
- Testes: isolamento 9-11 e o export de deck de uma versão não listada (`server/isolation.shareversions.test.js`),
  rotas (`tests/routes/shares.versions.test.mjs`) e lógica (`shareAccess.test.ts`, `shareLogic.test.ts`).

### Fixed

- **Compartilhar versões de um artefato anterior ao histórico não deixa mais uma escrita parcial.** Se o share é recusado
  depois de a v1 ter sido gravada (a linha de versão não apareceu), a transação é desfeita e o artefato volta a `version_no 0`,
  com o mesmo 400 `share_versions_invalid`. `shareAccessOf` agora devolve o mesmo que `aip_share_access()` para papel
  ausente ou nulo (`null`, sem assumir `view`). O rodapé do diálogo de compartilhar fica fixo ao rolar.
