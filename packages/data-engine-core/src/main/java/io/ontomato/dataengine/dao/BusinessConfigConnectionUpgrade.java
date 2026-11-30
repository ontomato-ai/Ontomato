package io.ontomato.dataengine.dao;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONException;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONWriter.Feature;
import io.ontomato.dataengine.dataAdapter.ConnectionSecretCodec;
import java.util.List;
import java.util.Objects;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

/** Plans and applies changes to persisted connections without starting the configuration service. */
@Component
public class BusinessConfigConnectionUpgrade {
  private final JdbcTemplate jdbc;
  private final ConnectionSecretCodec secrets;
  private final TransactionTemplate transactions;

  public BusinessConfigConnectionUpgrade(JdbcTemplate jdbc, ConnectionSecretCodec secrets,
      TransactionTemplate transactions) {
    this.jdbc = jdbc;
    this.secrets = secrets;
    this.transactions = transactions;
  }

  public Result check() {
    return process(false);
  }

  public Result apply() {
    return transactions.execute(status -> process(true));
  }

  private Result process(boolean apply) {
    var plans = jdbc.query("SELECT id, content FROM " + BusinessConfigDao.TABLE_NAME + " ORDER BY id",
        (row, index) -> plan(row.getString("id"), row.getString("content")));
    boolean blocked = plans.stream().anyMatch(plan -> plan.report().outcome().equals("conflict"));
    if (apply && !blocked) {
      for (var plan : plans) {
        if (plan.replacement() != null) {
          jdbc.update("UPDATE " + BusinessConfigDao.TABLE_NAME + " SET content = ? WHERE id = ?",
              plan.replacement(), plan.report().domain());
        }
      }
    }
    return new Result(BusinessConfigDao.TABLE_NAME, blocked, apply && !blocked,
        plans.stream().map(Plan::report).toList());
  }

  private Plan plan(String domain, String content) {
    JSONObject stored;
    try {
      stored = JSON.parseObject(content);
    } catch (JSONException | ArrayIndexOutOfBoundsException malformed) {
      // Fastjson also throws an array bounds exception for a truncated ASCII field name.
      stored = null;
    }
    if (stored == null) {
      return new Plan(new DomainResult(domain, "skipped", List.of(), List.of(), List.of(),
          false, "unverified", "invalid-business-config-json"), null);
    }
    var route = secrets.migrationRoute(stored);
    var migration = LegacyDataAdapterConnections.migrate(stored, secrets);
    if (!migration.conflicts().isEmpty()) {
      return new Plan(new DomainResult(domain, "conflict", migration.converted(), migration.preserved(),
          migration.conflicts(), false, "unverified", "different-legacy-and-current-connections"), null);
    }
    String candidate = migration.changed() ? JSON.toJSONString(stored, Feature.WriteMapNullValue) : content;
    var encrypted = secrets.encryptJson(candidate);
    if (!Objects.equals(route, secrets.migrationRoute(JSON.parseObject(encrypted.json())))) {
      return new Plan(new DomainResult(domain, "conflict", migration.converted(), migration.preserved(),
          List.of(), encrypted.changed(), "changed", "route-values-changed"), null);
    }
    boolean changed = migration.changed() || encrypted.changed();
    return new Plan(new DomainResult(domain, changed ? "converted" : "preserved", migration.converted(),
        migration.preserved(), List.of(), encrypted.changed(), route == null ? "absent" : "preserved", null),
        changed ? encrypted.json() : null);
  }

  private record Plan(DomainResult report, String replacement) {}

  public record Conflict(String adapter, List<String> fields) {}

  public record DomainResult(String domain, String outcome, List<String> convertedAdapters,
      List<String> preservedAdapters, List<Conflict> conflicts, boolean secretsChanged, String routes,
      String reason) {}

  public record Result(String relation, boolean blocked, boolean applied, List<DomainResult> domains) {}
}
