### Added

- **Base do histórico de versões dos artefatos (migração 0036, sem mudança visível ainda).** Apresentações,
  planilhas e documentos ganham as colunas `version_no`, `head_dirty`, `version_phase` e `superseded_by`, a tabela
  `artifact_versions` (cópias imutáveis, numeradas, de cada versão) e `share_versions` (as versões que um
  compartilhamento «só estas versões» lista). As versões são gravadas pelo próprio banco, por gatilhos na linha do
  artefato, então a política de UPDATE do artefato continua sendo o único portão de escrita; versões seladas não
  mudam, e só o gatilho insere. Linhas anteriores à migração ficam com `version_no = 0` (legado) e são seladas na
  primeira escrita versionada. Nenhuma rota, tela ou caminho de escrita usa isso ainda.
- **`server/artifactLease.ts`**: a concessão (lease) de edição por IA generalizada para decks, planilhas e documentos
  (`claimArtifact`, `setArtifactPhase`, `renewArtifactLease`, `releaseArtifact`, `withLeaseWrite`). Com a transação
  armada por `withLeaseWrite`, o banco recusa (`55006`) uma escrita de conteúdo sob uma concessão viva que não é do
  titular. `claimDeckTweak` e `releaseDeckTweak` (e os de planilha e documento) agora delegam a ele, com o mesmo
  contrato.
