### Added

- **Preços de lista dos modelos vêm do AI Gateway.** Na aba Modelos das configurações, o botão "Buscar preços de lista"
  consulta as tarifas de lista do gateway (entrada e saída por 1M de tokens), mostra por modelo o preço atual contra o
  de lista e só grava quando a pessoa admin aplica a linha. Ao adicionar um modelo sem preço curado, os campos de custo
  já vêm preenchidos com o preço de lista, com a origem indicada (gateway ou manual). A busca é opcional: tenta o service
  principal do app e depois o token da pessoa admin; se o gateway recusar ou estiver fora do ar, a aba avisa e o
  preenchimento manual segue funcionando. A precedência passa a ser: preço do admin, tarifa do gateway, lista curada,
  tabela por família. Modelos de imagem e endpoints que não são `databricks-*` continuam manuais.
