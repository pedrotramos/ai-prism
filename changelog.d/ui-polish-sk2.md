### Added

- **Skills do Unity Catalog, lado do usuário.** Em Configurações > Skills, cada usuário vê as skills que o administrador
  liberou e se tem acesso a elas no Unity Catalog (ok, sem acesso ou não verificado), e escolhe o modo de cada uma:
  **automática** (o roteador pode aplicá-la), **manual** (aparece em `/` e só roda quando você a escolhe; é o padrão de uma
  skill recém-liberada) ou **desativada**. No compositor, um seletor altera o modo só naquele chat. O acesso é verificado a
  cada uso com o token do próprio usuário (leitura do `SKILL.md` pela API de Arquivos; sem token ou sem resposta clara, a
  skill não entra), com cache de até 5 minutos, e o texto que vai ao modelo é sempre a cópia aprovada pelo administrador.
  Uma skill cujo `SKILL.md` traz `disable-model-invocation: true` nunca passa de manual. A resposta mostra qual skill do
  Unity Catalog foi aplicada e a versão aprovada (sha256), registrada na mensagem. Mesmo comportamento nas três rotas de
  turno (chat, continuar e regenerar). Migração `0028_uc_skill_prefs` (`user_skill_prefs`, `chat_sessions.skill_modes`,
  `chat_messages.uc_skills`).
