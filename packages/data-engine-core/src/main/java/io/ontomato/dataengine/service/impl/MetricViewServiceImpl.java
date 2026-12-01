package io.ontomato.dataengine.service.impl;

import io.ontomato.dataengine.service.authorization.CapabilityDefinitions;
import io.ontomato.dataengine.service.authorization.DefinitionFirstPublication;
import io.ontomato.dataengine.service.authorization.DefinitionFirstPublication.Selection;
import io.ontomato.dataengine.service.authorization.AuthorizationService.Create;
import io.ontomato.dataengine.service.authorization.AuthorizationService.ObjectAccess;
import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.Kind;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.DefinitionState;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.OwnerFacts;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.Verb;
import static io.ontomato.dataengine.service.authorization.CapabilityDefinitions.access;

import io.ontomato.dataengine.service.ExecutedQueryTracker;
import io.ontomato.dataengine.service.FunctionDefinitionWriter;
import io.ontomato.dataengine.service.FunctionPackageExecution;
import io.ontomato.dataengine.service.OntologyQueryService;
import io.ontomato.dataengine.service.PythonExecuteService;
import io.ontomato.dataengine.service.QueryAccessService;
import io.ontomato.dataengine.service.WorkflowPendingQuery;
import io.ontomato.dataengine.service.ExecutionTarget;
import io.ontomato.dataengine.service.FunctionCodeExplanationService;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONWriter.Feature;
import io.ontomato.dataengine.bean.PythonExecuteResult;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.bean.function.ReturnDef;
import io.ontomato.dataengine.bean.metricView.MetricView;
import io.ontomato.dataengine.bean.metricView.MetricViewBinding;
import io.ontomato.dataengine.service.MetricViewBindings;
import io.ontomato.dataengine.service.FunctionForm;
import io.ontomato.dataengine.service.MetricViewForm;
import io.ontomato.dataengine.service.OwnerFieldRefusal;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.ontomato.dataengine.service.PanelFormFields;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import java.util.Objects;
import io.ontomato.dataengine.bean.metricView.MetricViewContent;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.dao.KnowledgeDao;
import io.ontomato.dataengine.dao.MetricViewDao;
import io.ontomato.dataengine.dao.MetricViewStatusWriter;
import io.ontomato.dataengine.dataAdapter.DslRowLimit;
import io.ontomato.dataengine.service.ABCProgramService;
import io.ontomato.dataengine.service.AdminService;
import io.ontomato.dataengine.service.BackendSessionEntrance;
import io.ontomato.dataengine.service.BusinessConfigService;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.MetricViewService;
import io.ontomato.dataengine.service.MetricRecall;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.SubjectReference;
import io.ontomato.dataengine.service.SubjectValueResolver;
import io.ontomato.dataengine.service.ParameterForms;
import io.ontomato.dataengine.schedules.ScheduleJson;
import io.ontomato.dataengine.service.SessionCancelledException;
import io.ontomato.dataengine.service.agent.OntologyGenerationPrompts;
import io.ontomato.dataengine.service.agent.OntologyGenerationService;
import io.ontomato.dataengine.service.agent.AgentJson;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import io.ontomato.dataengine.util.DBSchemaUtil;
import io.ontomato.dataengine.util.SystemUtils;
import io.ontomato.dataengine.util.ZipBundleUtil;
import jakarta.annotation.PostConstruct;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.annotation.Lazy;
import org.springframework.stereotype.Service;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

@Slf4j
@Service
public class MetricViewServiceImpl implements MetricViewService {

  @Autowired private MetricViewDao metricViewDao;
  @Autowired private MetricViewStatusWriter metricViewStatusWriter;
  @Autowired private CapabilityDefinitions definitions;
  @Autowired private DefinitionFirstPublication firstPublication;

  @Autowired private FunctionDao functionDao;

  @Autowired private BusinessConfigService businessConfigService;

  @Autowired private SubjectValueResolver subjectValues;
  @Autowired private WorkflowPendingQuery pending;

  @Autowired private KnowledgeDao knowledgeDao;

  @Autowired private AdminService adminService;
  @Autowired(required = false) private FunctionCodeExplanationService explanationService;
  @Autowired private FunctionDraftExplanation draftExplanations;

  @Autowired private ABCProgramService abcProgramService;
  @Autowired @Lazy private OntologyQueryService ontologyQueryService;
  @Autowired private PythonExecuteService pythonExecuteService;
  @Autowired(required = false) private ExecutedQueryTracker executedQueryTracker;

  @Autowired private LangService langService;

  @Autowired private OntologyGenerationService generationService;

  @Autowired private PlatformTransactionManager transactionManager;


  @PostConstruct
	public void initService() {
		// Periodically clean up unpublished metricViews from 12 hours ago
		new Thread(new Runnable() {
			@Override
			public void run() {
				Long timeoutTimeRange = 12 * 60 * 60 * 1000L;
				while (true) {
					try {
						Long now = System.currentTimeMillis();
						List<Object[]> oList = metricViewDao.queryList(MetricView.STATUS_PENDING_REVIEW, null, null, null);
						for (Object[] o : oList) {
							MetricView metricView = (MetricView)o[0];
							if (!metricView.isAdopted() && !MetricView.ORIGIN_SYSTEM.equals(metricView.getOrigin())) {
								if (now - metricView.getModifyTimestamp() > timeoutTimeRange) {
									metricViewDao.delete(metricView.getId(), metricView.getDomainId());
								}
							}
						}
					} catch (Exception e) {
						log.error(e.getMessage(), e);
					}
					try {
						Thread.sleep(60000L);
					} catch (Exception e) {}
				}
			}
		}).start();
	}

