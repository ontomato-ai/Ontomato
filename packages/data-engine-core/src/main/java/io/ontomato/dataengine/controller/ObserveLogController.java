package io.ontomato.dataengine.controller;

import io.ontomato.dataengine.core.bean.R;
import io.ontomato.dataengine.dao.SessionRegistryDao;
import io.ontomato.dataengine.dao.SessionRegistryEntry;
import io.ontomato.dataengine.logging.ServiceLogFormat;
import io.ontomato.dataengine.logging.ServiceLogStore;
import io.ontomato.dataengine.panelreads.WorkbenchPanelRead;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.authorization.ManagementOperations;
import io.ontomato.dataengine.service.authorization.ManagementOperations.Operation;
import io.ontomato.dataengine.service.authorization.ManagementRequestAccess;
import io.ontomato.dataengine.service.authorization.ManagementRequestAccess.Owned;
import io.ontomato.dataengine.util.SystemUtils;
import org.apache.logging.log4j.ThreadContext;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.annotation.Bean;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.util.MultiValueMap;
import java.util.*;

@RestController
@Owned
@RequestMapping("/observe/logs")
public class ObserveLogController {

  private static final String READ = "records.monitoring.logs.read";
  private static final String SERVICE_LOG = "platform:ServiceLog";
  private static final int APPEND_LIMIT = ServiceLogFormat.DEFAULTS.getJSONObject("query").getIntValue("maxLimit");
  private static final long AT_TAIL_WAIT_MS = 2000;
  private static final String GAP_MESSAGE = "live log history is incomplete; some lines may be missing";

  @Component
  public static final class Operations implements ManagementOperations.Contributor {
      @Override
      public List<Operation> managementOperations() {
          return List.of(new Operation(READ, "Read service logs", ManagementOperations.Access.READ));
      }
  }

  @Autowired
  private ManagementRequestAccess management;

  private final ServiceLogStore logs;
  private final SessionRegistryDao sessions;
  public ObserveLogController(ServiceLogStore logs, SessionRegistryDao sessions) { this.logs = logs; this.sessions = sessions; }

  @Bean
  WorkbenchPanelRead serviceLogBackendLines() {
    return WorkbenchPanelRead.append(SERVICE_LOG, "backendLines",
      (subject, parameters) -> {
        requireBackendSource(parameters);
        management.require(subject, READ);
      },
      (subject, parameters, position) -> appendBatch(parameters, position));
  }

  private static void requireBackendSource(Map<String, Object> parameters) {
    if (!"backend".equals(parameters.get("source")))
      throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid service log source");
  }

  private WorkbenchPanelRead.AppendBatch appendBatch(Map<String, Object> parameters, Object position) {
    requireBackendSource(parameters);
    String encodedPosition = null;
    if (position != null) {
      if (!(position instanceof String text)) throw new OwnerRefusal("INVALID_LOG_QUERY", "Invalid log query");
      encodedPosition = text;
    }
    Map<String, String> filters = new HashMap<>();
    if (parameters.get("level") instanceof String level)
      filters.put("minLevel", switch (level) {
        case "debug" -> "TRACE";
        case "info" -> "INFO";
        case "warn" -> "WARN";
        case "error" -> "ERROR";
        default -> throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid service log level");
      });
    ServiceLogStore.ResumeBatch batch;
    try {
      batch = logs.readResumeBatch(encodedPosition, APPEND_LIMIT, filters);
    } catch (ServiceLogStore.QueryException failure) {
      throw new OwnerRefusal(failure.code, failure.getMessage());
    }
    long readAfterMs = batch.hasMore() ? 0 : AT_TAIL_WAIT_MS;
    if (batch.gap() != null) {
      return new WorkbenchPanelRead.AppendBatch(List.of(Map.of(
        "source", "backend", "level", "warn", "message", GAP_MESSAGE)),
        batch.nextPosition(), batch.gap().position(), true, readAfterMs);
    }
    String keyword = parameters.get("keyword") instanceof String text && !text.isEmpty() ? text.toLowerCase(Locale.ROOT) : null;
    List<Object> items = new ArrayList<>();
    for (ServiceLogStore.ResumeRow row : batch.rows()) {
      Map<String, Object> record = row.record();
      Map<String, Object> event = ServiceLogFormat.parseLine((String) record.get("line"));
      if (event == null) throw new IllegalStateException("Stored service log line violates the shared contract");
      String message = (String) event.get("message");
      if (keyword != null && !message.toLowerCase(Locale.ROOT).contains(keyword)) continue;
      String itemLevel = uiLevel((String) record.get("level"));
      if (parameters.get("level") instanceof String level && !level.equals(itemLevel)) continue;
      items.add(backendRecord(record, event, message, itemLevel));
    }
    return new WorkbenchPanelRead.AppendBatch(List.copyOf(items), batch.nextPosition(),
      items.isEmpty() ? null : batch.consumablePosition(), null, readAfterMs);
  }

  private static String uiLevel(String storedLevel) {
    return switch (storedLevel) {
      case "TRACE", "DEBUG" -> "debug";
      case "INFO" -> "info";
      case "WARN" -> "warn";
      default -> "error";
    };
  }

  private static Map<String, Object> backendRecord(Map<String, Object> record, Map<String, Object> event, String message, String itemLevel) {
    Map<String, Object> item = new LinkedHashMap<>();
    item.put("source", "backend");
    item.put("time", record.get("time"));
    item.put("level", itemLevel);
    for (String field : List.of("correlationId", "runId", "domainId", "sessionId"))
      if (record.get(field) != null) item.put(field, record.get(field));
    item.put("context", record.get("module"));
    if (record.get("instanceId") != null) item.put("backendNodeId", record.get("instanceId"));
    item.put("logId", record.get("id"));
    item.put("message", message);
    if (event.get("stack") instanceof String stack) item.put("error", stack);
    if (event.get("durationMs") instanceof Number durationMs) item.put("durationMs", durationMs.longValue());
    return item;
  }

  @GetMapping
  @Owned
  public ResponseEntity<?> logs(@RequestParam MultiValueMap<String, String> query) {
    management.requireSystemOrDomain(READ);
    try {
      if (query.values().stream().anyMatch(values -> values.size() != 1)) return error(400, "INVALID_LOG_QUERY", "Invalid log query");
      return ResponseEntity.ok(logs.query(query.toSingleValueMap()));
    } catch (ServiceLogStore.QueryException failure) { return error(failure.status, failure.code, failure.getMessage()); }
    catch (RuntimeException failure) { return error(500, "LOG_QUERY_FAILED", "Service log query failed"); }
  }
  private ResponseEntity<?> error(int status, String code, String message) {
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("error", Map.of("code", code, "message", message)); body.put("correlationId", ThreadContext.get("correlationId"));
    return ResponseEntity.status(status).body(body);
  }
  /** Session routing remains owned by the registry, including cancellation callers. */
  @GetMapping("/session-registry")
  public ResponseEntity<R<List<SessionRegistryEntry>>> sessionRegistry(@RequestParam(required=false) String sessionId) {
    if (SystemUtils.getCurUser() == null) return ResponseEntity.status(401).build();
    return ResponseEntity.ok(R.of(sessionId == null || sessionId.isBlank() ? List.of() : sessions.findAllBySessionId(sessionId)));
  }
}
