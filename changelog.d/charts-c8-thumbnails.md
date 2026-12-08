### Added

- **Miniaturas de pré-visualização dos artefatos**: os cards da aba Artefatos, os cards de planilha e
  documento no chat e cada linha do painel de versões mostram a miniatura 16:9 do artefato
  (`ArtifactThumbnail`, `<img>` preguiçoso vindo de `thumbnailUrl`). Sem URL (`ARTIFACT_THUMBNAILS=off`),
  em erro ou em 204, o card mantém o ícone do tipo, sem deslocar o layout. Nenhuma tela de admin as exibe.