  @Override
  public MetricView generateFromNatureLanguage(
      String question, String lang, String domainId, boolean persistence, Selection publication) throws Exception {
    var subject = definitions.current();
    definitions.require(subject, new Create(Kind.METRIC));
    if (persistence) firstPublication.requireSelection(publication);
    Map<String, Object> jsonRule = generationService.authorizedRule(adminService.getJSONRule(domainId), domainId);
    List<Map<String, Object>> classDefs = (List<Map<String, Object>>) jsonRule.get("classDef");
    String port =
        businessConfigService
                .getRuntimeWholeConfig(domainId)
                .getJSONObject("server")
                .getInteger("port")
            + "";

    String sessionId = UUID.randomUUID().toString();

    String userMessage =
        OntologyGenerationPrompts.getMetricViewMakerUserMessage(
            question,
            port,
            knowledgeDao,
            businessConfigService,
            lang,
            langService,
            jsonRule,
            domainId);
    try (var generation =
        generationService.generateMetricView(sessionId, userMessage, lang, domainId)) {
      JSONObject envelope = generation.result();
      if (!(envelope.get("files") instanceof List<?>)) throw new IllegalArgumentException("files: expected JSONArray of {path, content}; supply this field with its declared JSON type");
      if (!(envelope.get("name") instanceof String)) throw new IllegalArgumentException("name: expected String; supply this field with its declared JSON type");
      if (!(envelope.get("logic") instanceof String)) throw new IllegalArgumentException("logic: expected String; supply this field with its declared JSON type");
      List<FunctionFile> files = FunctionPackage.parseFilesInput(envelope.get("files"));
      List<Parameter> parameters = envelope.get("parameters") == null
          ? new ArrayList<>() : envelope.getList("parameters", Parameter.class);
      String name = envelope.getString("name");
      String logic = envelope.getString("logic");
      String explanationRef = envelope.getString("explanationRef");

      Function function = new Function();
      function.setOrigin(Function.ORIGIN_USER);
      function.setOperation(Function.OPERATION_READ);
      function.setDomainId(domainId);
      function.setName(name);
      function.setParameters(parameters);
      function.setFiles(FunctionPackage.accept(files, parameters, lang));
      function.setLogic(logic);

      ReturnDef returnDef = new ReturnDef();
      returnDef.setIsVoid(false);
      returnDef.setColumnLabels(envelope.getJSONObject("columnLabels"));
      function.setReturnDef(returnDef);

      Owner owner = new Owner(subject.identity().userId(), domainId);
      if (FunctionPackage.isPureDsl(function.getFiles(), function.getParameters())) {
        var det = FunctionPackage.buildPureDslExplanation(
            function.getFiles(), returnDef.getColumnLabels(), classDefs, lang);
        FunctionDefinitionWriter.applyDeterministicExplanation(function, det);
      } else if (explanationService != null) {
        var explained = explanationRef == null || explanationRef.isBlank()
            ? explanationService.explainDraft(Function.OPERATION_READ, function.getFiles(), parameters,
                returnDef.getColumnLabels(), owner, lang)
            : explanationService.loadVerifiedExplanation(explanationRef, Function.OPERATION_READ,
                function.getFiles(), returnDef.getColumnLabels(), owner);
        explanationRef = explained.explanationRef();
        function.setCodeSegments(explained.codeSegments());
        function.setBusinessMeaning(explained.businessMeaning());
        function.setCodeHash(explained.codeHash());
        function.setExplanationVersion(explained.explanationVersion());
        FunctionDefinitionWriter.applyReadSourceAnalysis(function, explained.sourceAnalysis());
        // Persistence verifies the same evidence against the original requested labels.
        if (persistence) function.getReturnDef().setColumnLabels(envelope.getJSONObject("columnLabels"));
      }

      String verifiedRef = explanationRef;
      MetricView metricView = generateFromFunction(function);
      if (!persistence) metricView.setExplanationRef(verifiedRef);
      metricView.setStatus(MetricView.STATUS_PUBLISHED);
      Set<String> matchQuestions = new HashSet<String>();
      matchQuestions.add(question);
      metricView.setMatchQuestions(matchQuestions);
      return generation.settle(
          () -> {
            if (persistence) {
              return save(metricView, verifiedRef, lang, publication);
            }
            return metricView;
          });
    }
  }

  @Override
	public MetricView generateFromFunction(Function function) {
		MetricView metricView = new MetricView();
		metricView.setName(function.getName());
		metricView.setOrigin(function.getOrigin());
		metricView.setFunction(function);
		metricView.setStatus(MetricView.STATUS_PENDING_REVIEW);
		metricView.setDomainId(function.getDomainId());
        metricView.setBindings(new ArrayList<>());
		return metricView;
	}

  @Override
  public MetricView save(MetricView metric, String lang) {
    return save(metric, null, lang, null);
  }

  @Override
  public MetricView save(MetricView metric, String lang, Selection publication) {
    return save(metric, null, lang, publication);
  }

  @Override
  public MetricView save(MetricView metric, String explanationRef, String lang, Selection publication) {
    return new TransactionTemplate(transactionManager).execute(status ->
        persist(metric, WriteKind.SAVE, lang, definitions.current(), publication, null, explanationRef));
  }

  @Override
  public MetricView saveAdoptedCandidate(MetricView metric, User user, String lang) {
    return saveAdoptedCandidate(metric, user, null, lang);
  }

  @Override
  public MetricView saveAdoptedCandidate(MetricView metric, User user, String explanationRef, String lang) {
    metric.setDomainId(user.getDomainId());
    metric.setCreatedBy(user.getId());
    metric.setStatus(MetricView.STATUS_PENDING_REVIEW);
    return new TransactionTemplate(transactionManager).execute(status -> persist(metric, WriteKind.ADOPTION, lang, definitions.subject(user), null, null, explanationRef));
  }

  @Override
  public MetricView publishWorkflowMetric(MetricView metric, String lang) {
    return new TransactionTemplate(transactionManager).execute(status -> persist(metric, WriteKind.WORKFLOW_PUBLICATION, lang, null, null, null, null));
  }

  @Override
  public MetricView insertDomainConfig(MetricView metric, String brief, String vector,
      List<DomainConfigBinding> bindings, String lang) {
    metric.setBindings(bindings.stream().map(DomainConfigBinding::binding).toList());
    return persist(metric, WriteKind.DOMAIN_CONFIG, lang, null, null, new DomainConfigData(brief, vector, bindings), null);
  }

  private enum WriteKind { SAVE, STATUS, IMPORT, ADOPTION, WORKFLOW_PUBLICATION, DOMAIN_CONFIG }

  private enum BindingErrorField { NONE, COLLECTION, ITEM }

  private record DomainConfigData(String brief, String vector, List<DomainConfigBinding> bindings) {}

  private MetricView persist(MetricView metric, WriteKind kind, String lang, SubjectContext actor, Selection publication) {
    return persist(metric, kind, lang, actor, publication, null, null);
  }

