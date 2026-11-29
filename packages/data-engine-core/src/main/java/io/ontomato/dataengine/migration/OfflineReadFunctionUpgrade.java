package io.ontomato.dataengine.migration;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.dao.JSONRuleDao;
import io.ontomato.dataengine.dataAdapter.DslContractViolationException;
import io.ontomato.dataengine.service.QueryPackage;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.springframework.transaction.support.TransactionTemplate;

/** Save read Functions for which the release tool supplied an equivalent plain DSL. */
final class OfflineReadFunctionUpgrade {
  private final FunctionDao functions;
  private final TransactionTemplate transactions;

  OfflineReadFunctionUpgrade(FunctionDao functions, TransactionTemplate transactions) {
    this.functions = functions;
    this.transactions = transactions;
  }

  void run(Path input, Path results, JSONRuleDao ontology) throws IOException {
    try (var reader = Files.newBufferedReader(input);
         var writer = Files.newBufferedWriter(results, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE)) {
      for (String line; (line = reader.readLine()) != null; ) {
        var request = readRequest(line);
        if (!(request.get("dsl") instanceof JSONObject dsl)) {
          throw new IllegalArgumentException("Each read Function conversion needs an equivalent DSL object");
        }
        var result = transactions.execute(status ->
            convert(request.getString("id"), request.getString("domainId"), dsl, ontology));
        writer.write(result.toJSONString());
        writer.newLine();
      }
    }
  }

  void retire(Path input) throws IOException {
    try (var lines = Files.lines(input)) {
      transactions.executeWithoutResult(status -> lines.forEach(line -> {
        var request = readRequest(line);
        String id = request.getString("id");
        String domain = request.getString("domainId");
        var stored = functions.queryByIds(Set.of(id)).get(id);
        if (stored == null || !domain.equals(stored.getDomainId())
            || !Function.OPERATION_READ.equals(stored.getOperation()) || stored.getQueryPackage() != null) {
          throw new IllegalArgumentException("Expected an old read Function " + id + " in its source domain " + domain);
        }
        functions.delete(id);
      }));
    }
  }

  private static JSONObject readRequest(String line) {
    if (!(JSON.parse(line) instanceof JSONObject request)
        || !(request.get("id") instanceof String id) || id.isBlank()
        || !(request.get("domainId") instanceof String domain) || domain.isBlank()) {
      throw new IllegalArgumentException("Each read Function input needs id and domainId");
    }
    return request;
  }

  @SuppressWarnings("unchecked")
  private JSONObject convert(String id, String domain, JSONObject dsl, JSONRuleDao ontology) {
    var result = JSONObject.of("id", id, "domainId", domain);
    var function = functions.queryByIds(Set.of(id)).get(id);
    if (function == null || !domain.equals(function.getDomainId())) {
      return unconvertible(result, "Function not found in its source domain");
    }
    if (!Function.OPERATION_READ.equals(function.getOperation())) {
      return unconvertible(result, "Expected a read Function");
    }
    if (function.getParameters() != null && !function.getParameters().isEmpty()) {
      return unconvertible(result, "Function parameters require explicit bindings");
    }
    var returns = function.getReturnDef();
    if (returns != null && Boolean.TRUE.equals(returns.getIsVoid())) {
      return unconvertible(result, "A Function with no returned data cannot be represented by this DSL");
    }
    var rule = ontology.query(domain);
    if (rule == null) {
      return unconvertible(result, "The source domain has no stored ontology rule");
    }
    if (!(rule.get("classDef") instanceof List<?> definitions)) {
      return unconvertible(result, "The source ontology rule has no class definition list");
    }

    if (returns != null && returns.getColumnLabels() == null && returns.getSourceAnalysis() == null
        && returns.getOutKeyRefs() != null) {
      var labels = new JSONObject();
      for (var output : returns.getOutKeyRefs()) {
        labels.put(output.getKey(), output.getKey());
      }
      returns.setColumnLabels(labels);
    }
    function.setQueryPackage(QueryPackage.fromDsl(dsl.toJSONString()));
    function.setCode(null);
    var classes = (List<Map<String, Object>>) definitions;
    try {
      QueryPackage.prepareReadFunction(function, classes);
      functions.save(function, "en");
    } catch (IllegalArgumentException | DslContractViolationException unsupported) {
      return unconvertible(result, unsupported.getMessage());
    }
    result.put("status", "converted");
    return result;
  }

  private static JSONObject unconvertible(JSONObject result, String reason) {
    result.put("status", "unconvertible");
    result.put("reason", reason);
    return result;
  }
}
