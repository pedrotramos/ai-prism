### Added

- **Compartilhar com validade personalizada ou sem validade.** O diálogo de compartilhamento agora oferece
  os prazos prontos (7, 30 e 90 dias), um prazo personalizado em horas ou dias (até o máximo definido pelo
  administrador em `sharing.maxExpiryDays`) e «Nunca». A API aceita `expiresIn: { value, unit: 'hours' | 'days' } | null`
  (`null` = nunca expira) em `POST /api/shares` e `PATCH /api/shares/:token`, e continua aceitando `expiresInDays`.
  «Nunca» grava `expires_at` NULL (migração 0031: a coluna deixa de ser NOT NULL e as funções de validade tratam
  NULL como vigente); o administrador pode desligá-lo com `sharing.allowNeverExpire` (padrão: ligado). Um
  compartilhamento sem validade nunca é varrido pela retenção e aparece como «Nunca expira» na lista.

### Changed

- **Abas do diálogo de compartilhamento.** A aba selecionada ganha uma barra de destaque rente ao divisor (sem a
  curva que aparecia sob o texto), foco visível por teclado e navegação por setas, Home e End (padrão ARIA de
  abas), só com tokens do tema.
