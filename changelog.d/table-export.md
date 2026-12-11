### Added

- **Export chat tables to CSV and Excel.** Every rendered table (markdown, `table` block and pivot) has the
  "CSV" and "Excel (.xlsx)" buttons. The CSV follows RFC 4180 (UTF-8 with BOM, cells that a spreadsheet would execute as a
  formula get an apostrophe). In Excel, pt-BR/en numbers ("1.234,56", "R$ 1.234,56", "12,5%") become numeric cells
  (percentages with % format), ISO dates become dates and the rest stays as text. The file name comes from the
  table's or the chat's title, with a date suffix. ExcelJS is loaded on demand in the browser (separate chunk).
