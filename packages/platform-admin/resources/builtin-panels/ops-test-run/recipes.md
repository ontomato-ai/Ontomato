# Test Execution Panel Recipes

- **Configure a test run**: Call `fill_form` on member `runForm` to set execution parameters:
  - Common options: `/concurrency` (1–20), `/rounds` (1–50), `/caseTimeoutSeconds` (60–3600).
  - Case set mode: set `/mode` to `"caseset"` and `/caseSetId` to the target case set ID.
  - Temporary test mode: set `/mode` to `"temporary"`, `/question` (required), and optionally `/expectedAnswer`, `/judgment`, `/expectedLogic`, and `/repeatCount`.
  - Unsaved configuration edits persist across reloads through the platform local draft store (`persistDraft: true`) and clear once a run starts.
- **Start a test run**: Call `page_action` on member `startRun` (`autotestRun.start`) to submit `runForm` and start the batch. While a run is active, `runForm` is disabled until the run finishes or stops.
- **Inspect live progress and terminal output**: Call `observe_display` to inspect owner-computed progress metrics (`progressCard`) and streaming terminal output (`runTerminal`).
- **Stop an active test run**: Call `page_action` on member `stopRun` (`autotestRun.stop`) to request a graceful stop of the active run.
