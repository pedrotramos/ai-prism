### Fixed

- **Três testes instáveis da CI ficaram determinísticos (somente testes, sem mudança de produto).** O E2E do botão
  Configurações no celular aceita a medida subpixel (43,99999 px) do alvo de 44 px; o E2E do pino da barra lateral
  automática move o mouse até o botão em vez de `hover()` (a gaveta que ele abre cobria o próprio alvo); e o teste
  AC9 do agendador usa um `$now` em hora e meia, para que o próximo disparo horário nunca caia dentro da concessão
  de 2 min, em qualquer horário do relógio.
