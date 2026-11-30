package io.ontomato.dataengine.migration;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.dao.MetricViewStatusWriter;
import io.ontomato.dataengine.dataAdapter.DslContractViolationException;
import io.ontomato.dataengine.dataAdapter.DslGrammarValidator;
import io.ontomato.dataengine.service.FunctionDefinitionWriter;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.QuerySourceAnalysis;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

/** Persist the once-per-release Function changes without instantiating its runtime service. */
final class OfflineFunctionUpgrade {
  private final JdbcTemplate jdbc;
  private final TransactionTemplate transactions;
  private final FunctionDao functions;
  private final MetricViewStatusWriter metrics;

  OfflineFunctionUpgrade(JdbcTemplate jdbc, TransactionTemplate transactions) {
    this.jdbc = jdbc;
    this.transactions = transactions;
    this.functions = FunctionDao.fromJdbc(jdbc);
    this.metrics = new MetricViewStatusWriter(jdbc);
  }

  void run(Path input, Path reports) throws IOException {
    try (var reader = Files.newBufferedReader(input);
         var writer = Files.newBufferedWriter(reports, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE)) {
      FunctionDao.ensureSchema(jdbc);
      metrics.ensureSchema();
      for (String line; (line = reader.readLine()) != null; ) {
        JSONObject request = JSON.parseObject(line);
        var result = transactions.execute(status -> apply(request));
        writer.write(result.toJSONString());
        writer.newLine();
      }
    }
  }

  @SuppressWarnings("unchecked")
  JSONObject apply(JSONObject request) {
    String id = request.getString("id");
    if (id == null || id.isBlank()) throw new IllegalArgumentException("Function input requires its original ID");
    String domain = request.getString("domainId");
    Function stored = functions.queryById(id);
    if (stored == null || !Objects.equals(domain, stored.getDomainId())) {
      throw new IllegalArgumentException("Function " + id + " no longer matches the source record");
    }
    var result = JSONObject.of("id", id, "domainId", domain);
    if (domain == null || domain.isBlank()) {
      functions.delete(id);
      result.put("status", "removed");
      return result;
    }

    var definitions = (List<Map<String, Object>>) (List<?>) request.getJSONArray("classDefs");
    String reason = request.getString("reason");
    if (reason == null) {
      try {
        for (Object value : request.getJSONArray("queries")) {
          var dsl = FunctionPackage.parseSingleDslObject(JSON.toJSONString(value));
          DslGrammarValidator.validate(dsl, definitions);
          QuerySourceAnalysis.fromDsl(dsl, definitions);
        }
        stored.setFiles(FunctionPackage.parseFilesInput(request.getJSONArray("files")));
        if (request.containsKey("parameters")) {
          stored.setParameters(request.getList("parameters", Parameter.class));
        }
        FunctionDefinitionWriter.clearExplanation(stored);
        var saved = FunctionDefinitionWriter.saveInPlace(functions, stored, definitions, "zh");
        result.put("status", "converted");
        result.put("needsExplanation", !FunctionPackage.isExplanationReady(saved));
        return result;
      } catch (IllegalArgumentException | DslContractViolationException unsupported) {
        reason = "未通过 5.0 静态校验";
        result.put("diagnostic", unsupported.getMessage());
      }
    }
    var files = new ArrayList<>(List.of(
        new FunctionFile("main.py", "# ontomato-python:2\nraise RuntimeError("
            + JSON.toJSONString("由 4.1.9 升级而来，原脚本未能转换：" + reason) + ")\n"),
        new FunctionFile("legacy/original.py", request.getString("originalCode"))));
    if (request.containsKey("placeholderParameters")) {
      stored.setParameters(request.getList("placeholderParameters", Parameter.class));
      files.add(new FunctionFile("legacy/parameters.json", request.getString("originalParametersJson")));
    }
    stored.setFiles(files);
    stored.setPublished(false);
    FunctionDefinitionWriter.clearExplanation(stored);
    FunctionDefinitionWriter.saveInPlace(functions, stored, definitions, "zh");
    var withdrawals = new ArrayList<JSONObject>();
    for (String metricId : request.getList("metricIds", String.class)) {
      String status = metrics.withdrawPlaceholderMetric(domain, metricId, id);
      withdrawals.add(JSONObject.of("id", metricId, "status", status));
    }
    result.put("status", "placeholder");
    result.put("reason", reason);
    result.put("metrics", withdrawals);
    return result;
  }
}
