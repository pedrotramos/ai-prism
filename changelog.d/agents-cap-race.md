### Fixed

- **O limite de 25 agentes do Studio por dono vale também com criações simultâneas.** Criar e duplicar um agente
  contam e inserem sob um lock transacional por dono, então duas requisições no limite não passam de 25 (antes
  chegavam a 26).
