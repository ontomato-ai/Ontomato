package io.ontomato.dataengine.service;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.ReturnDef;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.service.impl.FunctionCodeExplanationValidator;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import org.springframework.jdbc.core.JdbcTemplate;

/**
 * Runtime-free, thread-free persistence owner for unified {@link Function} bundles.
 *
 * <p>Provides the single shared normalization, validation, deterministic pure-DSL explanation,
 * and same-domain in-place upsert path used by domain-config import, metric import, and offline
 * 4.1.9 -> 5.0 upgrade tools without instantiating Spring services that start background threads.
 */
public final class FunctionDefinitionWriter {
  private FunctionDefinitionWriter() {}

  /**
   * Normalize files, validate operation/parameters, and either deterministically explain a pure-DSL
   * read function or strictly verify any provided v2 explanation against the target schema.
   */
  public static Function prepareForPersistence(
      Function function, List<Map<String, Object>> classDefs, String lang) {
    Objects.requireNonNull(function, "Function is required");
    FunctionDao.requireSupported(function, lang);
    List<FunctionFile> files = function.getFiles();

    boolean read = Function.OPERATION_READ.equals(function.getOperation());
    if (!hasAnyExplanation(function)) {
      if (read && FunctionPackage.isPureDsl(files, function.getParameters())) {
        JSONObject labels =
            function.getReturnDef() == null ? null : function.getReturnDef().getColumnLabels();
        var det =
            FunctionPackage.buildPureDslExplanation(
                files, labels, classDefs == null ? List.of() : classDefs, lang);
        applyDeterministicExplanation(function, det);
      } else {
        clearExplanation(function);
      }
      return function;
    }

    function.setCodeSegments(FunctionCodeExplanationValidator.verifiedSegments(
        function.getFiles(), function.getCodeSegments()));
    try {
      FunctionCodeExplanationValidator.requireReady(
          function, classDefs == null ? List.of() : classDefs);
    } catch (OwnerRefusal refusal) {
      throw new IllegalArgumentException(refusal.getMessage(), refusal);
    }
    if (read) {
      applyReadSourceAnalysis(function, function.getReturnDef().getSourceAnalysis());
    }
    return function;
  }

  /**
   * Persist a Function in place using its supplied ID (upserting within the same domain) without
   * deleting the prior row and without starting any runtime services or background threads.
   */
  public static Function saveInPlace(
      FunctionDao dao, Function function, List<Map<String, Object>> classDefs, String lang) {
    Objects.requireNonNull(dao, "FunctionDao is required");
    Objects.requireNonNull(function, "Function is required");
    String id = function.getId();
    if (id == null || id.isBlank()) {
      throw new IllegalArgumentException("Function.id is required for saveInPlace");
    }
    String domainId = function.getDomainId();
    if (domainId == null || domainId.isBlank()) {
      throw new IllegalArgumentException("Function.domainId is required");
    }
    prepareForPersistence(function, classDefs, lang);
    Function existing = dao.queryById(id);
    if (existing != null) {
      if (!domainId.equals(existing.getDomainId())) {
        throw new IllegalArgumentException("Function ID '" + id + "' belongs to another domain");
      }
      if (function.getOrigin() == null) function.setOrigin(existing.getOrigin());
      if (function.getCreatedBy() == null) function.setCreatedBy(existing.getCreatedBy());
      if (function.getCreateTimestamp() == null) {
        function.setCreateTimestamp(existing.getCreateTimestamp());
      }
    }
    if (function.getOrigin() == null) function.setOrigin(Function.ORIGIN_USER);
    return dao.save(function, lang);
  }

  /** Convenience overload for offline tools holding only a {@link JdbcTemplate}. */
  public static Function saveInPlace(
      JdbcTemplate jdbcTemplate,
      Function function,
      List<Map<String, Object>> classDefs,
      String lang) {
    return saveInPlace(FunctionDao.fromJdbc(jdbcTemplate), function, classDefs, lang);
  }

  public static boolean hasAnyExplanation(Function function) {
    if (function == null) return false;
    return (function.getCodeSegments() != null && !function.getCodeSegments().isEmpty())
        || function.getBusinessMeaning() != null
        || (function.getCodeHash() != null && !function.getCodeHash().isBlank())
        || function.getExplanationVersion() != null
        || (function.getReturnDef() != null && function.getReturnDef().getSourceAnalysis() != null);
  }

  public static void clearExplanation(Function function) {
    if (function == null) return;
    function.setCodeSegments(null);
    function.setBusinessMeaning(null);
    function.setCodeHash(null);
    function.setExplanationVersion(null);
    if (function.getReturnDef() != null) {
      function.getReturnDef().setSourceAnalysis(null);
    }
  }

  public static void applyDeterministicExplanation(
      Function function, FunctionPackage.DeterministicExplanation det) {
    function.setCodeSegments(det.codeSegments());
    function.setBusinessMeaning(det.businessMeaning());
    function.setCodeHash(det.codeHash());
    function.setExplanationVersion(det.explanationVersion());
    applyReadSourceAnalysis(function, det.sourceAnalysis());
  }

  public static void applyReadSourceAnalysis(Function function, JSONObject graph) {
    ReturnDef returnDef = function.getReturnDef();
    if (returnDef == null) {
      returnDef = new ReturnDef();
      function.setReturnDef(returnDef);
    }
    returnDef.setIsVoid(false);
    returnDef.setSourceAnalysis(graph);
    returnDef.setColumnLabels(FunctionPackage.extractLabels(graph));
    returnDef.setClassNames(FunctionPackage.sourceClasses(graph));
  }
}