  private MetricView persist(MetricView metric, WriteKind kind, String lang, SubjectContext actor,
      Selection publication, DomainConfigData domainConfig, String explanationRef) {
    String domain = Objects.requireNonNull(metric.getDomainId(), "Current domain is required");
    MetricView previous = null;
    if (kind == WriteKind.DOMAIN_CONFIG) {
      if (metricViewDao.exists(metric.getId()))
        throw new IllegalArgumentException("MetricView ID is already in use");
    } else if (metric.getId() != null) {
      if (kind != WriteKind.STATUS) metricViewDao.lock(metric.getId(), domain);
      previous = queryById(metric.getId(), domain);
      if (previous == null && (kind != WriteKind.IMPORT || metricViewDao.exists(metric.getId())))
        throw new OwnerRefusal("METRIC_VIEW_NOT_FOUND", langService.get(lang, "MetricView.notFound"));
      if (previous != null && actor != null) definitions.require(actor, access(previous, Verb.EDIT));
      if (previous != null && MetricView.ORIGIN_SYSTEM.equals(previous.getOrigin()))
        throw new OwnerRefusal("METRIC_VIEW_SYSTEM", "Cannot modify a system MetricView");
    }
    if (previous == null && actor != null) definitions.require(actor, new Create(Kind.METRIC));
    boolean published = MetricView.STATUS_PUBLISHED.equals(metric.getStatus());
    boolean everPublished = previous != null
        && (previous.isPreviouslyPublished() || MetricView.STATUS_PUBLISHED.equals(previous.getStatus()));
    boolean firstPublish = actor != null && kind != WriteKind.IMPORT && published && !everPublished;
    if (firstPublish) firstPublication.requireSelection(publication);
    if (kind != WriteKind.DOMAIN_CONFIG) metric.setPreviouslyPublished(everPublished || published);
    if (kind != WriteKind.WORKFLOW_PUBLICATION) {
      var source = previous == null ? null : previous.getWorkflowSource();
      if (previous != null && previous.isWorkflowPending())
        throw new OwnerRefusal("METRIC_VIEW_WORKFLOW_PENDING", "Edit the workflow to change its pending query");
      if (metric.getWorkflowSource() != null && !metric.getWorkflowSource().equals(source))
        throw new OwnerRefusal("METRIC_VIEW_WORKFLOW_SOURCE", "Only workflow publication can assign a metric source");
      metric.setWorkflowSource(source);
    }
    if (metric.getBindings() == null)
      metric.setBindings(previous == null ? new ArrayList<>() : previous.getBindings());
    if (kind != WriteKind.IMPORT && kind != WriteKind.DOMAIN_CONFIG) {
      Set<String> owned = new HashSet<>();
      if (previous != null) for (var binding : previous.getBindings()) owned.add(binding.getId());
      List<MetricViewBinding> bindings = metric.getBindings();
      for (int i = 0; i < bindings.size(); i++)
        if (bindings.get(i).getId() != null && !owned.contains(bindings.get(i).getId()))
          throw new OwnerFieldRefusal("METRIC_VIEW_BINDING_NOT_FOUND", "/bindings/" + i + "/id", "target_unavailable",
              "Metric binding not found");
    }
    Function function = Objects.requireNonNull(metric.getFunction(), "Function is required");
    if (!Function.OPERATION_READ.equals(function.getOperation()))
      throw new OwnerRefusal("METRIC_VIEW_FUNCTION_INVALID", "MetricView requires a read Function");
    FunctionForm.requireValidParametersForOperation(function, "/function");
    Function storedFunction = null;
    if (function.getId() != null) {
      if (kind != WriteKind.DOMAIN_CONFIG) functionDao.lock(function.getId());
      storedFunction = functionDao.queryById(function.getId());
      if (storedFunction == null && kind != WriteKind.IMPORT)
        throw new OwnerRefusal("METRIC_VIEW_FUNCTION_INVALID", "Function not found");
      if (storedFunction != null && (!domain.equals(storedFunction.getDomainId()) || !Function.OPERATION_READ.equals(storedFunction.getOperation())))
        throw new OwnerRefusal("METRIC_VIEW_FUNCTION_INVALID", "Read Function not found");
      if (storedFunction != null) {
        if (actor != null && (previous == null || !storedFunction.getId().equals(previous.getFunction().getId())))
          definitions.require(actor, access(storedFunction, Verb.EDIT));
        function.setCreatedBy(storedFunction.getCreatedBy());
        function.setPublished(storedFunction.isPublished());
        function.setOrigin(storedFunction.getOrigin());
        function.setCreateTimestamp(storedFunction.getCreateTimestamp());
      }
    }
    if (function.getId() == null) {
      function.setCreatedBy(actor == null ? metric.getCreatedBy() : actor.identity().userId());
      // This implementation belongs to the metric. It does not publish a separate read-function grant.
      function.setPublished(false);
    }
    function.setDomainId(domain);
    List<MetricView> sharing = function.getId() == null ? List.of() : queryList(null, function.getId(), null, domain);
    boolean explanationRequiredForPublish = published
        || (previous != null && MetricView.STATUS_PUBLISHED.equals(previous.getStatus()))
        || (storedFunction != null && storedFunction.isPublished())
        || sharing.stream().anyMatch(other -> !Objects.equals(other.getId(), metric.getId())
            && MetricView.STATUS_PUBLISHED.equals(other.getStatus()));
    prepareMetricFunctionExplanation(function, storedFunction, kind, explanationRequiredForPublish,
        explanationRef, actor, domain, lang);
    if (function.getOrigin() == null) function.setOrigin(Function.ORIGIN_USER);
    validateBindings(function, metric.getBindings(),
        kind == WriteKind.DOMAIN_CONFIG ? BindingErrorField.ITEM : BindingErrorField.COLLECTION);
    validateSubjectReferences(function, metric.getBindings(), true);
    for (MetricView other : sharing)
      if (!Objects.equals(other.getId(), metric.getId())) {
        if (actor != null && kind != WriteKind.STATUS) definitions.require(actor, access(other, Verb.EDIT));
        validateBindings(function, other.getBindings(), BindingErrorField.NONE);
        validateSubjectReferences(function, other.getBindings(), false);
      }
    if (kind == WriteKind.DOMAIN_CONFIG) {
      return metricViewDao.insertDomainConfig(metric, domainConfig.brief(), domainConfig.vector(), domainConfig.bindings());
    }
    metric.setOrigin(previous == null ? MetricView.ORIGIN_USER : previous.getOrigin());
    metric.setCreateTimestamp(previous == null ? null : previous.getCreateTimestamp());
    metric.setAdopted(kind == WriteKind.ADOPTION || previous != null && previous.isAdopted());
    String subject = actor == null ? null : actor.identity().userId();
    metric.setCreatedBy(previous == null ? actor == null ? metric.getCreatedBy() : subject : previous.getCreatedBy());
    metric.setReviewedBy(published && subject != null ? subject : previous == null ? null : previous.getReviewedBy());
    if (kind == WriteKind.STATUS) {
      metricViewStatusWriter.save(metric);
    } else {
      functionDao.save(function, lang);
      metricViewDao.save(metric);
    }
    if (firstPublish) firstPublication.grantUse(actor, access(metric, Verb.USE).target(), publication);
    if (kind == WriteKind.STATUS) return metric;
    // A shared definition's class projection follows the same edit as its bindings.
    for (MetricView other : sharing) {
      if (Objects.equals(other.getId(), metric.getId())) continue;
      other.setFunction(function);
      metricViewDao.save(other);
    }
    if (kind == WriteKind.SAVE && !explanationRequiredForPublish && actor != null
        && explanationService != null && draftExplanations != null) {
      draftExplanations.schedule(function, new Owner(actor.identity().userId(), domain), lang);
    }
    if (kind == WriteKind.ADOPTION && actor != null
        && explanationService != null && draftExplanations != null
        && FunctionCodeExplanationValidator.ready(function)
        && (function.getCodeSegments() == null || function.getCodeSegments().isEmpty())) {
      draftExplanations.scheduleSegmentsBackfill(function, new Owner(actor.identity().userId(), domain), lang);
    }
    return metric;
  }

