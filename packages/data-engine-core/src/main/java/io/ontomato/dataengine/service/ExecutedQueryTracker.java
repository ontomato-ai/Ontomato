package io.ontomato.dataengine.service;

import com.alibaba.fastjson2.JSONObject;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import java.util.concurrent.CopyOnWriteArrayList;
import org.springframework.stereotype.Component;

/**
 * Captures the actual executed DSL queries and their Java-derived sourceAnalysis during a single
 * Python execution so one-shot data-retrieval Python packages can run a fast single-call column
 * lineage classification without re-parsing or multi-step tool loops.
 */
@Component
public class ExecutedQueryTracker {
  public record ExecutedQuery(JSONObject dsl, JSONObject sourceAnalysis) {}

  private final ConcurrentMap<String, CopyOnWriteArrayList<ExecutedQuery>> active = new ConcurrentHashMap<>();

  public void begin(String executionId) {
    if (executionId != null && !executionId.isBlank())
      active.put(executionId, new CopyOnWriteArrayList<>());
  }

  public void record(String executionId, JSONObject dsl, JSONObject sourceAnalysis) {
    if (executionId == null || executionId.isBlank()) return;
    CopyOnWriteArrayList<ExecutedQuery> list = active.get(executionId);
    if (list != null) list.add(new ExecutedQuery(dsl, sourceAnalysis));
  }

  public List<ExecutedQuery> finish(String executionId) {
    if (executionId == null || executionId.isBlank()) return List.of();
    CopyOnWriteArrayList<ExecutedQuery> removed = active.remove(executionId);
    return removed == null ? List.of() : new ArrayList<>(removed);
  }
}
