### Added

- **Geometria dos mapas, offline e no próprio app.** Países (Natural Earth 1:110m, domínio público), os 27 estados e os
  5.570 municípios (IBGE, CC BY 4.0) são simplificados e projetados na hora de gerar (`node scripts/geo/build-geo.mjs`) e
  ficam versionados em `shared/geo/data` (arquivos com hash no nome, `manifest.json` e `NOTICE` com licença e atribuição
  «Fonte: IBGE»). O mundo usa Equal Earth e o Brasil usa uma cônica de áreas iguais, então a área colorida de um mapa
  coroplético continua honesta. Reexecutar o script com as mesmas fontes gera os mesmos bytes.
- **`GET /api/geo/:file`** serve esses arquivos no mesmo domínio (sem tiles nem CDN): só nomes listados no manifesto
  respondem, tudo o mais é 404; os arquivos com hash saem com `Cache-Control: public, immutable`.

### Deploy notes

- Sem migração. `d3-geo` (ISC) entra como dependência de execução e `mapshaper` como devDependency (só a geração). O
  `package-lock.json` foi reescrito para apontar para `registry.npmjs.org` (os hashes `integrity` não mudaram).

### Security

- **`GET /api/geo/:file` não segue links simbólicos nem sai da pasta de dados.** Um nome listado no manifesto que seja um
  link simbólico, que resolva para fora de `shared/geo/data` ou que não seja um arquivo comum responde 404, e o tamanho é
  conferido antes de ler qualquer byte (teto de 2 MiB por arquivo; no máximo 8 MiB em memória, descartando o menos usado).
