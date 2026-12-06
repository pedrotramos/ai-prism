### Fixed

- **O teste do `keepLease` deixa de ser intermitente na CI.** `server/artifactLease.test.ts` esperava 400 ms de
  relógio real por uma renovação que faz uma ida ao banco, e uma renovação ainda em voo no `stop()` podia gravar
  depois do reset do teste; sob carga, 3 de 50 execuções falhavam. O intervalo agora é um relógio simulado
  (um `tick` dispara exatamente uma renovação), as renovações são contadas e aguardadas, e o teste R8 também
  conta ticks em vez de dormir. Só o teste mudou: o `keepLease` não tinha defeito.
