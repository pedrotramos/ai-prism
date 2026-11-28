### Adicionado

- **Núcleo das citações de fontes (C1, ainda sem efeito visível).** Novos módulos puros: `shared/citations`
  (leitura dos marcadores `[[S1]]` e `[[?u1|valor]]`, ignorando código, e as formas persistidas `{{cite:…}}` e
  `{{unc:…}}`) e `server/citations` (registro de fontes por turno com limites de 24 por turno e 10 por chamada,
  linha de fontes para o modelo, política de citação que só existe quando há fonte possível, resolução que descarta
  ids desconhecidos e remove marcadores canônicos forjados pelo modelo, e extração das tabelas de um SQL do Genie).
  Nada é ligado ao turno ainda; a variável `CITATIONS=off` já desliga a política.