  /**
   * Refuse a definition whose subject reference could never resolve.
   *
   * <p>This runs at save, not only at execution: a reference written as {@code {{acount.id}}} is a
   * literal that matches nothing, so the metric would publish happily and then answer "no rows" forever.
   * Catching it while the author is still editing is the difference between a typo and a silent outage.</p>
   */
  private void validateSubjectReferences(Function function, List<MetricViewBinding> bindings, boolean atField) {
    if (function.getParameters() != null) {
      for (Parameter parameter : function.getParameters()) {
        try {
          subjectValues.validate(parameter.getValue());
        } catch (IllegalArgumentException error) {
          throw refusal("METRIC_VIEW_PARAMETER_INVALID", atField ? FUNCTION_PARAMETERS : null,
              "Parameter '" + parameter.getName() + "': " + error.getMessage());
        }
      }
    }
    if (bindings == null) return;
    for (int i = 0; i < bindings.size(); i++) {
      if (bindings.get(i).getParameters() == null) continue;
      try {
        subjectValues.validateValues(bindings.get(i).getParameters());
      } catch (IllegalArgumentException error) {
        throw refusal("METRIC_VIEW_PARAMETER_INVALID", atField ? "/bindings/" + i + "/parameters" : null, error.getMessage());
      }
    }
  }

  private static void validateBindings(Function function, List<MetricViewBinding> bindings, BindingErrorField location) {
    try {
      MetricViewBindings.validate(function, bindings);
    } catch (MetricViewBindings.InvalidBinding error) {
      String field = switch (location) {
        case NONE -> null;
        case COLLECTION -> "/bindings";
        case ITEM -> error.field();
      };
      throw refusal("METRIC_VIEW_BINDING_INVALID", field, error.getMessage());
    }
  }

  /** The metric form's pointers to the embedded Function fields judged by save rules. */
  private static final String FUNCTION_FILES = "/function/files";
  private static final String FUNCTION_PARAMETERS = "/function/parameters";

  private void prepareMetricFunctionExplanation(Function function, Function storedFunction, WriteKind kind,
      boolean explanationRequiredForPublish, String explanationRef, SubjectContext actor, String domain, String lang) {
    if (kind == WriteKind.STATUS) {
      if (explanationRequiredForPublish) {
        FunctionPackage.requireExplanationReady(function, explanationMessage(lang, "Function.publishedNeedsExplanation"));
      }
      return;
    }
    if (kind == WriteKind.WORKFLOW_PUBLICATION) {
      List<FunctionFile> files;
      try {
        files = FunctionPackage.accept(function.getFiles(), function.getParameters(), lang);
      } catch (IllegalArgumentException error) {
        throw new OwnerFieldRefusal("METRIC_VIEW_FILES_INVALID", FUNCTION_FILES, "invalid_object", error.getMessage());
      }
      function.setFiles(files);
      FunctionPackage.requireExplanationReady(function, explanationMessage(lang, "Function.publishedNeedsExplanation"));
      return;
    }
    if (kind == WriteKind.DOMAIN_CONFIG) {
      FunctionDefinitionWriter.prepareForPersistence(function, domainClassDefs(domain), lang);
      return;
    }
    if (kind == WriteKind.IMPORT) {
      boolean trustedImport = actor != null && actor.roles() != null && actor.roles().administrator();
      if (trustedImport) {
        FunctionDefinitionWriter.prepareForPersistence(function, domainClassDefs(domain), lang);
      } else {
        FunctionDefinitionWriter.clearExplanation(function);
        List<FunctionFile> files = FunctionPackage.accept(function.getFiles(), function.getParameters(), lang);
        function.setFiles(files);
        if (FunctionPackage.isPureDsl(files, function.getParameters())) {
          FunctionDefinitionWriter.prepareForPersistence(function, domainClassDefs(domain), lang);
        }
      }
      if (explanationRequiredForPublish && !FunctionCodeExplanationValidator.ready(function))
        throw new OwnerRefusal("FUNCTION_EXPLANATION_REQUIRED", explanationMessage(lang, "Function.publishedNeedsExplanation"));
      return;
    }

    // Normal SAVE / ADOPTION: ignore any untrusted explanation fields from the save request body.
    JSONObject requestedLabels = function.getReturnDef() == null ? null : function.getReturnDef().getColumnLabels();
    FunctionDefinitionWriter.clearExplanation(function);
    List<FunctionFile> files;
    try {
      files = FunctionPackage.accept(function.getFiles(), function.getParameters(), lang);
    } catch (IllegalArgumentException error) {
      throw new OwnerFieldRefusal("METRIC_VIEW_FILES_INVALID", FUNCTION_FILES, "invalid_object", error.getMessage());
    }
    function.setFiles(files);
    String newHash = FunctionPackage.hash(files);

    if (storedFunction != null && Objects.equals(storedFunction.getCodeHash(), newHash)
        && FunctionCodeExplanationValidator.ready(storedFunction)) {
      function.setCodeSegments(storedFunction.getCodeSegments());
      function.setBusinessMeaning(storedFunction.getBusinessMeaning());
      function.setCodeHash(storedFunction.getCodeHash());
      function.setExplanationVersion(storedFunction.getExplanationVersion());
      JSONObject graph = JSON.parseObject(JSON.toJSONString(
          storedFunction.getReturnDef().getSourceAnalysis(), Feature.WriteMapNullValue));
      if (requestedLabels != null && !requestedLabels.isEmpty()) {
        try {
          FunctionPackage.applyLabels(graph, requestedLabels);
        } catch (IllegalArgumentException error) {
          throw new OwnerFieldRefusal("METRIC_VIEW_COLUMN_LABELS_INVALID", "/function/returnDef/columnLabels", "invalid_object", error.getMessage());
        }
      }
      FunctionDefinitionWriter.applyReadSourceAnalysis(function, graph);
    } else if (FunctionPackage.isPureDsl(files, function.getParameters())) {
      try {
        var det = FunctionPackage.buildPureDslExplanation(files, requestedLabels, domainClassDefs(domain), lang);
        FunctionDefinitionWriter.applyDeterministicExplanation(function, det);
      } catch (IllegalArgumentException error) {
        throw new OwnerFieldRefusal("METRIC_VIEW_FILES_INVALID", FUNCTION_FILES, "invalid_object", error.getMessage());
      }
    } else if (explanationRef != null && !explanationRef.isBlank()) {
      if (explanationService == null) {
        throw new IllegalStateException("FunctionCodeExplanationService is not configured");
      }
      Owner owner = new Owner(actor == null ? function.getCreatedBy() : actor.identity().userId(), domain);
      try {
        var explained = explanationService.loadVerifiedExplanation(
            explanationRef, Function.OPERATION_READ, files, requestedLabels, owner);
        function.setCodeSegments(explained.codeSegments());
        function.setBusinessMeaning(explained.businessMeaning());
        function.setCodeHash(explained.codeHash());
        function.setExplanationVersion(explained.explanationVersion());
        FunctionDefinitionWriter.applyReadSourceAnalysis(function, explained.sourceAnalysis());
      } catch (RuntimeException error) {
        throw error;
      } catch (Exception error) {
        throw new IllegalStateException(error.getMessage(), error);
      }
    } else if (explanationRequiredForPublish) {
      throw new OwnerRefusal("FUNCTION_EXPLANATION_REQUIRED", explanationMessage(lang, "Function.publishedNeedsExplanation"));
    }
  }

