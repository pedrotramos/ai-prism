### Fixed

- **Preferences**: the title "Padrões para novas conversas" appeared twice; only the one for the defaults section (h3) remains, and the heading order passes axe again. The image model default stays right below, with its own label.
- **Spreadsheet studio**: numbers, percentages, and the selection statistics (Sum, Average, Min, Max) now follow the interface language (en, pt, es) instead of always using the pt-BR format; "Sum: 208,2" becomes "Sum: 208.2" in an English interface. The exported .xlsx does not change.
- **Spreadsheet studio**: the footer note describes the downloaded file and now names the sheet exactly as it appears in it ("Instruções de Uso", in any interface language), using the same constant as the export.
- **Spreadsheet studio**: the Export button is disabled, with a tooltip explaining why (en, pt, es), while an accepted change is being saved; this way the downloaded file and the footer note always refer to the same sheet.
- **Spreadsheet studio**: Export is also disabled during "Tentar de novo" after a save failure (saving now marks the busy state in a single place, for the first Accept and for the retry).
