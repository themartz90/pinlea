# CP01 experiments

These packages are isolated feasibility spikes. They are not supported application modules and do not share a production workspace yet.

- [Editor harness](editor/README.md): restricted Tiptap editing, Markdown corpus, source recovery, paste, composition, and undo/redo checks.
- [Sync harness](sync/README.md): real PostgreSQL transaction, receipt, ordered event, bootstrap, epoch, and two-client replay checks.

Each directory has its own exact dependency lockfile and commands. CP02 will establish the application workspace and select the production runtime versions.
