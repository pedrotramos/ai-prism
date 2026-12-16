### Added

- **A 30-day renewal banner, a renewal confirmation, and honest copy about what a scheduled run cannot use** (`GrantBanner`, `SchedulesPage`, `ScheduleProposalCard`, `ScheduleRunNotice`): the authorization for schedules lasts 365 days from the moment it was given. In the last 30 days "Meus agendamentos" shows the date and says the schedules keep running until then; one click on [Renovar agora] opens the same self-closing window, restarts the 365 days, and the page confirms "Autorização renovada até {data}". The proposal card names, before "Agendar", the tools that only work with the app open (company data through Genie One, web search, image generation) and says the runs answer without them; a run's chat starts with a one-line notice for each tool that was withheld. pt, en and es; no job, notebook, workflow, workspace, token or OAuth word.

### Fixed

- **The first "Agendar" opens the authorization window even while the page is still reading the user's authorization**, and closes it again if she turns out to be authorized already. The proposal card now reads "Agendamento", "Pergunta:", "Frequência:", "Próxima execução:" and "Cada execução consome IA no seu nome." (plus "Usa busca na web." when the proposal's turn used web search); en and es follow.

- **A grant past its known end date now shows the expired/renew banner**, whatever state the server still reports: at or after `sessionExpiresAt` the page says the schedules are paused because the authorization expired and offers [Renovar].
