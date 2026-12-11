### Added

- **Agent Studio** (`#/agents/studio/:id`): the visual agent editor. Node palette (trigger, model, agent with
  tools, condition, join, approval, response and artifact), canvas with connections, and an inspector generated from
  the server's node catalog. Validation errors appear on the node itself, in red and with text. You can
  run the agent watching each step live (with working time and waiting time), answer the approval request,
  save the draft, publish versions and load an old version as a draft. If someone else saved
  first, the Studio offers "Recarregar e reaplicar", which brings in their version and puts your changes on top. The palette
  and the inspector work with the keyboard alone (including connecting nodes) and there is a guided tour, which can be skipped and
  redone with the "Tour" button. Text in Portuguese, English and Spanish; the Studio is loaded in its own chunk.
- "Criar agente" now asks for the name and opens the Studio for the new agent; the details panel of a Studio agent
  gains "Editar no Studio" for owners and editors.

### Deploy notes

- New frontend dependency: `@xyflow/react` (only in the Studio chunk; the main bundle does not grow).

### Changed

- **Saving in the Studio creates a version.** `PUT /api/studio-agents/:id/graph` now writes the next immutable record
  (v1, v2, …) by compare-and-set on `baseVersion` (the latest version the client has; `0` when there is none).
  Saving the same content as the latest version does not create another. `POST …/publish` now pins a version that already exists
  (`{ version }`, 404 if it does not exist) and does not create a version. `GET /api/studio-agents/:id` returns `latestVersion`. Owners
  and editors can run any saved version, including the latest, without publishing it; the Run tab says which version
  runs and, with unsaved changes, first saves them as the next version.
- In the Studio, when confirming a conflict (409), "Recarregar e reaplicar" merges field by field: your edit to one field does not
  undo another person's edit to a different field of the same node, and fields both of you changed keep your value and
  are listed.
- Leaving the Studio with unsaved changes (sidebar, "Voltar", browser back) asks first.
- Tools of the "Agente com ferramentas" node: Genie spaces, Vector Search indexes, MCP connections and Unity Catalog
  functions now have selectors with the person's own list; the Studio only offers the groups the node can
  run (Genie One, Genie, Vector Search, Unity Catalog and external MCP).
- The Studio's texts are loaded together with the Studio chunk, not in the main bundle.

### Fixed

- Deleting, in the sidebar, the chat that is open now asks first when the agent Studio has unsaved changes, and only
  deletes if the person chooses "Descartar e sair". When reapplying after a conflict (409), a node that both
  people moved to different places keeps your position and is added to the list of conflicting fields.
