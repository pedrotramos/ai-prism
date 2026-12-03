### Fixed

- **Dois testes E2E deixam de oscilar na CI**: o de estados da aba Artefatos (agora com a lista de projetos realmente vazia, em vez de depender de um único frame de lista vazia herdada) e o do switch de Python nas Ferramentas (o stub de `/api/tool-policy` agora guarda o estado, como o app relê a política depois de cada PUT). Sem mudança de produto, sem mudar asserções nem workers.
