package io.ontomato.dataengine.service.impl;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.PythonExecuteResult;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.service.*;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

/** Java interprets business output; all Python processes belong to the runtime. */
@Service
public class PythonExecuteServiceImpl implements PythonExecuteService {
  private final RuntimeCodeClient runtime;
  private final QueryGrantService grants;
  @Value("${WORKBENCH_INTERNAL_URL:}")
  private String workbenchInternalUrl;
  @Value("${ONTOPRAXIS_BASE_URL:}")
  private String praxisBaseUrl;

  public PythonExecuteServiceImpl(RuntimeCodeClient runtime, QueryGrantService grants) {
    this.runtime = runtime;
    this.grants = grants;
  }

  @Override
  public PythonExecuteResult execute(
      String sessionId,
      String code,
      int timeoutMinutes,
      String lang,
      PythonAuthority authority,
      JSONObject parameters,
      Map<String, String> inputFiles)
      throws Exception {
    var files = new ArrayList<FunctionFile>();
    files.add(new FunctionFile(FunctionPackage.ENTRY_PATH, code == null ? "" : code));
    for (var file : inputFiles.entrySet()) {
      if (FunctionPackage.ENTRY_PATH.equals(file.getKey()) || FunctionPackage.RESERVED_PATHS.contains(file.getKey()))
        throw new ProgramExecutionException(ProgramExecutionException.Reason.INPUT_CONFLICT, lang);
      files.add(new FunctionFile(file.getKey(), file.getValue()));
    }
    return executeFiles(sessionId, files, timeoutMinutes, lang, authority, parameters);
  }

  @Override
  public PythonExecuteResult executeFiles(
      String sessionId, List<FunctionFile> inputFiles, int timeoutMinutes, String lang,
      PythonAuthority authority, JSONObject parameters) throws Exception {
    return executeFiles(sessionId, inputFiles, timeoutMinutes, lang, authority, parameters, List.of());
  }

