package io.ontomato.dataengine.dao;

import static io.ontomato.dataengine.service.OntologyNeighborFacts.ID_PADDING;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.sql.ResultSet;
import java.sql.SQLException;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.support.SqlArrayValue;
import org.springframework.stereotype.Component;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;

import io.ontomato.dataengine.bean.workflow.Workflow;
import io.ontomato.dataengine.bean.workflow.GrantScope;
import io.ontomato.dataengine.service.UserDefinitionProvenance;
import io.ontomato.dataengine.bean.workflow.WorkflowDirectoryEntry;
import io.ontomato.dataengine.bean.workflow.WorkflowStep;
import io.ontomato.dataengine.service.OntologyNeighborFacts.Link;

import jakarta.annotation.PostConstruct;
import lombok.extern.slf4j.Slf4j;

/**
 * Stores workflows and the append-only record of when each version became effective.
 *
 * <p>A published revision is immutable: {@code workflow_version} holds the steps of each version, and
 * {@code workflow_event} records activation and deactivation without ever rewriting the earlier rows.
 * The {@code status} column on {@code workflow} is only a projection of the newest event, so a reader
 * that needs to know what was in force at a past time reads the events.</p>
 */
@Slf4j
@Component("workflowDao")
public class WorkflowDao {

	private static final String TABLE = "workflow";
	private static final String VERSION_TABLE = "workflow_version";
	private static final String EVENT_TABLE = "workflow_event";

	private static final String COLUMNS =
			"id, name, description, domain_id, status, version, steps, definition, run_class_name, run_contract, temporary, case_form_schema, create_timestamp, modify_timestamp, created_by, coauthor_ids";

	private static final String HAS_DRAFT = """
			(w.status = 'ACTIVE' AND ROW(w.name, w.description, w.steps, w.definition, w.run_class_name,
				w.run_contract, w.temporary, w.case_form_schema) IS DISTINCT FROM
				ROW(v.name, v.description, v.steps, v.definition, v.run_class_name,
					v.run_contract, v.temporary, v.case_form_schema)) AS has_draft
			""";

	private static final String REVISION_JOIN = """
			JOIN workflow_version v ON v.workflow_id = w.id AND v.domain_id = w.domain_id
				AND v.version = w.version
			""";

	private static final String EDITABLE = "SELECT w.*, " + HAS_DRAFT + " FROM workflow w LEFT " + REVISION_JOIN;

	// The default workflow directory reads the editable row, including edits to an active workflow.
	static final String EDITABLE_STEP_ACTIONS = """
			SELECT NULLIF(REGEXP_REPLACE(BTRIM(step.value ->> 'capability'), '^action:', ''), '') AS action_id,
			       step.position
			FROM jsonb_array_elements(
				(NULLIF(BTRIM(w.definition), '')::jsonb) -> 'nodes'
			) WITH ORDINALITY AS step(value, position)
			""";

	private static final String ACTIVE = """
			SELECT w.id, v.name, v.description, w.domain_id, w.status, w.version, v.steps, v.definition,
				v.run_class_name, v.run_contract, v.temporary, v.case_form_schema,
				w.create_timestamp, v.create_timestamp AS modify_timestamp, w.created_by, w.coauthor_ids,
			""" + HAS_DRAFT + " FROM workflow w " + REVISION_JOIN;

	@Autowired
	private JdbcTemplate jdbcTemplate;