  private String explanationMessage(String lang, String key) {
    String message = langService == null ? null : langService.get(lang, key);
    if (message == null || message.isBlank() || key.equals(message)) {
      return "Function has not been explained for its current files and cannot be published or executed.";
    }
    return message;
  }

  @SuppressWarnings("unchecked")
  private List<Map<String, Object>> domainClassDefs(String domain) {
    Map<String, Object> rule = adminService == null ? null : adminService.getJSONRule(domain);
    return rule == null ? List.of() : (List<Map<String, Object>>) rule.get("classDef");
  }

  private static OwnerRefusal refusal(String code, String field, String message) {
    return field == null ? new OwnerRefusal(code, message) : new OwnerFieldRefusal(code, field, "invalid_object", message);
  }

  @Override
  public MetricView appendBinding(String id, MetricViewBinding binding, String domainId) {
    return recordMatch(id, null, binding, domainId);
  }

  private MetricView recordMatch(String id, String question, MetricViewBinding binding, String domainId) {
    return new TransactionTemplate(transactionManager).execute(status -> {
      metricViewDao.lock(id, domainId);
      MetricView metric = queryById(id, domainId);
      if (metric == null) throw new IllegalArgumentException("MetricView not found");
      definitions.require(definitions.current(), access(metric, Verb.EDIT));
      if (question != null) metric.getMatchQuestions().add(question.trim());
      if (binding != null) {
        if (binding.getId() != null) throw new IllegalArgumentException("A new binding cannot choose an ID");
        MetricViewBindings.validate(metric.getFunction(), List.of(binding));
        validateSubjectReferences(metric.getFunction(), List.of(binding), false);
        String parameters = AgentJson.canonical(binding.getParameters());
        if (metric.getBindings().stream()
            .anyMatch(existing -> parameters.equals(AgentJson.canonical(existing.getParameters()))))
          return metric;
        metric.getBindings().add(binding);
      }
      MetricViewBindings.validate(metric.getFunction(), metric.getBindings());
      return metricViewDao.save(metric);
    });
  }

  @Override
  public void delete(String id, String domainId, String lang) {
    MetricView metric = queryById(id, domainId);
    if (metric == null) throw new OwnerRefusal("METRIC_VIEW_NOT_FOUND", langService.get(lang, "MetricView.notFound"));
    definitions.require(definitions.current(), access(metric, Verb.EDIT));
    OwnerRefusal refusal = systemDeletionRefusal(metric, lang);
    if (refusal != null) throw refusal;
    metricViewDao.delete(id, domainId);
  }

  @Override
  public String systemDeletionRefusal(String id, String lang, SubjectContext subject) {
    MetricView metric = queryById(id, subject.identity().domainId());
    if (metric == null) throw new OwnerRefusal("METRIC_VIEW_NOT_FOUND", langService.get(lang, "MetricView.notFound"));
    definitions.require(subject, access(metric, Verb.EDIT));
    OwnerRefusal refusal = systemDeletionRefusal(metric, lang);
    return refusal == null ? null : refusal.getMessage();
  }

  private OwnerRefusal systemDeletionRefusal(MetricView metric, String lang) {
    return OwnerRefusal.systemAssetDeletion(metric.getOrigin(), "METRIC_VIEW_SYSTEM",
        () -> langService.get(lang, "MetricView.cannotDeleteSystem"));
  }

  private MetricView hydrate(Object[] tuple, String domainId) {
    return hydrate(tuple, domainId, functionDao.queryById((String) tuple[1]));
  }

  private MetricView hydrate(Object[] tuple, String domainId, Function function) {
    MetricView metric = (MetricView) tuple[0];
    if (!domainId.equals(metric.getDomainId()) || function == null || !domainId.equals(function.getDomainId())
        || !Function.OPERATION_READ.equals(function.getOperation()))
      throw new IllegalStateException("MetricView read Function is missing or belongs to another domain");
    metric.setFunction(function);
    return metric;
  }

  @Override
  public List<MetricView> pendingForRetrieval(String domainId, String cursor, List<String> classes, int limit) {
    return metricViewDao.queryForRetrieval(domainId, "", cursor, classes, limit, true).stream().map(row -> hydrate(row, domainId)).toList();
  }

  @Override
  public List<MetricView> queryForRetrieval(String domainId, String query, String cursor, List<String> classes, int limit) {
    return metricViewDao.queryForRetrieval(domainId, query, cursor, classes, limit, false).stream()
        .map(row -> hydrate(row, domainId)).toList();
  }

  @Override
  public List<MetricRecall> recall(String question, String domainId, double maxDistance, int maxRows) {
    return metricViewDao.recall(question, domainId, maxDistance, maxRows);
  }

  @Override
  public MetricView queryById(String id, String domainId) {
    Objects.requireNonNull(domainId, "Current domain is required");
    Object[] row = metricViewDao.queryById(id, domainId);
    return row == null ? null : hydrate(row, domainId);
  }

  @Override
  public MetricView requireExecutable(String id, User user) {
    MetricView metric = queryById(id, user.getDomainId());
    if (metric == null)
      throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Executable read metric not found");
    requireExecutableState(metric, user);
    return metric;
  }

  private void requireExecutableState(MetricView metric, User user) {
    if (!MetricView.STATUS_PUBLISHED.equals(metric.getStatus())
        && !MetricView.STATUS_PENDING_REVIEW.equals(metric.getStatus()))
      throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Executable read metric not found");
    definitions.require(definitions.subject(user), access(metric, Verb.USE));
  }

