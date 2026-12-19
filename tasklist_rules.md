# Tasklist Rules

`tasklist_rules.md` is the single source of truth for required tasklist structure, fixed columns, task status vocabulary, and `TaskID` format.
All taskexec path fields are scope-relative paths inside the resolved scope root (`taskexec/<resolved-scope>/`).

## Fixed Placement Rules

Within `taskexec/<resolved-scope>/`:
- active tasklists: top level (`tasklistMMDDhhmm.md`)
- archived tasklists: `docs/backuptask/tasklistMMDDhhmm.md`
- verification reports & design reviews: `docs/qa/`
- detail docs & raw sanitized assets: `details/`
- task logs: `tasklog/`
- issue index: `docs/issue_index.md`
- scope index: `tasklistall.md` (`Dir` values: `./` or `docs/backuptask/`)

Repository-level historical index `taskexec/INDEX.md` is maintained ONLY on `main` after `--no-ff` merge.

## Task Table Schema

| Status | TaskID | Project | Title | Description | Detail | Type | Priority | Role | Owner | Depends | module | Claim | Finish | Report | Git | Review | Score |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|

## Field & Status Vocabulary

- `TaskID`: `tMMDDhhmm.pXXX`
- `Role`: `architect` (single-point taskexec executor)
- `Status`: `todo`, `doing`, `blocked`, `partial`, `pending`, `done`, `cancelled`
- `Tasklist Status`: `active`, `archived`
- `Claim`: `startat:YYMMDDHHMMSS architect tasklog/architect_<taskid>.md`
- `Finish`: `finishat:YYMMDDHHMMSS`
- `Git`: final PASS 40-char full product SHA
- `Review`: `pass:no-refactor-needed`, `pass:minor-refactor-done`, or `partial:needs-followup`

Every task-related commit must include trailer: `Task: tasklistMMDDhhmm.<taskid>`.
