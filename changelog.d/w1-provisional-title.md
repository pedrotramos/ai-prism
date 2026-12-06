### Added

- **Uma conversa nova aparece na barra lateral assim que a primeira mensagem é enviada.** A conversa é criada
  com um título provisório (os primeiros ~40 caracteres do prompt, cortados no fim de uma palavra, ou os nomes
  dos anexos quando não há texto) e o evento `meta` o entrega ao cliente antes do primeiro token. O título da
  IA renomeia a mesma entrada no lugar; se a geração falhar, o título provisório (já gravado) permanece.
  Conversas temporárias não mudam.