  /**
   * Draft-level executability when editing an existing metric: changing a published metric's draft status to UNUSED
   * (or to another status the caller cannot execute) must fail execution rather than relying solely on stored state.
   */
  private boolean executableDraft(MetricView draft, MetricView stored, User user) {
    String status = draft.getStatus();
    if (status == null || MetricView.STATUS_PUBLISHED.equals(status)) return true;
    if (!MetricView.STATUS_PENDING_REVIEW.equals(status)) return false;
    var storedAccess = access(stored, Verb.USE);
    var facts = storedAccess.ownerFacts();
    return definitions.allows(definitions.subject(user), new ObjectAccess(storedAccess.target(), Verb.USE,
        new OwnerFacts(facts.ownerId(), DefinitionState.DRAFT, facts.coauthorIds())));
  }

  @Override
  public List<MetricView> findAdoptedCandidatesByCreatorAndCodeHash(String domainId, String createdBy, String codeHash) {
    Objects.requireNonNull(domainId, "Current domain is required");
    if (createdBy == null || codeHash == null) return List.of();
    var rows = metricViewDao.findAdoptedCandidatesByCreatorAndCodeHash(domainId, createdBy, codeHash);
    List<MetricView> result = new ArrayList<>(rows.size());
    for (Object[] row : rows) {
      result.add(hydrate(row, domainId));
    }
    return result;
  }

  @Override
  public List<MetricView> queryList(String status, String functionId, String className, String domainId) {
    Objects.requireNonNull(domainId, "Current domain is required");
    var rows = metricViewDao.queryList(status, functionId, className, domainId);
    Set<String> functionIds = new HashSet<>();
    for (Object[] row : rows) {
      String id = (String) row[1];
      if (id != null) functionIds.add(id);
    }
    var functions = functionDao.queryByIds(functionIds);
    return rows.stream().map(row -> hydrate(row, domainId, functions.get((String) row[1]))).toList();
  }

  @Override
  public long count(String status, String functionId, String className, String origin, SubjectContext subject) {
    var domainId = subject.identity().domainId();
    Objects.requireNonNull(domainId, "Current domain is required");
    return metricViewDao.countCandidates(status, functionId, className, origin, domainId).stream()
        .filter(metric -> definitions.canRead(subject, access(metric, Verb.USE))).count();
  }

  @Override
  public JSONObject form(JSONObject request, String lang, SubjectContext subject) {
    String domainId = subject.identity().domainId();
    JSONObject target = request.getJSONObject("target");
    if (target == null) throw new IllegalArgumentException("target is required");
    String kind = target.getString("kind");
    boolean existing;
    MetricView metric;
    if ("object".equals(kind)) {
      if (!"platform:MetricView".equals(target.getString("objectType")))
        throw new IllegalArgumentException("target.objectType: expected platform:MetricView");
      String primaryKey = target.getString("primaryKey");
      if (primaryKey == null || primaryKey.isBlank())
        throw new IllegalArgumentException("target.primaryKey: expected a metric id");
      metric = queryById(primaryKey, domainId);
      if (metric == null) throw new OwnerRefusal("METRIC_VIEW_NOT_FOUND", langService.get(lang, "MetricView.notFound"));
      definitions.requireRead(subject, access(metric, Verb.USE));
      existing = true;
    } else if ("draft".equals(kind)) {
      definitions.require(subject, new Create(Kind.METRIC));
      metric = MetricViewForm.defaults().to(MetricView.class);
      metric.setDomainId(domainId);
      metric.getFunction().setDomainId(domainId);
      existing = false;
    } else {
      throw new IllegalArgumentException("target.kind: expected object or draft");
    }
    JSONObject values = request.getJSONObject("values");
    // A stored metric and a refresh carry no verdict; an incoming draft is checked and its errors returned with it.
    List<ObjectNode> errors = List.of();
    JSONObject current = PanelFormFields.definitionValues(metric, !existing);
    FunctionForm.labelColumnsFromAnalysis(current.getJSONObject("function"));
    if (values == null) {
      values = current;
    } else {
      // Submitted values are laid over the current definition: a field a draft leaves out keeps its value.
      values = PanelFormFields.withDraft(current, values);
      if (request.get("changedField") == null) errors = MetricViewForm.fieldErrors(values);
    }
    String readOnlyReason = null;
    if (metric.isWorkflowPending()) readOnlyReason = langService.get(lang, "PanelForm.readOnly.workflowPending");
    else if (MetricView.ORIGIN_SYSTEM.equals(metric.getOrigin()))
      readOnlyReason = langService.get(lang, "MetricView.cannotModifySystem");
    return MetricViewForm.describe(values, errors, readOnlyReason, lang, langService);
  }

  @Override
  public List<StatusResult> setStatus(String domainId, List<String> ids, String status, String lang, Selection publication) {
    if (ids == null || ids.isEmpty())
      throw new OwnerRefusal("METRIC_VIEW_STATUS_INVALID", "ids: expected at least one metric id");
    MetricViewStatusWriter.requireStatus(status);
    var subject = definitions.current();
    List<StatusResult> results = new ArrayList<>();
    for (String id : new LinkedHashSet<>(ids)) {
      try {
        MetricView saved = new TransactionTemplate(transactionManager).execute(transaction -> {
          metricViewDao.lock(id, domainId);
          MetricView metric = queryById(id, domainId);
          if (metric == null) throw new OwnerRefusal("METRIC_VIEW_NOT_FOUND", langService.get(lang, "MetricView.notFound"));
          metric.setStatus(status);
          return persist(metric, WriteKind.STATUS, lang, subject, publication);
        });
        results.add(new StatusResult(id, saved, null, null));
      } catch (CapabilityDefinitions.Denied refusal) {
        results.add(new StatusResult(id, null, new OwnerRefusal(refusal.code(), refusal.getReason()), null));
      } catch (ResponseStatusException error) {
        throw error;
      } catch (OwnerRefusal refusal) {
        results.add(new StatusResult(id, null, refusal, null));
      } catch (Exception error) {
        results.add(new StatusResult(id, null, null, failureMessage(error)));
      }
    }
    return results;
  }

  private static String failureMessage(Exception error) {
    String message = error.getMessage();
    if (message == null || message.isBlank()) return error.getClass().getName();
    return message;
  }

  @Override
  public List<MetricView> find(String question, String className, String domainId) {
    return metricViewDao.find(question, className, 10, 0, domainId).stream().map(row -> hydrate(row, domainId)).toList();
  }

  @Override
  public byte[] exportMetricViews(String domainId, String lang) throws Exception {
    var subject = definitions.current();
    var readable = queryList(null, null, null, domainId).stream()
        .filter(metric -> definitions.canRead(subject, access(metric, Verb.USE))).toList();
    return ZipBundleUtil.zip("metricViews.json", JSON.toJSONString(readable, Feature.WriteMapNullValue).getBytes(StandardCharsets.UTF_8));
  }

