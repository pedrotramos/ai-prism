### Added

- **Marcas de incerteza no servidor (bloco `uncertainty`).** Quando um valor da resposta é provisório, o modelo
  pode marcá-lo no texto (`[[?u1|0,2 p.p.]]`) e explicá-lo num bloco `uncertainty`. O servidor valida cada item:
  no máximo 3 por resposta, `id` `u1`…`u99`, rótulo (até 80 caracteres) e motivo (até 300) obrigatórios,
  confiança só `low` ou `medium` (valor confiante nunca é marcado), fontes só entre as da própria resposta
  (reescritas para os números exibidos) e a data de revisão só quando está entre hoje e 400 dias e aparece nas
  evidências do turno (resultado de ferramentas, anexos ou texto do usuário, em ISO, dd/mm e dia + mês em
  en/pt/es). Marca sem item válido vira texto simples; item sem marca aparece só como cartão. A política de
  citações ganha um parágrafo de ~100 tokens com as quatro condições, só em turnos de dados e desligado com
  `CITATIONS=off`.
- **Data de revisão e imagens anexadas.** O servidor só consegue conferir datas que estão em texto (sua mensagem,
  anexos de texto, incluindo as notas do apresentador de um .pptx, e resultados de ferramentas). Uma data que aparece
  apenas dentro de uma imagem anexada não conta como evidência: a marca de incerteza e o motivo continuam
  aparecendo, mas sem a linha "Revisar em". A leitura de imagens fica para a 2.1.
