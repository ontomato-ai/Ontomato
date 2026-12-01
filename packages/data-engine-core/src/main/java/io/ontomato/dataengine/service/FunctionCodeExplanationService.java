package io.ontomato.dataengine.service;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.action.BusinessMeaning;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Function-owned code explanation service: multi-file explanation v2 (with column lineage
 * stored solely in returnDef.sourceAnalysis), server-verified explanationRef for draft saves,
 * and fast single-call column lineage derivation for one-shot data-retrieval Python packages.
 */
public interface FunctionCodeExplanationService {
  record ExplainedFunction(
      String explanationRef,
      JSONArray codeSegments,
      BusinessMeaning businessMeaning,
      JSONObject sourceAnalysis,
      String codeHash,
      int explanationVersion) {}

  /** Explain unsaved draft files and record a server-verified explanationRef for subsequent save. */
  ExplainedFunction explainDraft(
      String operation,
      List<FunctionFile> files,
      List<Parameter> parameters,
      JSONObject columnLabels,
      Owner owner,
      String lang) throws Exception;

  boolean hasConfiguredModel(String domainId) throws Exception;

  /** Run explanation for an existing persisted Function and return accepted fields. */
  ExplainedFunction explainFunction(Function function, String lang) throws Exception;

  /**
   * Validate a server-recorded read-function sourceAnalysis through the same readiness and schema
   * checks as newly generated explanations, then record a verified explanationRef for save.
   */
  default ExplainedFunction acceptVerifiedReadSourceAnalysis(
      List<FunctionFile> files,
      List<Parameter> parameters,
      JSONObject sourceAnalysis,
      JSONObject columnLabels,
      Owner owner,
      String lang) throws Exception {
    throw new UnsupportedOperationException("acceptVerifiedReadSourceAnalysis is not implemented");
  }

  /**
   * Verify and load a previously recorded platform explanationRef for the given files & domain.
   * Re-validates that all referenced schema classes/attributes still exist in the domain.
   */
  ExplainedFunction loadVerifiedExplanation(
      String explanationRef,
      String operation,
      List<FunctionFile> files,
      JSONObject columnLabels,
      Owner owner) throws Exception;

  /**
   * Fast single-call LLM classification for one-shot data-retrieval Python packages.
   * Uses the actual executed DSL queries' sourceAnalysis and returned column keys; outputs
   * validated ontomato.query-subgraph.v1 sourceAnalysis without multi-step tools or full segmentation.
   */
  JSONObject explainOneShotColumns(
      List<FunctionFile> files,
      List<ExecutedQueryTracker.ExecutedQuery> executedQueries,
      Set<String> returnedKeys,
      JSONObject columnLabels,
      String domainId,
      String correlationId,
      String lang) throws Exception;

  /**
   * Concurrent one-shot column lineage analysis derived from package files alone (started in parallel
   * with Python execution so explanation does not wait for execution to finish). Returns raw
   * outputColumns entries to be reconciled via {@link #reconcileOneShotColumns}, or null if unsupported.
   */
  default JSONArray explainOneShotFiles(
      List<FunctionFile> files,
      JSONObject columnLabels,
      String domainId,
      String correlationId,
      String lang) throws Exception {
    return null;
  }

  /**
   * Validates speculative outputColumns against the actual executedQueries and returnedKeys once
   * both execution and explanation finish. Returns canonical sourceAnalysis, or null when keys or
   * queried sources mismatch runtime execution (signaling fallback to {@link #explainOneShotColumns}).
   */
  default JSONObject reconcileOneShotColumns(
      JSONArray outputColumns,
      List<ExecutedQueryTracker.ExecutedQuery> executedQueries,
      Set<String> returnedKeys,
      JSONObject columnLabels,
      List<Map<String, Object>> classDefs) {
    return null;
  }
}