  @Override
  public PythonExecuteResult executeFiles(
      String sessionId, List<FunctionFile> inputFiles, int timeoutMinutes, String lang,
      PythonAuthority authority, JSONObject parameters,
      List<ActionExecutionFiles.UploadedFile> uploadedFiles) throws Exception {
    if (authority.domainId() == null)
      throw new ProgramExecutionException(ProgramExecutionException.Reason.DOMAIN_REQUIRED, lang);
    var bundle = FunctionPackage.normalize(inputFiles);
    var entry = FunctionPackage.findFile(bundle, FunctionPackage.ENTRY_PATH);
    if (entry == null)
      throw new IllegalArgumentException("Function.files must include " + FunctionPackage.ENTRY_PATH);
    PythonProgramProtocol.requireSupported(entry.getContent(), lang);
    String id =
        authority.executionId() == null ? UUID.randomUUID().toString() : authority.executionId();
    UUID.fromString(id);
    long started = System.currentTimeMillis(), timeout = Math.max(1, timeoutMinutes) * 60000L;
    if (authority.parentGrant() != null)
      timeout = Math.min(timeout, authority.parentGrant().expiresAt() - started);
    if (timeout <= 0) throw new ProgramExecutionException(ProgramExecutionException.Reason.AUTHORITY_EXPIRED, lang);
    String token = authority.purpose() == null ? null : grants.issueExecution(authority, id, started + timeout);
    List<Map<String, String>> files = new ArrayList<>();
    for (var file : bundle) files.add(Map.of("path", file.getPath(), "content", file.getContent()));
    if (uploadedFiles != null) {
      for (var uploaded : uploadedFiles) {
        if (uploaded == null || uploaded.path() == null
            || !uploaded.path().startsWith(FunctionPackage.UPLOADS_PREFIX)
            || uploaded.base64Content() == null) {
          throw new IllegalArgumentException("Uploaded runtime files must be staged under " + FunctionPackage.UPLOADS_PREFIX);
        }
        files.add(Map.of("path", uploaded.path(), "content", uploaded.base64Content(), "encoding", "base64"));
      }
    }
    files.add(Map.of("path", "query_runtime.py", "content", runtime.pythonHelper()));
    files.add(
        Map.of(
            "path",
            "parameters.json",
            "content",
            JSON.toJSONString(
                parameters == null ? new JSONObject() : parameters,
                com.alibaba.fastjson2.JSONWriter.Feature.WriteMapNullValue)));
    // The identity snapshot goes in after the caller's files, and only when one was established: a
    // file the caller could supply would be a parameter under another name, and an empty snapshot
    // would say "this subject has no roles" where the truth is "nobody asked".
    if (authority.identity() != null)
      files.add(
          Map.of(
              "path",
              "identity.json",
              "content",
              JSON.toJSONString(
                  authority.identity(),
                  com.alibaba.fastjson2.JSONWriter.Feature.WriteMapNullValue)));
    Map<String, String> values = new java.util.HashMap<>();
    values.put("ONTOMATO_ONTOLOGY_URL", runtime.ontologyUrl());
    if (workbenchInternalUrl != null && !workbenchInternalUrl.isBlank()) {
      values.put(
          "ONTOMATO_PRAXIS_URL",
          workbenchInternalUrl.replaceAll("/+$", "") + "/api/praxis");
    } else if (praxisBaseUrl != null && !praxisBaseUrl.isBlank()) {
      values.put("ONTOMATO_PRAXIS_URL", praxisBaseUrl.replaceAll("/+$", ""));
    }
    Map<String, String> secrets = new java.util.HashMap<>();
    if (token != null) secrets.put("ONTOMATO_TK", token);
    if (authority.callerToken() != null) secrets.put("ONTOMATO_CALLER_TK", authority.callerToken());
    Map<String, Object> request = Map.of(
        "language", "python", "locale", lang == null ? "en" : lang, "files", files, "entry", FunctionPackage.ENTRY_PATH, "arguments", List.of(),
        "outputPaths", token == null ? List.of() : List.of("query-status.json"),
        "environment", Map.of("values", values, "secrets", secrets),
        "libraries", List.of(),
        "limits", Map.of("wallTimeMs", timeout, "cpuSeconds", Math.max(1, timeoutMinutes) * 60));
    boolean settled = false;
    try {
      if (Thread.currentThread().isInterrupted() || BackendSessionEntrance.isCancelled(sessionId))
        throw new SessionCancelledException(sessionId);
      runtime.request(authority.domainId(), sessionId, "/v1/code-executions", "POST", request, id);
      JSONObject snapshot;
      while (true) {
        if (Thread.currentThread().isInterrupted() || BackendSessionEntrance.isCancelled(sessionId))
          throw new SessionCancelledException(sessionId);
        if (authority.parentGrant() != null)
          grants.verify(
              authority.parentGrant().token(),
              authority.parentGrant().runId());
        snapshot = runtime.execution(authority.domainId(), id);
        if (!"running".equals(snapshot.getString("status"))) {
          settled = true;
          break;
        }
        if (System.currentTimeMillis() > started + timeout + 1000)
          throw new ProgramExecutionException(ProgramExecutionException.Reason.TIMED_OUT, lang);
        Thread.sleep(100);
      }
      PythonExecuteResult result = new PythonExecuteResult();
      List<String> outputs = snapshot.getJSONArray("outputs").stream()
          .map(item -> ((JSONObject) item).getString("name")).toList();
      result.setResult(
          outputs.contains("stdout") ? runtime.output(authority.domainId(), id, "stdout") : null);
      String stderr = outputs.contains("stderr") ? runtime.output(authority.domainId(), id, "stderr") : null;
      // A successful process may write warnings to stderr (for example Python's own deprecation
      // notices). The host owns execution failure: status, exit code and its error message.
      if (!"stopped".equals(snapshot.getString("status"))
          || !Integer.valueOf(0).equals(snapshot.getInteger("exitCode"))
          || snapshot.getString("errorMessage") != null) {
        result.setError(io.ontomato.dataengine.util.ErrorText.pythonError(stderr, grants.queryError(authority.domainId(), id),
            files.stream().map(file -> file.get("path")).toList()));
        result.setResult(null);
      }
      if (outputs.contains("query-status.json")) {
        JSONObject marker =
            JSON.parseObject(runtime.output(authority.domainId(), id, "query-status.json"));
        if (Boolean.TRUE.equals(marker.getBoolean("truncated"))) result.setPartialQuery(marker);
      }
      result.setSpendTime(System.currentTimeMillis() - started);
      return result;
    } finally {
      boolean interrupted = Thread.interrupted();
      try {
        if (!settled) runtime.closeIntent(authority.domainId(), id);
      } finally {
        grants.revoke(authority.domainId(), id);
        if (interrupted) Thread.currentThread().interrupt();
      }
    }
  }
}