  @Override
  public JSONObject importMetricViews(byte[] zipData, String lang) throws Exception {
    JSONArray array = JSON.parseArray(new String(ZipBundleUtil.unzipFirstJson(zipData), StandardCharsets.UTF_8));
    String domain = Objects.requireNonNull(SystemUtils.getCurUser().getDomainId(), "Current domain is required");
    var subject = definitions.current();
    JSONArray failures = new JSONArray();
    int successCount = 0;
    for (int i = 0; i < array.size(); i++) {
      JSONObject item = null;
      try {
        if (!(array.get(i) instanceof JSONObject)) throw new IllegalArgumentException("items[" + i + "]: expected a MetricView object");
        item = array.getJSONObject(i);
        if (item.containsKey("type")) throw new IllegalArgumentException("Legacy MetricView bundles require conversion before import");
        Function acceptedFunction = Function.fromAsset(item);
        MetricView metric = item.to(MetricView.class);
        metric.setFunction(acceptedFunction);
        metric.setDomainId(domain);
        new TransactionTemplate(transactionManager).execute(status -> persist(metric, WriteKind.IMPORT, lang, subject, null));
        successCount++;
      } catch (Exception error) {
        failures.add(JSONObject.of("index", i, "id", item == null ? null : item.getString("id"), "message", error.getMessage()));
      }
    }
    return JSONObject.of("success", failures.isEmpty(), "successCount", successCount, "failureCount", failures.size(), "failures", failures);
  }

  @Override
	public MetricViewContent test(MetricView metricView, String lang, User user, UserDataPermission permission, int timeoutMinutes) throws Exception {
        return test(metricView,lang,user,permission,timeoutMinutes,ExecutionTarget.LIVE);
    }
    @Override
    public MetricViewContent test(MetricView metricView,String lang,User user,UserDataPermission permission,int timeoutMinutes,ExecutionTarget target) throws Exception {
        MetricView stored = metricView.getId() == null ? null : queryById(metricView.getId(), user.getDomainId());
        if (stored == null && metricView.getId() != null)
            throw new OwnerRefusal("METRIC_VIEW_NOT_FOUND", langService.get(lang, "MetricView.notFound"));
        requireTrial(user, stored);
        metricView = validateDraftDomain(metricView, user.getDomainId(), stored, lang);
        var result = executeTrial(metricView, stored, null, new JSONObject(), lang, user, permission,
            timeoutMinutes, target, false);
        return generateContent((JSONArray) result[0], (PythonExecuteResult) result[1],
            metricView.getName(), metricView, lang);
	}

private MetricViewContent generateContent(JSONArray rows, PythonExecuteResult execution, String question, MetricView metricView, String lang) {
		int maxSize = 100;
		MetricViewContent metricViewContent = new MetricViewContent();
		Function function = metricView.getFunction();
		
		String md = "";
		md += "# " + function.getName() + "\n";
		md += question + "\n";
		Set<String> titles = new HashSet<String>();
		for (int i = 0; i < rows.size() && i < maxSize; i++) {
			JSONObject row = rows.getJSONObject(i);
			Set<String> keys = row.keySet();
			titles.addAll(keys);
		}
		for (String title : titles) {
			md += "| " + title + " ";
		}
		md += "|\n";
		for (int i = 0; i < titles.size(); i++) {
			md += "| --- ";
		}
		md += "|\n";
		for (int i = 0; i < rows.size() && i < maxSize; i++) {
			JSONObject row = rows.getJSONObject(i);
			for (String title : titles) {
				Object value = row.get(title);
				md += "| " + value + " ";
			}
			md += "|\n";
		}
		if (rows.size() > maxSize) {
			for (int i = 0; i < titles.size(); i++) {
				md += "| ... ";
			}
			md += "|\n";
			md += langService.get(lang, "QuestionCard.totalNum") + ": " + rows.size() + ", " + langService.get(lang, "QuestionCard.showNum") + maxSize + ", " + langService.get(lang, "QuestionCard.canGetByUrl") + ".\n";
		}
		JSONObject answerPayload = new JSONObject();
		answerPayload.put("answer", rows);
		execution.markCompleteness(answerPayload);
		if (answerPayload.containsKey(DslRowLimit.TRUNCATED)) {
			md += "\n> " + answerPayload.getString(DslRowLimit.TRUNCATION_HINT) + "\n";
		}
		metricViewContent.setMd(md);
		
		metricViewContent.setOriginQuestion(metricView.getOriginQuestion());
		metricViewContent.setOriginCheckResult(metricView.getOriginCheckResult());
		
		List<String> parameterInstanceDesc = new ArrayList<String>();
		for (Parameter parameter : function.getParameters()) {
			parameterInstanceDesc.add(langService.get(lang, "QuestionCard.originCondition") + "[" + parameter.getSample() + "], " + langService.get(lang, "QuestionCard.replaceTo") + ": " + parameter.getValue());
		}
		metricViewContent.setParameterInstanceDesc(parameterInstanceDesc);

		return metricViewContent;
	}

  @Override
  public Object[] execute(String id, String bindingId, JSONObject param, JSONObject parameterTexts, String lang, User user, UserDataPermission permission, int timeoutMinutes) throws Exception {
    return execute(id,bindingId,param,parameterTexts,lang,user,permission,timeoutMinutes,ExecutionTarget.LIVE);
  }
  @Override
  public Object[] execute(String id,String bindingId,JSONObject param,JSONObject parameterTexts,String lang,User user,UserDataPermission permission,int timeoutMinutes,ExecutionTarget target) throws Exception {
    MetricView metric = requireExecutable(id, user);
    JSONObject values = param == null ? new JSONObject() : new JSONObject(param);
    if (parameterTexts != null) {
      var definitions = metric.getFunction().getParameters().stream()
          .filter(parameter -> parameterTexts.containsKey(parameter.getName())).toList();
      if (definitions.size() != parameterTexts.size())
        throw new IllegalArgumentException("Parameters must match the metric definition exactly");
      var parsed = ParameterForms.interactive(
          definitions, ScheduleJson.JSON.valueToTree(parameterTexts),
          Map.of(), List.of(), lang);
      if (!parsed.errors().isEmpty())
        throw new IllegalArgumentException(parsed.errors().get(0).path("message").asText());
      values.putAll(parsed.values());
    }
    return executeDefinition(metric, bindingId, values, lang, user, permission, timeoutMinutes, target);
  }

