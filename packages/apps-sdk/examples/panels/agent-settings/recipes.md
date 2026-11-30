# Agent settings: how this panel works

What a reader of the platform cannot work out from the panel itself. Its declaration and its projections say the rest,
and the platform describes those from their current definitions.

## What it covers

The domain's agents: choose one and change its definition, or create a new one. The definition is one form, the
definitions service's own: its name, description, whether it is on, its instructions, its model, its skills, who it runs
as, its data scope, its avatar and its external MCP tools. Deletion is outside this example.

## How an agent is chosen

The list is the domain's `platform:AgentDefinition` objects in the service's order. Choosing one writes it into
`selectedAgent` and the panel edits it (`mode` is `edit`); choosing it again lets go and the panel returns to the list.
The `newAgent` event clears the selection and sets `mode` to `create`: the form then holds the service's defaults for
a new agent, and saving creates it and selects it.

## One form, several groups

The model, the skills, who the agent runs as and the data scope are fields of the same form, drawn in their own groups:
choosing one changes the form, marks it unsaved and is saved or discarded with it. The model is the owner's cascade
choice: a model first, then one of its reasoning levels, closed on `model · level`. The service decides which
fields may change; who an agent runs as is read-only unless the identity service lets this reader change it, and the
field says why.

The data scope is chosen on the graph of ontology classes and their relationships: choosing a class adds or removes it,
the classes one relationship away are marked, and one action adds them all. Nothing chosen keeps the default scope.

## How a change gets here from an agent

An assistant beside this page opens the target agent (or sets `mode: "create"` for a new one) via `present`, fills
explicit fields in the mounted form via `fill_form` (marking changed fields and keeping the form unsaved), and submits
via `page_action` when requested (confirming in conversation by default).
