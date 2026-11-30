package io.ontomato.dataengine.service.impl;

import io.ontomato.dataengine.dao.FunctionDao;

import com.alibaba.fastjson2.*;
import io.ontomato.dataengine.bean.PythonExecuteResult;
import io.ontomato.dataengine.bean.abcHarness.*;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.service.*;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import io.ontomato.dataengine.util.ErrorText;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.annotation.Lazy;
import org.springframework.stereotype.Service;

@Service
public class ABCProgramServiceImpl implements ABCProgramService {
  @Autowired private PythonExecuteService pythonExecuteService;
  @Autowired @Lazy private OntologyQueryService ontology;

  @Override
  public Object[] execute(String id, ABCHarnessProgram program, String user, UserDataPermission permission,
      String lang, int timeout, String domain) throws Exception {
    var graph = sourceAnalysis(program.getSourceAnalysis(), program.getOutKeyRefs());
    JSONObject values = program.getParameterValues() == null ? new JSONObject() : program.getParameterValues();
    List<Parameter> syntheticParams = values.keySet().stream().map(name -> {
      Parameter p = new Parameter();
      p.setName(name);
      p.setType(Parameter.TYPE_STRING);
      return p;
    }).toList();
    List<FunctionFile> files = FunctionPackage.accept(program.getFiles(), syntheticParams, lang);
    if (FunctionPackage.isPureDsl(files, syntheticParams)) {
      var access = new QueryAccessService.Access(new QueryAccessService.GrantUser(user, domain), permission, null, null, null);
      JSONObject query = FunctionPackage.pureDslQuery(files, syntheticParams);
      JSONObject raw = JSONObject.from(ontology.execute(query, access));
      if (raw.getJSONArray("data").size() != 1) throw new IllegalArgumentException("One output table is required");
      JSONObject datum = raw.getJSONArray("data").getJSONObject(0);
      JSONArray rows = datum.getJSONArray("answer");
      PythonExecuteResult exec = new PythonExecuteResult();
      exec.setResult(JSON.toJSONString(JSONObject.of("answer", rows), JSONWriter.Feature.WriteMapNullValue));
      exec.setPartialQuery(OntologyQueryService.partial(datum));
      return new Object[]{QueryPermissions.mask(rows, graph, permission), exec};
    }
    var result = pythonExecuteService.executeFiles(id, files, timeout, lang,
        PythonAuthority.read(user, domain), values);
    return new Object[]{authorized(result, graph, permission), result};
  }

  @Override
  public Object[] execute(String id, Function function, String user, UserDataPermission permission,
      String sandbox, String lang, int timeout, String domain) throws Exception {
    return execute(id, function, user, permission, sandbox, lang, timeout, domain, new ExecutionContext(null, null, ExecutionTarget.LIVE));
  }

  @Override
  public Object[] execute(String id, Function function, String user, UserDataPermission permission,
      String sandbox, String lang, int timeout, String domain, ExecutionContext context) throws Exception {
    ExecutionTarget target = context.target();
    boolean read = Function.OPERATION_READ.equals(function.getOperation());
    if (read && context.action() != null)
      throw new IllegalArgumentException("An action requires a write program");
    // The write scope is the same union stored on the function/action rows: the object types bound
    // to parameters plus the declared write targets. Using only returnDef here made a program fail
    // with 403 once it wrote to a class that its parameters already declared.
    List<String> writeScope = read ? List.of() : writeClassScope(function);
    if ((target.testing() || !target.classNames().isEmpty()) && !read
        && (!target.actionTrial() || !writeScope.isEmpty()))
      target.requireClasses(writeScope);
    if (!domain.equals(function.getDomainId())) throw new IllegalArgumentException("Function is outside the current domain");
    FunctionDao.requireSupported(function, lang);
    var parameters = MetricViewBindings.values(function);
    if (read) {
      var access = new QueryAccessService.Access(new QueryAccessService.GrantUser(user, domain), permission, null, null, null).withTarget(target);
      var result = FunctionPackageExecution.executeSaved(id, function, parameters, access, lang, timeout, ontology, pythonExecuteService);
      return new Object[]{result.rows(), result.execution()};
    }
    // Action trials grant exactly the provisioned sandbox sample classes (so actions that read extra sample
    // classes or leave returnDef.classNames empty can run in sandbox, while empty samples stay denied for data calls).
    List<String> grantClasses = target.actionTrial() ? target.classNames() : writeScope;
    var authority = PythonAuthority.write(user, domain, sandbox).withClasses(grantClasses).withTarget(target);
    if (context.action() != null) authority = authority.withAction(context.action());
    if (context.executionId() != null) authority = authority.forExecution(context.executionId().toString());
    if (context.identity() != null) authority = authority.withIdentity(context.identity());
    if (context.callerToken() != null) authority = authority.withCallerToken(context.callerToken());
    PythonExecuteResult result;
    try {
      result = pythonExecuteService.executeFiles(id, function.getFiles(), timeout, lang, authority, parameters);
    } catch (Exception error) {
      SessionCancelledException.throwIfCancelled(error);
      if (error instanceof InterruptedException) throw error;
      throw new ProgramExecutionException(ErrorText.programFailure(error), lang, error);
    }
    return new Object[]{null, result};
  }

  /** Classes a write program may touch, in declaration order; shared with the stored scope rows. */
  static List<String> writeClassScope(Function function) {
    Set<String> names = new LinkedHashSet<>();
    if (function.getParameters() != null)
      for (var parameter : function.getParameters())
        if (parameter.getClassNames() != null) names.addAll(parameter.getClassNames());
    if (function.getReturnDef() != null && function.getReturnDef().getClassNames() != null)
      names.addAll(function.getReturnDef().getClassNames());
    return names.isEmpty() ? List.of() : List.copyOf(names);
  }

  private JSONObject sourceAnalysis(JSONObject graph, List<ABCHarnessProgramOutKeyRef> legacy) {
    return graph == null ? QuerySourceAnalysis.fromStoredSources(legacy) : QuerySubgraphContract.validate(graph);
  }
  private JSONArray authorized(PythonExecuteResult result, JSONObject graph, UserDataPermission permission) throws Exception {
    return QueryPermissions.mask(PythonRows.parse(result.getResult(), result.getError()), graph, permission);
  }
  @Override
  public JSONArray parsePythonReturn(String output, String error) throws Exception { return PythonRows.parse(output, error); }
  @Override
  public JSONArray dealPythonReturn(String output, String error, List<ABCHarnessProgramOutKeyRef> refs,
      UserDataPermission permission) throws Exception {
    return QueryPermissions.mask(PythonRows.parse(output, error), QuerySourceAnalysis.fromStoredSources(refs), permission);
  }
}
