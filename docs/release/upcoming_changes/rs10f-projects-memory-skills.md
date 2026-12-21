### Changed

- **Projects, memory and skills live under `server/domains/`**: `projectContext` and the projects route become `server/domains/projects/`, `memory` and its route become `server/domains/memory/`, and `skills`, `ucSkills/`, `ucSecrets` and the skills routes become `server/domains/skills/`. Move only: no URL, route order or behavior changes. Local scripts that import these files by path need the new paths.
