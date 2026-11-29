# Model usage

- Use `usageForm` to select the domain default chat model, domain embedding model, and model and reasoning overrides for system background tasks and ontology service agents. A row with no reasoning override follows the domain reasoning level when it also follows the domain chat model. Choose Default (omit) to explicitly omit reasoning parameters. Saving default changes asks for confirmation and triggers a vector rebuild when the embedding model changes.
- Check `vectorStatus` for the current vector rebuild state and use `rebuildVectors` / `pauseVectorRebuild` to start, resume, or pause indexing.
- Open `/settings/model-config/providers` to manage model providers and models.
