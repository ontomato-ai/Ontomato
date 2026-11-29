	6.2 save_table represents the name of the temporary table to store; it must start with `/`, the second character must be a letter, there is no requirement on the following characters, and the length must not exceed 64 characters. It takes effect when to_user is false, and when to_user is true this item is not needed,

	In DSL, a temporary table can only be referenced as an intermediate result within a single execution of the same DSL object. The step that produces the temporary table and the step that references the temporary table must be placed in the steps of the same DSL object and executed as a whole through one executeDsl call. It is strictly forbidden to first "save" a temporary table with one executeDsl call and then reference it in another DSL or another executeDsl call.

	An object that reads a temporary table in a later step takes no `conditions`. Filter the objects in the step that saves the table; the step that reads it outputs, groups, sorts and limits the table's fields but does not filter its rows. A condition on a temporary table object is rejected with the step that saves the table.

	Use the preceding save_table name as the later class, and refer to fields by the as aliases projected by the saving step.