	@PostConstruct
	public void initIndex() {
		jdbcTemplate.execute("CREATE TABLE IF NOT EXISTS " + TABLE + " ("
				+ "id VARCHAR(64) PRIMARY KEY, "
				+ "name VARCHAR(255), "
				+ "description TEXT, "
				+ "domain_id VARCHAR(64), "
				+ "status VARCHAR(32), "
				+ "version INTEGER, "
				+ "steps TEXT, "
				+ "definition TEXT, "
				+ "run_class_name VARCHAR(255), "
				+ "run_contract TEXT, "
				+ "temporary BOOLEAN, "
				+ "case_form_schema TEXT, "
				+ "create_timestamp BIGINT, "
				+ "created_by VARCHAR(64), "
				+ "coauthor_ids TEXT, "
				+ "modify_timestamp BIGINT"
				+ ")");
		jdbcTemplate.execute("ALTER TABLE " + TABLE + " ADD COLUMN IF NOT EXISTS created_by VARCHAR(64)");
		jdbcTemplate.execute("ALTER TABLE " + TABLE + " ADD COLUMN IF NOT EXISTS coauthor_ids TEXT");
		jdbcTemplate.execute("ALTER TABLE " + TABLE + " ADD COLUMN IF NOT EXISTS definition TEXT");
		jdbcTemplate.execute("ALTER TABLE " + TABLE + " ADD COLUMN IF NOT EXISTS run_contract TEXT");
		jdbcTemplate.execute("ALTER TABLE " + TABLE + " ADD COLUMN IF NOT EXISTS temporary BOOLEAN");
		jdbcTemplate.execute("ALTER TABLE " + TABLE + " ADD COLUMN IF NOT EXISTS case_form_schema TEXT");
		jdbcTemplate.execute("CREATE INDEX IF NOT EXISTS idx_" + TABLE + "_domain_id ON " + TABLE + "(domain_id)");

		// One row per published revision: the steps are frozen with the version they were published as.
		jdbcTemplate.execute("CREATE TABLE IF NOT EXISTS " + VERSION_TABLE + " ("
				+ "id VARCHAR(64) PRIMARY KEY, "
				+ "workflow_id VARCHAR(64), "
				+ "domain_id VARCHAR(64), "
				+ "version INTEGER, "
				+ "name VARCHAR(255), "
				+ "description TEXT, "
				+ "steps TEXT, "
				+ "definition TEXT, "
				+ "run_class_name VARCHAR(255), "
				+ "run_contract TEXT, "
				+ "temporary BOOLEAN, "
				+ "case_form_schema TEXT, "
				+ "create_timestamp BIGINT"
				+ ")");
		jdbcTemplate.execute("ALTER TABLE " + VERSION_TABLE + " ADD COLUMN IF NOT EXISTS run_contract TEXT");
		jdbcTemplate.execute("ALTER TABLE " + VERSION_TABLE + " ADD COLUMN IF NOT EXISTS definition TEXT");
		jdbcTemplate.execute("ALTER TABLE " + VERSION_TABLE + " ADD COLUMN IF NOT EXISTS temporary BOOLEAN");
		jdbcTemplate.execute("ALTER TABLE " + VERSION_TABLE + " ADD COLUMN IF NOT EXISTS case_form_schema TEXT");
		jdbcTemplate.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_" + VERSION_TABLE
				+ "_workflow_version ON " + VERSION_TABLE + "(workflow_id, version)");

		jdbcTemplate.execute("ALTER TABLE " + VERSION_TABLE + " ADD COLUMN IF NOT EXISTS name VARCHAR(255)");
		jdbcTemplate.execute("ALTER TABLE " + VERSION_TABLE + " ADD COLUMN IF NOT EXISTS description TEXT");
		// Before draft saves preserved activation, an ACTIVE definition still matched its frozen revision.
		jdbcTemplate.update("""
				UPDATE workflow_version v SET name = w.name, description = w.description
				FROM workflow w
				WHERE v.workflow_id = w.id AND v.domain_id = w.domain_id AND v.version = w.version
					AND v.name IS NULL AND w.status = 'ACTIVE'
				""");

