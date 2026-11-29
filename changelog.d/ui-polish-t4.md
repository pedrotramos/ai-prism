### Added

- **Preços de lista dos modelos vêm do AI Gateway.** Na aba Modelos das configurações, o botão "Buscar preços de lista"
  consulta as tarifas de lista do gateway (entrada e saída por 1M de tokens), mostra por modelo o preço atual contra o
  de lista e só grava quando a pessoa admin aplica a linha. Ao adicionar um modelo sem preço curado, os campos de custo
  já vêm preenchidos com o preço de lista, com a origem indicada (gateway ou manual). A busca é opcional e só sugere: tenta o service principal do app e depois o token da pessoa admin, é tudo ou nada
  em caso de falha (erro de rede, tempo esgotado, 401/403, qualquer erro HTTP ou parte do lote falhando: nada é mostrado nem
  guardado), e uma resposta fora do formato esperado também conta como falha (validação estrita); só uma resposta bem formada pode omitir um modelo, que fica como "sem preço de lista" (manual) sem afetar os demais e não grava nada. Os preços cobrados no taxímetro só mudam
  quando a pessoa admin aplica uma linha (override persistido e auditado), então todas as instâncias precificam igual.
  Se o gateway recusar ou estiver fora do ar, a aba avisa e o preenchimento manual segue funcionando. Modelos de imagem
  e endpoints que não são `databricks-*` continuam manuais.
