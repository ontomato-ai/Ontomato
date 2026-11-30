package io.ontomato.dataengine.service;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONWriter.Feature;
import jakarta.annotation.PostConstruct;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import java.util.concurrent.CopyOnWriteArrayList;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

/** Captures Java-derived query lineage across Python execution and query callback nodes. */
@Component
public class ExecutedQueryTracker {
  public record ExecutedQuery(JSONObject dsl, JSONObject sourceAnalysis) {}

  private final ConcurrentMap<String, CopyOnWriteArrayList<ExecutedQuery>> active = new ConcurrentHashMap<>();
  @Autowired(required = false) private JdbcTemplate jdbc;

  @PostConstruct
  void initialize() {
    if (jdbc == null) return;
    jdbc.execute("""
        CREATE TABLE IF NOT EXISTS executed_query_lineage (
          run_id text NOT NULL,
          seq bigserial PRIMARY KEY,
          dsl jsonb,
          source_analysis jsonb NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now()
        )
        """);
    jdbc.execute("CREATE INDEX IF NOT EXISTS executed_query_lineage_run_idx ON executed_query_lineage(run_id)");
  }

  public void begin(String executionId) {
    if (executionId == null || executionId.isBlank()) return;
    if (jdbc == null) active.put(executionId, new CopyOnWriteArrayList<>());
    else removeStale();
  }

  public void record(String executionId, JSONObject dsl, JSONObject sourceAnalysis) {
    if (executionId == null || executionId.isBlank()) return;
    if (jdbc != null) {
      jdbc.update("""
          INSERT INTO executed_query_lineage(run_id, dsl, source_analysis) VALUES (?, ?::jsonb, ?::jsonb)
          """, executionId, JSON.toJSONString(dsl, Feature.WriteMapNullValue),
          JSON.toJSONString(sourceAnalysis, Feature.WriteMapNullValue));
      return;
    }
    CopyOnWriteArrayList<ExecutedQuery> list = active.get(executionId);
    if (list != null) list.add(new ExecutedQuery(dsl, sourceAnalysis));
  }

  public List<ExecutedQuery> finish(String executionId) {
    if (executionId == null || executionId.isBlank()) return List.of();
    if (jdbc != null) {
      removeStale();
      return jdbc.query("""
          WITH finished AS (
            DELETE FROM executed_query_lineage WHERE run_id=? RETURNING seq, dsl, source_analysis
          )
          SELECT dsl::text, source_analysis::text FROM finished ORDER BY seq
          """, (row, index) -> new ExecutedQuery(JSON.parseObject(row.getString(1)),
          JSON.parseObject(row.getString(2))), executionId);
    }
    CopyOnWriteArrayList<ExecutedQuery> removed = active.remove(executionId);
    return removed == null ? List.of() : new ArrayList<>(removed);
  }

  private void removeStale() {
    jdbc.update("DELETE FROM executed_query_lineage WHERE created_at < now() - interval '1 hour'");
  }
}