		// Activation and deactivation are appended; nothing is ever updated in place.
		jdbcTemplate.execute("CREATE TABLE IF NOT EXISTS " + EVENT_TABLE + " ("
				+ "id VARCHAR(64) PRIMARY KEY, "
				+ "workflow_id VARCHAR(64), "
				+ "domain_id VARCHAR(64), "
				+ "version INTEGER, "
				+ "event VARCHAR(32), "
				+ "principal_id VARCHAR(64), "
				+ "create_timestamp BIGINT"
				+ ")");
		jdbcTemplate.execute("CREATE INDEX IF NOT EXISTS idx_" + EVENT_TABLE
				+ "_workflow ON " + EVENT_TABLE + "(workflow_id, create_timestamp)");
		log.info(">>>workflow table initialization complete");
	}

	public Workflow insertDraft(Workflow workflow) {
		if (workflow.getId() == null) workflow.setId(UUID.randomUUID().toString());
		long now = System.currentTimeMillis();
		int saved = jdbcTemplate.update(
				"INSERT INTO " + TABLE + " (" + COLUMNS + ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
						+ "ON CONFLICT (id) DO NOTHING",
				workflow.getId(), workflow.getName(), workflow.getDescription(), workflow.getDomainId(),
				Workflow.STATUS_DRAFT, 0, stepsJson(workflow), definitionJson(workflow), workflow.getRunClassName(),
				runContractJson(workflow), workflow.getTemporary(), caseFormSchemaJson(workflow),
				now, now, workflow.getCreatedBy(), JSON.toJSONString(workflow.getCoauthorIds()));
		if (saved == 0) throw new IllegalArgumentException("Workflow not found");
		return queryById(workflow.getId());
	}

	/** Update the definition of a workflow the service has locked and admitted for editing. */
	public Workflow updateDraft(Workflow workflow) {
		jdbcTemplate.update("""
				UPDATE workflow SET name = ?, description = ?, steps = ?, definition = ?, run_class_name = ?,
					run_contract = ?, temporary = ?, case_form_schema = ?, modify_timestamp = ?
				WHERE id = ? AND domain_id = ?
				""",
				workflow.getName(), workflow.getDescription(), stepsJson(workflow), definitionJson(workflow),
				workflow.getRunClassName(),
				runContractJson(workflow), workflow.getTemporary(), caseFormSchemaJson(workflow),
				System.currentTimeMillis(), workflow.getId(), workflow.getDomainId());
		return queryById(workflow.getId());
	}

	public void updateLifecycle(Workflow workflow) {
		jdbcTemplate.update("UPDATE " + TABLE + " SET status = ?, version = ? WHERE id = ?",
				workflow.getStatus(), workflow.getVersion(), workflow.getId());
	}

	private String stepsJson(Workflow workflow) {
		return JSON.toJSONString(workflow.getSteps() == null ? List.of() : workflow.getSteps());
	}

	private String definitionJson(Workflow workflow) {
		return workflow.getDefinition() == null ? null : JSON.toJSONString(workflow.getDefinition());
	}

	private String runContractJson(Workflow workflow) {
		return workflow.getRunContract() == null ? null : JSON.toJSONString(workflow.getRunContract());
	}

	private String caseFormSchemaJson(Workflow workflow) {
		return workflow.getCaseFormSchema() == null ? null : JSON.toJSONString(workflow.getCaseFormSchema());
	}

	/** The number the next published revision must take, derived from the frozen rows rather than the row. */
	public int nextVersion(String workflowId) {
		Integer next = jdbcTemplate.queryForObject(
				"SELECT COALESCE(MAX(version), 0) + 1 FROM " + VERSION_TABLE + " WHERE workflow_id = ?",
				Integer.class, workflowId);
		return next == null ? 1 : next;
	}

	/** Freeze the definition as the next revision while the service holds the workflow row lock. */
	public int publishVersion(Workflow workflow) {
		int version = nextVersion(workflow.getId());
		jdbcTemplate.update("""
				INSERT INTO workflow_version (id, workflow_id, domain_id, version, name, description,
					steps, definition, run_class_name, run_contract, temporary, case_form_schema, create_timestamp)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				""",
				UUID.randomUUID().toString(), workflow.getId(), workflow.getDomainId(), version,
				workflow.getName(), workflow.getDescription(), stepsJson(workflow), definitionJson(workflow),
				workflow.getRunClassName(),
				runContractJson(workflow), workflow.getTemporary(), caseFormSchemaJson(workflow),
				System.currentTimeMillis());
		return version;
	}

	public void appendEvent(Workflow workflow, String event, String principalId) {
		jdbcTemplate.update(
				"INSERT INTO " + EVENT_TABLE
						+ " (id, workflow_id, domain_id, version, event, principal_id, create_timestamp) "
						+ "VALUES (?, ?, ?, ?, ?, ?, ?)",
				UUID.randomUUID().toString(), workflow.getId(), workflow.getDomainId(),
				workflow.getVersion(), event, principalId, System.currentTimeMillis());
	}

	public Workflow queryById(String id) {
		return queryOne(EDITABLE + " WHERE w.id = ?", id);
	}

	public Workflow queryByIdForUpdate(String id, String domainId) {
		return queryOne(EDITABLE + " WHERE w.id = ? AND w.domain_id = ? FOR UPDATE OF w", id, domainId);
	}

	public Workflow queryActiveById(String id, String domainId) {
		return queryOne(ACTIVE + " WHERE w.id = ? AND w.domain_id = ? AND w.status = 'ACTIVE'", id, domainId);
	}

	private Workflow queryOne(String sql, Object... params) {
		List<Workflow> found = jdbcTemplate.query(sql, (rs, rowNum) -> map(rs), params);
		return found.isEmpty() ? null : found.getFirst();
	}

	public List<Workflow> queryList(String status, String domainId) {
		String selection = Workflow.STATUS_ACTIVE.equals(status) ? ACTIVE : EDITABLE;
		List<Object> params = new ArrayList<>();
		String sql = selection + domainStatusFilter(status, domainId, params) + " ORDER BY w.create_timestamp DESC";
		return jdbcTemplate.query(sql, (rs, rowNum) -> map(rs), params.toArray());
	}

	public List<UserDefinitionProvenance> provenanceCandidates(String domainId, Set<String> memberIds) {
		var ids = memberIds.toArray();
		return jdbcTemplate.query("""
				WITH candidates AS (
					SELECT id FROM workflow WHERE domain_id = ? AND BTRIM(created_by, ?) = ANY (?)
					UNION
					SELECT workflow_id FROM workflow_event
					WHERE domain_id = ? AND event = ? AND BTRIM(principal_id, ?) = ANY (?)
				)
				SELECT w.id, w.name, w.created_by, reviewer.principal_id
				FROM candidates c JOIN workflow w ON w.id = c.id
				LEFT JOIN LATERAL (
					SELECT principal_id FROM workflow_event
					WHERE workflow_id = w.id AND event = ?
					ORDER BY create_timestamp DESC LIMIT 1
				) reviewer ON TRUE
				WHERE w.domain_id = ? AND (BTRIM(w.created_by, ?) = ANY (?) OR BTRIM(reviewer.principal_id, ?) = ANY (?))
				ORDER BY w.create_timestamp DESC
				""", (row, index) -> new UserDefinitionProvenance(row.getString("id"), row.getString("name"),
					row.getString("created_by"), row.getString("principal_id")),
				domainId, ID_PADDING, new SqlArrayValue("varchar", ids),
				domainId, Workflow.EVENT_ACTIVATED, ID_PADDING, new SqlArrayValue("varchar", ids),
				Workflow.EVENT_ACTIVATED, domainId, ID_PADDING, new SqlArrayValue("varchar", ids),
				ID_PADDING, new SqlArrayValue("varchar", ids));
	}

	public List<WorkflowDirectoryEntry> directoryEntries(String domainId, Set<String> ids) {
		if (ids.isEmpty()) return List.of();
		return jdbcTemplate.query("""
				SELECT id, name, status, version FROM workflow WHERE domain_id = ? AND id = ANY (?)
				""", statement -> {
			statement.setString(1, domainId);
			statement.setArray(2, statement.getConnection().createArrayOf("varchar", ids.toArray()));
		}, (row, index) -> directoryEntry(row));
	}

	private static WorkflowDirectoryEntry directoryEntry(ResultSet row) throws SQLException {
		return new WorkflowDirectoryEntry(row.getString("id"), row.getString("name"),
				row.getString("status"), row.getObject("version", Integer.class));
	}

	public record StepActionLinks(List<Link> links, List<WorkflowDirectoryEntry> workflows) {}

	public StepActionLinks stepActionLinks(String domainId, String centerId, boolean fromWorkflow) {
		String steps = fromWorkflow
				? " LEFT JOIN LATERAL (" + EDITABLE_STEP_ACTIONS + ") ref ON TRUE WHERE w.domain_id = ? AND w.id = ?"
				: " CROSS JOIN LATERAL (" + EDITABLE_STEP_ACTIONS + ") ref WHERE w.domain_id = ? AND ref.action_id = ?";
		return jdbcTemplate.query("SELECT w.id, w.name, w.status, w.version, ref.action_id FROM workflow w" + steps
				+ " ORDER BY w.create_timestamp DESC, ref.position", rows -> {
			var links = new ArrayList<Link>();
			var directory = new LinkedHashMap<String, WorkflowDirectoryEntry>();
			while (rows.next()) {
				var workflow = directoryEntry(rows);
				directory.putIfAbsent(workflow.id(), workflow);
				String actionId = rows.getString("action_id");
				if (actionId != null) links.add(new Link(workflow.id(), actionId));
			}
			return new StepActionLinks(links, List.copyOf(directory.values()));
		}, domainId, centerId);
	}

	public long count(String id, String status, String domainId) {
		String from = " FROM workflow w " + (Workflow.STATUS_ACTIVE.equals(status) ? REVISION_JOIN : "");
		List<Object> params = new ArrayList<>();
		String sql = "SELECT COUNT(*)" + from + domainStatusFilter(status, domainId, params);
		if (id != null) {
			sql += " AND w.id = ?";
			params.add(id);
		}
		return jdbcTemplate.queryForObject(sql, Long.class, params.toArray());
	}

	private static String domainStatusFilter(String status, String domainId, List<Object> params) {
		params.add(domainId);
		if (status == null || status.isBlank()) return " WHERE w.domain_id = ?";
		params.add(status);
		return " WHERE w.domain_id = ? AND w.status = ?";
	}

    public record PendingRevision(io.ontomato.dataengine.bean.workflow.RunContract contract, List<WorkflowStep> steps, boolean sharedClass) {}

    /** Use the active frozen snapshot, not the editable definition. Past processes can still have rows in a shared class. */
    public PendingRevision pendingRevision(String domain, String id, int version) {
        var rows = jdbcTemplate.query("""
                SELECT v.run_contract, v.definition, EXISTS (
                    SELECT 1 FROM workflow_version other WHERE other.domain_id=v.domain_id
                    AND other.workflow_id<>v.workflow_id AND other.run_class_name=v.run_class_name) AS shared_class
                FROM workflow_version v JOIN workflow w ON w.id=v.workflow_id AND w.domain_id=v.domain_id AND w.version=v.version
                WHERE v.domain_id=? AND v.workflow_id=? AND v.version=? AND w.status='ACTIVE'
                """, (rs, n) -> new PendingRevision(JSON.parseObject(rs.getString("run_contract"),
                        io.ontomato.dataengine.bean.workflow.RunContract.class).normalized(),
                        parseDefinitionSteps(rs.getString("definition")),
                        rs.getBoolean("shared_class")), domain, id, version);
        return rows.isEmpty() ? null : rows.get(0);
    }

	public void delete(String id) {
		jdbcTemplate.update("DELETE FROM " + TABLE + " WHERE id = ?", id);
	}

	public void deleteVersionRows(String workflowId) {
		jdbcTemplate.update("DELETE FROM " + VERSION_TABLE + " WHERE workflow_id = ?", workflowId);
		jdbcTemplate.update("DELETE FROM " + EVENT_TABLE + " WHERE workflow_id = ?", workflowId);
	}

	/** Whether any editable workflow draft or published workflow version in this domain references the given action. */
	public boolean referencesAction(String domainId, String actionId) {
		if (domainId == null || actionId == null || actionId.isBlank()) return false;
		Boolean referenced = jdbcTemplate.queryForObject("""
				SELECT EXISTS (
					SELECT 1 FROM workflow w,
						LATERAL jsonb_array_elements(NULLIF(BTRIM(w.steps), '')::jsonb) AS step(value)
					WHERE w.domain_id = ? AND NULLIF(BTRIM(step.value ->> 'actionId'), '') = ?
					UNION ALL
					SELECT 1 FROM workflow_version v,
						LATERAL jsonb_array_elements(NULLIF(BTRIM(v.steps), '')::jsonb) AS step(value)
					WHERE v.domain_id = ? AND NULLIF(BTRIM(step.value ->> 'actionId'), '') = ?
				)
				""", Boolean.class, domainId, actionId, domainId, actionId);
		return Boolean.TRUE.equals(referenced);
	}

	/**
	 * The revisions currently in force in a domain, keyed by workflow id.
	 *
	 * <p>A grant names the workflow and the version that activated it; only a grant whose version is
	 * still the effective one conveys authority. Reading the whole set once keeps that decision to one
	 * query instead of one per grant, and a workflow that is no longer active is simply absent — which is
	 * what makes deactivation withdraw authority even for rows a revoke never removed.</p>
	 */
	public Map<String, Integer> activeVersions(String domainId) {
		Map<String, Integer> versions = new HashMap<>();
		jdbcTemplate.query(
				"SELECT id, version FROM " + TABLE + " WHERE domain_id = ? AND status = ?",
				rs -> {
					versions.put(rs.getString("id"), rs.getInt("version"));
				},
				domainId, Workflow.STATUS_ACTIVE);
		return versions;
	}

	/** The principal of the most recent row for this workflow and event, or null when there is none. */
	public String queryLastEventPrincipal(String workflowId, String event) {
		List<String> found = jdbcTemplate.query(
				"SELECT principal_id FROM " + EVENT_TABLE + " WHERE workflow_id = ? AND event = ? "
						+ "ORDER BY create_timestamp DESC LIMIT 1",
				(rs, rowNum) -> rs.getString("principal_id"), workflowId, event);
		return found.isEmpty() ? null : found.get(0);
	}

	private Workflow map(java.sql.ResultSet rs) throws java.sql.SQLException {
		Workflow workflow = new Workflow();
		workflow.setId(rs.getString("id"));
		workflow.setName(rs.getString("name"));
		workflow.setDescription(rs.getString("description"));
		workflow.setDomainId(rs.getString("domain_id"));
		workflow.setStatus(rs.getString("status"));
		workflow.setVersion(rs.getInt("version"));
		workflow.setHasDraft(rs.getBoolean("has_draft"));
		String definition = rs.getString("definition");
		JSONObject canonical = definition == null || definition.isBlank() ? null : JSON.parseObject(definition);
		workflow.setDefinition(canonical);
		workflow.setSteps(parseDefinitionSteps(canonical));
		workflow.setRunClassName(rs.getString("run_class_name"));
		String runContract = rs.getString("run_contract");
		workflow.setRunContract(
				runContract == null || runContract.isBlank()
						? null : JSON.parseObject(runContract, io.ontomato.dataengine.bean.workflow.RunContract.class));
		workflow.setTemporary(rs.getObject("temporary") == null ? null : rs.getBoolean("temporary"));
		String caseFormSchema = rs.getString("case_form_schema");
		workflow.setCaseFormSchema(caseFormSchema == null || caseFormSchema.isBlank()
				? null : JSON.parseObject(caseFormSchema));
		workflow.setCreateTimestamp(rs.getLong("create_timestamp"));
		workflow.setModifyTimestamp(rs.getLong("modify_timestamp"));
		workflow.setCreatedBy(rs.getString("created_by"));
		workflow.setCoauthorIds(JSON.parseArray(rs.getString("coauthor_ids"), String.class));
		return workflow;
	}

	static List<WorkflowStep> parseSteps(String json) {
		if (json == null || json.isBlank()) return List.of();
		JSONArray array = JSON.parseArray(json);
		List<WorkflowStep> steps = new ArrayList<>(array.size());
		for (Object value : array) steps.add(JSONObject.from(value).to(WorkflowStep.class));
		return steps;
	}

	static List<WorkflowStep> parseDefinitionSteps(String json) {
		return parseDefinitionSteps(json == null || json.isBlank() ? null : JSON.parseObject(json));
	}

	/** Internal read projection derived from the canonical v2 graph, never from legacy steps. */
	static List<WorkflowStep> parseDefinitionSteps(JSONObject definition) {
		if (definition == null) return List.of();
		JSONArray nodes = definition.getJSONArray("nodes");
		if (nodes == null) return List.of();
		List<WorkflowStep> steps = new ArrayList<>(nodes.size());
		int stepNo = 0;
		for (Object value : nodes) {
			JSONObject node = JSONObject.from(value);
			JSONObject authorization = node.getJSONObject("authorization");
			WorkflowStep step = new WorkflowStep();
			step.setStepNo(++stepNo);
			step.setName(node.getString("name"));
			step.setActionId(String.valueOf(node.getString("capability")).replaceFirst("^action:", ""));
			step.setActionType("human".equals(node.getString("performer"))
					? WorkflowStep.ACTION_TYPE_APPROVE : WorkflowStep.ACTION_TYPE_EXECUTE);
			step.setRoleCode(authorization == null ? null : authorization.getString("roleCode"));
			if (authorization != null && authorization.getString("scope") != null) {
				step.setScope(GrantScope.Kind.valueOf(authorization.getString("scope")));
			}
			steps.add(step);
		}
		return steps;
	}
}
