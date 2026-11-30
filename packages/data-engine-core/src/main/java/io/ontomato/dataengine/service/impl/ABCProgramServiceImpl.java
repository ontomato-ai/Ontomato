package io.ontomato.dataengine.service.impl;

import io.ontomato.dataengine.dao.FunctionDao;

import com.alibaba.fastjson2.JSONArray;
import io.ontomato.dataengine.bean.PythonExecuteResult;
import io.ontomato.dataengine.bean.abcHarness.ABCHarnessProgram;
import io.ontomato.dataengine.bean.abcHarness.ABCHarnessProgramOutKeyRef;
import io.ontomato.dataengine.bean.function.Function;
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
  @Autowired(required = false) private ExecutedQueryTracker executedQueryTracker;
  @Autowired(required = false) private FunctionCodeExplanationService explanationService;

  @Override
  public Object[] execute(String id, ABCHarnessProgram program, String user, UserDataPermission permission,
      String lang, int timeout, String domain) throws Exception {
    var access = new QueryAccessService.Access(
        new QueryAccessService.GrantUser(user, domain), permission, null, null, null);
    var result = FunctionPackageExecution.executeOneShot(
        id, program.getFiles(), program.getParameterValues(), null, access, lang, timeout,
        ontology, pythonExecuteService, executedQueryTracker, explanationService);
    return new Object[]{result.rows(), result.execution()};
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

  @Override
  public JSONArray parsePythonReturn(String output, String error) throws Exception { return PythonRows.parse(output, error); }
  @Override
  public JSONArray dealPythonReturn(String output, String error, List<ABCHarnessProgramOutKeyRef> refs,
      UserDataPermission permission) throws Exception {
    return QueryPermissions.mask(PythonRows.parse(output, error), QuerySourceAnalysis.fromStoredSources(refs), permission);
  }
}
