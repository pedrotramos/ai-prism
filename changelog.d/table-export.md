### Added

- **Exportar tabelas do chat para CSV e Excel.** Toda tabela renderizada (markdown, bloco `table` e pivô) tem os
  botões "CSV" e "Excel (.xlsx)". O CSV segue a RFC 4180 (UTF-8 com BOM, células que uma planilha executaria como
  fórmula levam apóstrofo). No Excel, números pt-BR/en ("1.234,56", "R$ 1.234,56", "12,5%") viram células numéricas
  (percentual com formato %), datas ISO viram datas e o resto fica como texto. O nome do arquivo vem do título da
  tabela ou do chat, com sufixo de data. O ExcelJS é carregado sob demanda no navegador (chunk separado).
