package io.ontomato.dataengine.migration;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.test.PostgresTestDatabase;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.support.TransactionTemplate;

class ActionTargetScopeMigrationPostgresTest extends PostgresTestDatabase {
    private static final String MIGRATION_ID = "20261111-scope-1-definitions";

    @Test
    void addsNullableTargetAndRecordsMigrationOnV419Schema() {
        jdbc.execute("CREATE TABLE action (id text PRIMARY KEY, domain_id text)");
        jdbc.update("INSERT INTO action (id, domain_id) VALUES ('a1', 'd1')");

        runMigration();

        assertNull(jdbc.queryForObject("SELECT target FROM action WHERE id = 'a1'", String.class));
        assertEquals(1, appliedCount());
    }

    @Test
    void convertsExistingWorkflowAndVersionStepsOnV5Schema() {
        createV5Tables();
        jdbc.update("INSERT INTO action (id, domain_id, submission_criteria) VALUES ('a1', 'd1', '{}')");
        jdbc.update("""
                INSERT INTO action_drafts (id, domain_id, action, expires_at)
                VALUES ('draft1', 'd1', '{"submissionCriteria":{"conditions":[]}}', now() + interval '1 hour')
                """);
        jdbc.update("INSERT INTO workflow VALUES ('w1', 'd1', 1, ?)", "[{\"stepNo\":1,\"assignRule\":\"dept_role\"}]");
        jdbc.update("INSERT INTO workflow_version VALUES ('v1', 'd1', 1, ?)", "[{\"stepNo\":1,\"assignRule\":\"global_role\"}]");

        runMigration();

        assertEquals(JSONObject.of("stepNo", 1, "scope", "self_organization"), firstStep("workflow"));
        assertEquals(JSONObject.of("stepNo", 1, "scope", "all"), firstStep("workflow_version"));
        assertEquals(1, appliedCount());
    }

    @Test
    void rejectsUnresolvedAssignmentWithoutRecordingMigration() {
        createV5Tables();
        jdbc.update("INSERT INTO workflow VALUES ('w1', 'd1', 1, ?)", "[{\"stepNo\":1,\"assignRule\":\"unknown\"}]");

        var error = assertThrows(IllegalStateException.class, this::runMigration);

        assertTrue(error.getMessage().contains("unresolved assignRule unknown"));
        assertEquals(0, appliedCount());
        assertEquals(JSONObject.of("stepNo", 1, "assignRule", "unknown"), firstStep("workflow"));
    }

    private void createV5Tables() {
        jdbc.execute("""
                CREATE TABLE action (id text PRIMARY KEY, domain_id text, submission_criteria text, target text);
                CREATE TABLE action_drafts (
                    id text PRIMARY KEY, domain_id text, action jsonb, consumed_at timestamptz, expires_at timestamptz
                );
                CREATE TABLE workflow (id text PRIMARY KEY, domain_id text, version integer, steps text);
                CREATE TABLE workflow_version (id text PRIMARY KEY, domain_id text, version integer, steps text);
                """);
    }

    private JSONObject firstStep(String table) {
        return JSON.parseArray(jdbc.queryForObject("SELECT steps FROM " + table, String.class)).getJSONObject(0);
    }

    private void runMigration() {
        var runner = wire(new DataEngineMigrationRunner());
        ReflectionTestUtils.setField(runner, "transactions",
                new TransactionTemplate(new DataSourceTransactionManager(dataSource)));
        runner.runSelected(List.of(new DataEngineMigrationRunner.Selection(
                MIGRATION_ID, () -> new ActionTargetScopeMigration(jdbc))));
    }

    private int appliedCount() {
        return jdbc.queryForObject("SELECT count(*) FROM data_engine_migration WHERE id = ?", Integer.class, MIGRATION_ID);
    }
}