  @Override
  public Object[] testExecute(MetricView metric, String bindingId, JSONObject param, String lang, User user, UserDataPermission permission, int timeoutMinutes) throws Exception {
    return testExecute(metric,bindingId,param,lang,user,permission,timeoutMinutes,ExecutionTarget.LIVE);
  }
  @Override
  public Object[] testExecute(MetricView metric,String bindingId,JSONObject param,String lang,User user,UserDataPermission permission,int timeoutMinutes,ExecutionTarget target) throws Exception {
    if (metric == null) throw new IllegalArgumentException("MetricView not found");
    MetricView stored = null;
    if (metric.getId() != null) {
      stored = queryById(metric.getId(), user.getDomainId());
      if (stored == null) throw new OwnerRefusal("METRIC_VIEW_NOT_FOUND", langService.get(lang, "MetricView.notFound"));
      requireExecutableState(stored, user);
      if (!executableDraft(metric, stored, user))
        throw new OwnerRefusal("METRIC_VIEW_NOT_EXECUTABLE", "Executable read metric not found");
    } else if (!MetricView.STATUS_PUBLISHED.equals(metric.getStatus())) {
      throw new OwnerRefusal("METRIC_VIEW_NOT_EXECUTABLE", "Executable read metric not found");
    }
    requireTrial(user, stored);
    metric = validateDraftDomain(metric, user.getDomainId(), stored, lang);
    return executeTrial(metric, stored, bindingId, param, lang, user, permission, timeoutMinutes, target, true);
  }

  private Object[] executeTrial(MetricView metric, MetricView stored, String bindingId, JSONObject param,
      String lang, User user, UserDataPermission permission, int timeoutMinutes, ExecutionTarget target,
      boolean resolveBindings) throws Exception {
    if (metric.isWorkflowPending()) return executePending(metric, bindingId, param, lang, user, permission, target);
    Function function = metric.getFunction();
    List<FunctionFile> files = FunctionPackage.accept(function.getFiles(), function.getParameters(), lang);
    String domain = user.getDomainId();
    Function storedFunction = stored != null ? stored.getFunction()
        : function.getId() == null ? null : functionDao.queryById(function.getId());
    if (resolveBindings) validateBindings(function, metric.getBindings(), BindingErrorField.NONE);
    JSONObject values = resolveBindings ? subjectValues.metricParameters(metric, bindingId, param, user)
        : subjectValues.resolveValues(MetricViewBindings.values(function), user);
    MetricViewBindings.validateValues(function, values);
    String runId = UUID.randomUUID().toString();
    if (storedFunction != null && domain.equals(storedFunction.getDomainId())
        && Function.OPERATION_READ.equals(storedFunction.getOperation())
        && Objects.equals(storedFunction.getCodeHash(), FunctionPackage.hash(files))
        && FunctionCodeExplanationValidator.ready(storedFunction)) {
      Function execution = MetricViewBindings.executionFunction(function, values);
      execution.setDomainId(domain);
      execution.setFiles(files);
      execution.setCodeSegments(storedFunction.getCodeSegments());
      execution.setBusinessMeaning(storedFunction.getBusinessMeaning());
      execution.setCodeHash(storedFunction.getCodeHash());
      execution.setExplanationVersion(storedFunction.getExplanationVersion());
      execution.setReturnDef(storedFunction.getReturnDef());
      return abcProgramService.execute(runId, execution, user.getId(), permission, target.sandboxId(),
          lang, timeoutMinutes, domain, new ABCProgramService.ExecutionContext(null, null, target));
    }
    var access = new QueryAccessService.Access(user, permission, null, null, null).withTarget(target);
    var result = FunctionPackageExecution.executeOneShot(runId, files, values, null, access, lang,
        timeoutMinutes, ontologyQueryService, pythonExecuteService, executedQueryTracker, explanationService);
    return new Object[]{result.rows(), result.execution()};
  }

  private void requireTrial(User user, MetricView stored) {
    var subject = definitions.subject(user);
    if (stored == null) definitions.require(subject, new Create(Kind.METRIC));
    else definitions.require(subject, access(stored, Verb.EDIT));
  }

  private Object[] executeDefinition(MetricView metric, String bindingId, JSONObject param, String lang, User user,
                                     UserDataPermission permission, int timeoutMinutes, ExecutionTarget target) throws Exception {
    if (metric.isWorkflowPending()) return executePending(metric, bindingId, param, lang, user, permission, target);
    Function function = metric.getFunction();
    function.setFiles(FunctionPackage.accept(function.getFiles(), function.getParameters(), lang));
    FunctionCodeExplanationValidator.requireReady(function, domainClassDefs(user.getDomainId()));
    validateBindings(function, metric.getBindings(), BindingErrorField.NONE);
    JSONObject values = subjectValues.metricParameters(metric, bindingId, param, user);
    Function execution = MetricViewBindings.executionFunction(function, values);
    return abcProgramService.execute(UUID.randomUUID().toString(), execution, user.getId(), permission, target.sandboxId(), lang, timeoutMinutes, user.getDomainId(), new ABCProgramService.ExecutionContext(null, null, target));
  }

  private Object[] executePending(MetricView metric, String bindingId, JSONObject params, String lang, User user,
                                  UserDataPermission permission, ExecutionTarget target) throws Exception {
    var result = pending.execute(UUID.randomUUID().toString(), metric, subjectValues.metricParameters(metric, bindingId, params, user),
        new QueryAccessService.Access(user, permission, null, null, null).withTarget(target), lang);
    return new Object[]{result.rows(), result.execution()};
  }

  private MetricView validateDraftDomain(MetricView metric, String domain, MetricView storedMetric, String lang) {
    if (metric.getId() != null) {
      if (storedMetric == null) throw new OwnerRefusal("METRIC_VIEW_NOT_FOUND", langService.get(lang, "MetricView.notFound"));
      if (storedMetric.isWorkflowPending()) return storedMetric;
      Set<String> ids = new HashSet<>();
      for (var binding : storedMetric.getBindings()) ids.add(binding.getId());
      if (metric.getBindings() != null) for (var binding : metric.getBindings())
        if (binding.getId() != null && !ids.contains(binding.getId()))
          throw new OwnerRefusal("METRIC_VIEW_BINDING_NOT_FOUND", "Metric binding not found");
    }
    if (metric.isWorkflowPending()) throw new IllegalArgumentException("Published workflow metric required");
    if (metric.getDomainId() != null && !domain.equals(metric.getDomainId()))
      throw new OwnerRefusal("METRIC_VIEW_NOT_FOUND", langService.get(lang, "MetricView.notFound"));
    Function function = Objects.requireNonNull(metric.getFunction(), "Function is required");
    if (!Function.OPERATION_READ.equals(function.getOperation()))
      throw new OwnerRefusal("METRIC_VIEW_FUNCTION_INVALID", "MetricView requires a read Function");
    FunctionForm.requireValidParametersForOperation(function, "/function");
    if (function.getId() != null) {
      Function stored = functionDao.queryById(function.getId());
      if (stored == null || !domain.equals(stored.getDomainId()) || !Function.OPERATION_READ.equals(stored.getOperation()))
        throw new OwnerRefusal("METRIC_VIEW_FUNCTION_INVALID", "Read Function not found");
    }
    return metric;
  }
}
