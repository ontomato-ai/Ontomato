package io.ontomato.dataengine.service.impl;

import io.ontomato.dataengine.service.authorization.ActionAuthorization;
import io.ontomato.dataengine.service.authorization.AuthorizationService.ActionPath;
import io.ontomato.dataengine.service.authorization.AuthorizationService.Standalone;
import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import io.ontomato.dataengine.service.authorization.AuthorizationService.WorkflowStep;
import io.ontomato.dataengine.service.QueryAccessService;
import io.ontomato.dataengine.service.OntologyQueryService;
import io.ontomato.dataengine.service.ExecutionTarget;
import io.ontomato.dataengine.service.MetricViewBindings;
import io.ontomato.dataengine.service.scheduling.OntologyScheduleReferences;
import java.util.Objects;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONWriter.Feature;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.ontomato.dataengine.bean.PythonExecuteResult;
import io.ontomato.dataengine.bean.action.Action;
import io.ontomato.dataengine.bean.action.BusinessMeaning;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.bean.function.ReturnDef;
import io.ontomato.dataengine.config.ServiceConst;
import io.ontomato.dataengine.core.bean.SimpleUser;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.dao.ActionDao;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.dao.KnowledgeDao;
import io.ontomato.dataengine.schedules.ScheduleJson;
import io.ontomato.dataengine.service.ABCProgramService;
import io.ontomato.dataengine.service.ActionForm;
import io.ontomato.dataengine.service.ActionPreconditionService;
import io.ontomato.dataengine.service.ActionService;
import io.ontomato.dataengine.service.ActionRuntimeGrant;
import io.ontomato.dataengine.service.DataPermissionLookup;
import io.ontomato.dataengine.service.ActionTrialStore;
import io.ontomato.dataengine.service.CapabilityGrantLookup;
import io.ontomato.dataengine.service.FunctionCodeExplanationService;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.FunctionDefinitionWriter;
import io.ontomato.dataengine.service.FunctionReExplainJobService;
import io.ontomato.dataengine.service.IdentitySnapshotLookup;
import io.ontomato.dataengine.service.ActionFunctionAdmission;
import io.ontomato.dataengine.service.AdminService;
import io.ontomato.dataengine.service.BusinessConfigService;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerFieldRefusal;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.PanelFormFields;
import io.ontomato.dataengine.service.ParameterForms;
import io.ontomato.dataengine.service.agent.AgentRuntimeClient;
import io.ontomato.dataengine.service.agent.OntologyAgentAccess;
import io.ontomato.dataengine.service.agent.OntologyGenerationPrompts;
import io.ontomato.dataengine.service.agent.OntologyAgentStore;
import io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner;
import io.ontomato.dataengine.service.agent.OntologyGenerationService;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import io.ontomato.dataengine.util.CodeHashUtil;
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
import java.util.function.Supplier;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

@Slf4j
@Service
public class ActionServiceImpl implements ActionService, ActionRuntimeGrant.Owner {

  @Autowired private AdminService adminService;

  @Autowired private BusinessConfigService businessConfigService;


  @Autowired private ActionDao actionDao;

  @Autowired private FunctionDao functionDao;

  @Autowired(required = false) private FunctionCodeExplanationService explanationService;

  @Autowired(required = false) private FunctionReExplainJobService reExplainJobService;

  @Autowired private KnowledgeDao knowledgeDao;

  @Autowired private ABCProgramService abcProgramService;

  @Autowired private LangService langService;

  @Autowired private ActionTrialStore actionTrials;

  @Autowired private OntologyGenerationService generationService;

  @Autowired private OntologyAgentStore store;

  @Autowired private AgentRuntimeClient runtimeClient;

  @Autowired private OntologyScheduleReferences scheduledReferences;

  @Autowired private ActionPreconditionService preconditions;

  @Autowired private ActionAuthorization authorization;
  @Autowired private OntologyQueryService queries;
  @Autowired private DataPermissionLookup dataPermissions;

  @Autowired private IdentitySnapshotLookup identitySnapshots;

  @Autowired private WorkflowRunResolver workflowRuns;


  @PostConstruct
	public void initService() {
		// Periodically clean up unclaimed candidates older than 12 hours
		new Thread(new Runnable() {
			@Override
			public void run() {
				Long timeoutTimeRange = 12 * 60 * 60 * 1000L;
				while (true) {
					try {
						Long now = System.currentTimeMillis();
						List<Object[]> oList = actionDao.queryList(Action.STATUS_PENDING_REVIEW, null, null, null);
						for (Object[] o : oList) {
							Action action = (Action)o[0];
							if (!action.isAdopted() && !Action.ORIGIN_SYSTEM.equals(action.getOrigin())) {
								if (now - action.getModifyTimestamp() > timeoutTimeRange && !scheduledReferences.referencesAction(action.getId())) {
									actionDao.deleteExpiredCandidate(action.getId(), now - timeoutTimeRange);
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
  public Action generateFromNatureLanguage(
      String question, String lang, String domainId, boolean persistence) throws Exception {
    return generateFromNatureLanguage(question, lang, domainId, persistence, null);
  }

  @Override
  public List<String> exampleRequests(String lang, String domainId) throws Exception {
    Map<String, Object> jsonRule = adminService.getJSONRule(domainId);
    List<Map<String, Object>> classDefs = (List<Map<String, Object>>) jsonRule.get("classDef");
    StringBuilder schema = new StringBuilder();
    int classCount = 0;
    for (Map<String, Object> cls : classDefs) {
      if (classCount++ >= 8) break;
      String className = String.valueOf(cls.get("className"));
      String showName = cls.get("showName") == null ? className : String.valueOf(cls.get("showName"));
      schema.append("- ").append(showName).append(" (").append(className).append(")");
      Object attrs = cls.get("attrs");
      if (attrs instanceof List<?> list && !list.isEmpty()) {
        schema.append(": ");
        int attrCount = 0;
        for (Object item : list) {
          if (attrCount++ >= 6) break;
          Map<String, Object> attr = (Map<String, Object>) item;
          String name = String.valueOf(attr.get("name"));
          String label = attr.get("showName") == null ? name : String.valueOf(attr.get("showName"));
          schema.append(label).append("(").append(name).append("), ");
        }
      }
      schema.append("\n");
    }
    Object relations = jsonRule.get("relationship_rule");
    if (relations instanceof Map<?, ?> map) {
      int relationCount = 0;
      for (Map.Entry<?, ?> entry : map.entrySet()) {
        if (relationCount++ >= 8) break;
        Object value = entry.getValue();
        if (!(value instanceof Map<?, ?> relation)) continue;
        schema.append("- ").append(entry.getKey()).append(": ")
            .append(relation.get("fromclass")).append(" -> ").append(relation.get("toclass")).append("\n");
      }
    }
    String language = lang != null && lang.startsWith("zh") ? "Chinese" : "English";
    String prompt =
        "You help a user try an ontology **write action** generator. Based on the classes and relations below, "
            + "write exactly 3 very short business-like requests a user could type to change data: create, update or delete an object, "
            + "or create or delete a relation. Never ask for queries, lists, counts, dashboards or reports. "
            + "Each must be one sentence, use display names, avoid IDs and technical jargon, and be feasible as one action. "
            + "Vary the wording and the operation across the three examples. "
            + "Return strict JSON only: {\"examples\":[\"...\",\"...\",\"...\"]}. Language: "
            + language
            + ".\n\nClasses:\n"
            + schema;
    String content =
        runtimeClient.modelText(domainId, UUID.randomUUID().toString(), prompt);
    if (content == null || content.isBlank()) return List.of();
    String json = content.trim();
    int start = json.indexOf('{');
    int end = json.lastIndexOf('}');
    if (start >= 0 && end > start) json = json.substring(start, end + 1);
    JSONObject parsed = JSON.parseObject(json);
    JSONArray examples = parsed == null ? null : parsed.getJSONArray("examples");
    List<String> result = new ArrayList<>();
    if (examples != null) {
      for (int i = 0; i < examples.size() && result.size() < 3; i++) {
        String value = examples.getString(i);
        if (value != null && !value.isBlank()) result.add(value.trim());
      }
    }
    return result;
  }

  @Override
  public Action generateFromNatureLanguage(
      String question,
      String lang,
      String domainId,
      boolean persistence,
      JSONObject structuredSpec)
      throws Exception {
    var creator = SystemUtils.getCurUser();
    authorization.requireCreate(authorization.subject(domainId, creator.getId()));
    String businessId = UUID.randomUUID().toString();
    Map<String, Object> jsonRule = generationService.authorizedRule(adminService.getJSONRule(domainId), domainId);
    List<Map<String, Object>> classDefs = (List<Map<String, Object>>) jsonRule.get("classDef");
    String prompt =
        OntologyGenerationPrompts.getActionMakerUserMessage(
            question,
            "",
            knowledgeDao,
            businessConfigService,
            lang,
            langService,
            jsonRule,
            domainId,
            structuredSpec);
    try (var generation =
        generationService.generate("action", businessId, prompt, lang, domainId)) {
      JSONObject envelope = generation.result();
      if (!(envelope.get("files") instanceof List<?>)) throw new IllegalArgumentException("files: expected JSONArray of {path, content}; supply this field with its declared JSON type");
      if (!(envelope.get("name") instanceof String)) throw new IllegalArgumentException("name: expected String; supply this field with its declared JSON type");
      if (!(envelope.get("logic") instanceof String)) throw new IllegalArgumentException("logic: expected String; supply this field with its declared JSON type");
      if (!(envelope.get("classNames") instanceof JSONArray)) throw new IllegalArgumentException("classNames: expected JSONArray; supply this field with its declared JSON type");
      Object rawParams = envelope.containsKey("parameters") ? envelope.get("parameters") : envelope.get("parameterDefs");
      if (!(rawParams instanceof JSONArray defsArray)) throw new IllegalArgumentException("parameters: expected JSONArray; supply this field with its declared JSON type");
      List<FunctionFile> rawFiles = FunctionPackage.parseFilesInput(envelope.get("files"));
      String name = envelope.getString("name");
      String logic = envelope.getString("logic");
      JSONArray classNamesArray = envelope.getJSONArray("classNames");
      if (name == null || name.isBlank()) throw new IllegalArgumentException("name: expected a nonempty string");
      if (logic == null || logic.isBlank()) throw new IllegalArgumentException("logic: expected a nonempty string explaining the program");
      if (classNamesArray == null || classNamesArray.isEmpty()) throw new IllegalArgumentException("classNames: expected a nonempty array of class names");
      List<String> classNames = classNamesArray.toList(String.class);
      List<Parameter> parameterDefs =
          DBSchemaUtil.buildParameters(defsArray.toList(Map.class), classDefs);
      Function function = new Function();
      function.setOrigin(Function.ORIGIN_USER);
      function.setOperation(Function.OPERATION_WRITE);
      function.setDomainId(domainId);
      function.setName(name);
      function.setParameters(parameterDefs);
      function.setFiles(FunctionPackage.accept(rawFiles, parameterDefs, lang));
      function.setLogic(logic);

      ReturnDef returnDef = new ReturnDef();
      returnDef.setIsVoid(true);
      returnDef.setClassNames(classNames);
      function.setReturnDef(returnDef);

      Action action = new Action();
      action.setName(function.getName());
      action.setOrigin(Action.ORIGIN_USER);
      action.setFunction(function);
      action.setStatus(Action.STATUS_PENDING_REVIEW);
      action.setDomainId(domainId);
      action.setSubmissionCriteria(envelope.getJSONObject("submissionCriteria"));
      action.setTarget(envelope.getObject("target", io.ontomato.dataengine.bean.action.ActionTarget.class));
      if (!persistence) actionDao.validateDefinition(action);
      if (explanationService != null) {
        var explained = explanationService.explainFunction(function, lang);
        setExplanation(action, explained.codeHash(), explained.codeSegments(), explained.businessMeaning());
      } else {
        Object[] explain =
            explainCode(
                function.getParameters(),
                FunctionPackage.entryContent(function.getFiles()),
                action.getDomainId(),
                lang,
                businessId,
                (explanation, segments, meaning) -> new Object[] {segments, meaning});
        JSONArray codeSegments = (JSONArray) explain[0];
        BusinessMeaning businessMeaning = (BusinessMeaning) explain[1];
        setExplanation(action, FunctionPackage.hash(function.getFiles()), codeSegments, businessMeaning);
      }
      action.setDefinition(ActionDefinitionProjector.project(action));
      return generation.settle(
          () -> {
            if (persistence) {
              action.setCreatedBy(creator.getId());
              ActionFunctionAdmission.requireSupported(function, langService, lang);
              return actionDao.saveWithFunction(action, lang);
            }
            return action;
          });
    }
  }

  @Override
  public Action save(Action action, String explanationRef, Owner owner, String lang) throws Exception {
    ActionForm.requireDraftStatus(action.getStatus());
    requireActionFunction(action.getFunction(), lang);
    var subject = authorization.subject(owner.domainId(), owner.userId());
    if (action.getId() == null) authorization.requireCreate(subject);
    Action saved = store.transaction(() -> {
      Action previous = null;
      if (action.getId() != null) {
        actionDao.lock(action.getId(), action.getDomainId());
        previous = requireOwnedAction(action.getId(), owner.domainId(), lang);
        authorization.requireEdit(subject, previous);
        if (action.getCoauthorIds() != null && !Objects.equals(action.getCoauthorIds(), previous.getCoauthorIds())
            && !owner.userId().equals(previous.getCreatedBy()))
          throw new ActionAuthorization.Denied("ACTION_COAUTHORS_FORBIDDEN", "Only the author can change coauthors.");
        if (scheduledReferences.referencesAction(action.getId())
            && !Objects.equals(previous.getFunction().getId(), action.getFunction().getId()))
          throw new OwnerRefusal("ACTION_REFERENCED", "A scheduled action must retain its referenced function");
      }
      action.setDomainId(owner.domainId());
      action.setCreatedBy(previous == null ? owner.userId() : previous.getCreatedBy());
      Function function = action.getFunction();
      function.setDomainId(action.getDomainId());
      if (function.getId() != null && (previous == null
          || !function.getId().equals(previous.getFunction().getId())))
        throw new OwnerRefusal("ACTION_FUNCTION_INVALID", "The function must belong to this action");
      String newHash = FunctionPackage.hash(function.getFiles());
      String previousHash = previous == null || previous.getFunction() == null || previous.getFunction().getFiles() == null
          ? null : FunctionPackage.hash(previous.getFunction().getFiles());
      boolean sameFiles = previous != null && Objects.equals(previousHash, newHash);
      if (previous != null && Action.STATUS_PUBLISHED.equals(previous.getStatus()) && !sameFiles)
        throw new OwnerFieldRefusal("ACTION_PUBLISHED_FROZEN", "/function/files", "invalid_object",
            langService.get(lang, "Action.publishedIsFrozen"));

      // Explanations and the reviewer come from the owner, never from the save body.
      clearExplanation(action);
      action.setReviewedBy(previous == null ? null : previous.getReviewedBy());
      if (explanationRef != null) {
        if (explanationService != null) {
          try {
            var explained = explanationService.loadVerifiedExplanation(
                explanationRef, Function.OPERATION_WRITE, function.getFiles(), null, owner);
            setExplanation(action, explained.codeHash(), explained.codeSegments(), explained.businessMeaning());
          } catch (OwnerFieldRefusal refusal) {
            throw refusal;
          } catch (OwnerRefusal refusal) {
            throw new OwnerFieldRefusal("ACTION_EXPLANATION_MISMATCH", "/explanationRef", "invalid_object",
                refusal.getMessage());
          } catch (Exception error) {
            throw new OwnerFieldRefusal("ACTION_EXPLANATION_MISMATCH", "/explanationRef", "invalid_object",
                error.getMessage());
          }
        } else {
          JSONObject evidence = generationService.explanationEvidence(explanationRef, owner);
          if (!newHash.equals(evidence.getString("sourceDigest"))
              || evidence.getIntValue("explanationVersion") != Function.EXPLANATION_VERSION)
            throw new OwnerFieldRefusal("ACTION_EXPLANATION_MISMATCH", "/explanationRef", "invalid_object",
                "The explanation belongs to other code or an older version. Explain the current code again.");
          JSONObject accepted = evidence.getJSONObject("acceptedResult");
          setExplanation(action, newHash, accepted.getJSONArray("codeSegments"),
              accepted.getObject("businessMeaning", BusinessMeaning.class));
        }
      } else if (sameFiles && FunctionPackage.isExplanationReady(previous.getFunction())) {
        setExplanation(action, previous.getCodeHash(), previous.getCodeSegments(), previous.getBusinessMeaning());
      }
      action.setStatus(previous == null ? Action.STATUS_PENDING_REVIEW : previous.getStatus());
      return persistDraft(action, lang);
    });
    completeDraftInBackground(saved, owner, lang);
    return saved;
  }

  Action persistDraft(Action action, String lang) {
    action.setAdopted(true);
    action.setOrigin(Action.ORIGIN_USER);
    action.setDefinition(ActionDefinitionProjector.project(action));
    return actionDao.saveDraft(action, lang);
  }

  void completeDraftInBackground(Action action, Owner owner, String lang) {
    String id = action.getId();
    String domain = action.getDomainId();
    String name = action.getName();
    String description = action.getDescription();
    Thread.startVirtualThread(() -> {
      try {
        actionDao.indexDraft(id, domain, name, description);
      } catch (Exception error) {
        log.warn("Could not index action {}", id, error);
      }
    });
    if (FunctionPackage.isExplanationReady(action.getFunction())) return;
    Function function = action.getFunction();
    String codeHash = FunctionPackage.hash(function.getFiles());
    String code = FunctionPackage.entryContent(function.getFiles());
    List<Parameter> parameters = function.getParameters();
    OntologyAgentAccess.Context capturedContext = generationService.captureContext(owner, lang);
    String sourceRun = capturedContext != null
        && (capturedContext.token() != null || capturedContext.apiKey() != null)
        ? null : OntologyGenerationService.sourceRun();
    Thread.startVirtualThread(() -> {
      try {
        OntologyGenerationService.Work<Object> explain = () -> {
          if (explanationService != null) {
            var explained = explanationService.explainFunction(function, lang);
            return writeExplanation(id, domain, codeHash, explained.codeSegments(), explained.businessMeaning());
          }
          return explainCode(parameters, code, domain, lang,
              UUID.randomUUID().toString(),
              (explanation, segments, meaning) -> writeExplanation(id, domain, codeHash, segments, meaning));
        };
        OntologyGenerationService.Work<Object> run = sourceRun == null
            ? explain : () -> OntologyGenerationService.asSourceRun(sourceRun, explain);
        if (capturedContext != null) OntologyGenerationService.asContext(capturedContext, run);
        else OntologyGenerationService.asOwner(new SimpleUser(owner.userId(), null, null, true, domain), run);
      } catch (Exception error) {
        log.warn("Could not explain action {}", id, error);
      }
    });
  }

  private boolean writeExplanation(String id, String domain, String codeHash, JSONArray segments, BusinessMeaning meaning) {
    return store.transaction(() -> {
      actionDao.lock(id, domain);
      Action current = queryById(id);
      if (current == null || !domain.equals(current.getDomainId())
          || current.getFunction() == null
          || !codeHash.equals(FunctionPackage.hash(current.getFunction().getFiles()))) return false;
      setExplanation(current, codeHash, segments, meaning);
      actionDao.updateExplanation(current);
      return true;
    });
  }

  static void clearExplanation(Action action) {
    action.setCodeSegments(null);
    action.setBusinessMeaning(null);
    action.setCodeHash(null);
    action.setExplanationVersion(null);
    if (action.getFunction() != null && action.getFunction().getReturnDef() != null)
      action.getFunction().getReturnDef().setSourceAnalysis(null);
  }

  private static void setExplanation(Action action, String codeHash, JSONArray segments, BusinessMeaning meaning) {
    action.setCodeSegments(segments);
    action.setBusinessMeaning(meaning);
    action.setCodeHash(codeHash);
    action.setExplanationVersion(Function.EXPLANATION_VERSION);
  }

  private void requireActionFunction(Function function, String lang) {
    if (function == null)
      throw new OwnerFieldRefusal("ACTION_FUNCTION_INVALID", "/function", "required",
          langService.get(lang, "Function.cannotBeEmpty"));
    try {
      ActionFunctionAdmission.requireSupported(function, langService, lang);
    } catch (IllegalArgumentException error) {
      throw new OwnerFieldRefusal("ACTION_FUNCTION_INVALID", "/function", "invalid_object", error.getMessage());
    }
  }

  private Action requireOwnedAction(String id, String domainId, String lang) {
    Action action = queryById(id);
    if (action == null || !domainId.equals(action.getDomainId()))
      throw new OwnerRefusal("ACTION_NOT_FOUND", langService.get(lang, "Action.notFound"));
    if (Action.ORIGIN_SYSTEM.equals(action.getOrigin()))
      throw new OwnerRefusal("ACTION_SYSTEM", langService.get(lang, "Action.cannotModifySystem"));
    return action;
  }

  @Override
  public void delete(String id, String lang, User user) {
    Action action = queryById(id);
    if (action == null || !user.getDomainId().equals(action.getDomainId()))
      throw new OwnerRefusal("ACTION_NOT_FOUND", langService.get(lang, "Action.notFound"));
    authorization.requireEdit(authorization.subject(user), action);
    if (scheduledReferences.referencesAction(id))
      throw new OwnerRefusal("ACTION_REFERENCED", "Action is referenced by a scheduled task");
    OwnerRefusal refusal = systemDeletionRefusal(action, lang);
    if (refusal != null) throw refusal;
    actionDao.delete(id);
  }

  @Override
  public String deleteRefusal(String id, String lang, SubjectContext subject) {
    Object[] row = actionDao.queryById(id);
    Action action = row == null ? null : (Action) row[0];
    if (action == null || !subject.identity().domainId().equals(action.getDomainId()))
      throw new OwnerRefusal("ACTION_NOT_FOUND", langService.get(lang, "Action.notFound"));
    authorization.requireEdit(subject, action);
    OwnerRefusal refusal = systemDeletionRefusal(action, lang);
    return refusal == null ? null : refusal.getMessage();
  }

  private OwnerRefusal systemDeletionRefusal(Action action, String lang) {
    return OwnerRefusal.systemAssetDeletion(action.getOrigin(), "ACTION_SYSTEM",
        () -> langService.get(lang, "Action.cannotDeleteSystem"));
  }

  @Override
	public Action queryById(String id) {
		Object[] o  = actionDao.queryById(id);
		if (o != null) {
			Action action = (Action)o[0];
			String functionId = (String)o[1];
			Function function = functionDao.queryById(functionId);
			action.setFunction(function);
			action.setDefinition(ActionDefinitionProjector.project(action));
			return action;
		} else {
			return null;
		}
	}

  @Override
	public List<Action> queryList(String status, String functionId, String className, String domainId) {
		return hydrateActions(actionDao.queryList(status, functionId, className, domainId));
	}

  @Override
	public List<Action> queryPublishedByIds(String domainId, List<String> ids) {
		return hydrateActions(actionDao.queryPublishedByIds(domainId, ids));
	}

	private List<Action> hydrateActions(List<Object[]> rows) {
		Set<String> functionIds = new HashSet<>();
		for (Object[] row : rows) {
			String id = (String) row[1];
			if (id != null) functionIds.add(id);
		}
		Map<String, Function> functionMap = functionDao.queryByIds(functionIds);
		List<Action> actions = new ArrayList<Action>();
		for (Object[] o : rows) {
			Action action = (Action)o[0];
			String fId = (String)o[1];
			action.setFunction(functionMap.get(fId));
			action.setDefinition(ActionDefinitionProjector.project(action));
			actions.add(action);
		}
		return actions;
	}

  @Override
	public long count(String status, String functionId, String className, String domainId,
      java.util.function.Predicate<Action> visible) {
    return actionDao.queryList(status, functionId, className, domainId).stream()
        .map(row -> (Action) row[0]).filter(visible).count();
	}

  @Override
	public List<Action> find(String question, String className, String domainId) {
		List<Object[]> oList = actionDao.find(question, className, 10, 0, domainId);
		List<Function> functions = functionDao.queryList(null, null, domainId);
		Map<String, Function> functionMap = new HashMap<String, Function>();
		for (Function function : functions) {
			functionMap.put(function.getId(), function);
		}
		List<Action> actions = new ArrayList<Action>();
		for (Object[] o : oList) {
			Action action = (Action)o[0];
			String functionId = (String)o[1];
			action.setFunction(functionMap.get(functionId));
			action.setDefinition(ActionDefinitionProjector.project(action));
			actions.add(action);
		}
		return actions;
	}

  @Override
	public byte[] exportActions(String lang) throws Exception {
		var user = SystemUtils.getCurUser();
    var subject = authorization.subject(user);
    List<Action> actions = queryList(null, null, null, user.getDomainId()).stream()
        .filter(action -> authorization.allowsDefinition(subject, action)).toList();
		String json = JSON.toJSONString(actions, Feature.WriteMapNullValue);
		return ZipBundleUtil.zip("actions.json", json.getBytes(StandardCharsets.UTF_8));
	}

  @Override
  public JSONObject importActions(byte[] zipData, String lang)
      throws Exception {
    byte[] jsonBytes = ZipBundleUtil.unzipFirstJson(zipData);
    JSONArray array = JSON.parseArray(new String(jsonBytes, StandardCharsets.UTF_8));
    User user = SystemUtils.getCurUser();
    String domainId = user.getDomainId();
    String importer = user.getId();
    var subject = authorization.subject(user);
    int successCount = 0;
    JSONArray failures = new JSONArray();
    for (int i = 0; i < array.size(); i++) {
      String actionId = null;
      try {
        if (!(array.get(i) instanceof JSONObject)) throw new IllegalArgumentException("items[" + i + "]: expected an Action object; replace this item with a complete definition");
        JSONObject json = array.getJSONObject(i);
        actionId = json.getString("id");
        String id = actionId;
        Supplier<Action> work = () -> {
          if (id != null) actionDao.lock(id, domainId);
          Action previous = id == null ? null : queryById(id);
          if (previous == null) authorization.requireCreate(subject);
          else {
            if (!domainId.equals(previous.getDomainId()))
              throw new OwnerRefusal("ACTION_NOT_FOUND", langService.get(lang, "Action.notFound"));
            authorization.requireEdit(subject, previous);
            var refusal = systemDeletionRefusal(previous, lang);
            if (refusal != null) throw refusal;
          }
          if (!(json.get("function") instanceof JSONObject rawFunction)) throw new IllegalArgumentException("Action.function: expected an embedded Function object");
          Function parsedFunction = Function.fromInput(rawFunction);
          Action action = json.to(Action.class);
          // Copy top-level projected explanation fields into the Function if the export carried them on Action.
          if (parsedFunction.getCodeSegments() == null && json.get("codeSegments") != null)
            parsedFunction.setCodeSegments(json.getJSONArray("codeSegments"));
          if (parsedFunction.getBusinessMeaning() == null && json.get("businessMeaning") != null)
            parsedFunction.setBusinessMeaning(json.getObject("businessMeaning", BusinessMeaning.class));
          if (parsedFunction.getCodeHash() == null && json.get("codeHash") != null)
            parsedFunction.setCodeHash(json.getString("codeHash"));
          if (parsedFunction.getExplanationVersion() == null && json.get("explanationVersion") != null)
            parsedFunction.setExplanationVersion(json.getInteger("explanationVersion"));
          action.setFunction(parsedFunction);
          Function function = action.getFunction();
          if (function == null || function.getId() == null) {
            throw new IllegalArgumentException("Action " + id + " has no embedded function");
          }
          ActionFunctionAdmission.requireSupported(function, langService, lang);
          if (previous != null && Action.STATUS_PUBLISHED.equals(previous.getStatus())
              && !Objects.equals(FunctionPackage.hash(previous.getFunction().getFiles()),
                  FunctionPackage.hash(function.getFiles())))
            throw new OwnerRefusal("ACTION_PUBLISHED_FROZEN", langService.get(lang, "Action.publishedIsFrozen"));
          function.setId(previous == null ? null : previous.getFunction().getId());
          action.setDomainId(domainId);
          function.setDomainId(domainId);
          if (FunctionDefinitionWriter.hasAnyExplanation(function)) {
            @SuppressWarnings("unchecked")
            List<Map<String, Object>> classDefs = adminService == null
                ? List.of() : (List<Map<String, Object>>) adminService.getJSONRule(domainId).get("classDef");
            FunctionCodeExplanationValidator.requireReady(function, classDefs);
          }
          action.setAdopted(true);
          // A domain transfer preserves the asset's status and records the importer as its reviewer.
          action.setCreatedBy(previous == null ? importer : previous.getCreatedBy());
          action.setCoauthorIds(null);
          action.setReviewedBy(importer);
          return actionDao.saveWithFunction(action, lang);
        };
        if (store == null) work.get();
        else store.transaction(work);
        successCount++;
      } catch (ActionAuthorization.Denied denied) {
        throw denied;
      } catch (Exception e) {
        log.error("Failed to import action {}: {}", actionId, e.getMessage(), e);
        JSONObject failure = new JSONObject();
        failure.put("index", i);
        failure.put("id", actionId);
        failure.put("message", e.getMessage());
        failures.add(failure);
      }
    }
    JSONObject ret = new JSONObject();
    ret.put("success", failures.isEmpty());
    ret.put("successCount", successCount);
    ret.put("failureCount", failures.size());
    ret.put("failures", failures);
    return ret;
  }

  @Override
  public JSONObject reExplainActions(List<String> ids, boolean missingOnly, String lang)
      throws Exception {
    User user = SystemUtils.getCurUser();
    String domainId = user == null ? null : user.getDomainId();
    var subject = authorization.subject(user);
    List<Action> actions = new ArrayList<Action>();
    JSONArray failures = new JSONArray();
    if (ids == null || ids.isEmpty()) {
      actions = queryList(null, null, null, domainId);
    } else {
      for (String id : ids) {
        Action action = queryById(id);
        if (action == null) {
          JSONObject failure = new JSONObject();
          failure.put("id", id);
          failure.put("message", "Action not found");
          failures.add(failure);
        } else {
          actions.add(action);
        }
      }
    }
    if (reExplainJobService != null && failures.isEmpty()) {
      List<String> functionIds = new ArrayList<>();
      for (Action action : actions) {
        authorization.requireEdit(subject, action);
        if (action.getFunction() != null && action.getFunction().getId() != null) {
          functionIds.add(action.getFunction().getId());
        }
      }
      return reExplainJobService.start(functionIds, missingOnly, user, lang);
    }
    int successCount = 0;
    int skippedCount = 0;
    for (Action action : actions) {
      String id = action.getId();
      try {
        authorization.requireEdit(subject, action);
        Function function = action.getFunction();
        if (function == null) {
          throw new Exception("Action has no embedded function");
        }
        String codeHash = FunctionPackage.hash(function.getFiles());
        if (missingOnly && FunctionPackage.isExplanationReady(function)) {
          skippedCount++;
          continue;
        }
        boolean written;
        if (explanationService != null) {
          var explained = explanationService.explainFunction(function, lang);
          written = writeExplanation(id, action.getDomainId(), codeHash, explained.codeSegments(), explained.businessMeaning());
        } else {
          written = explainCode(
              function.getParameters(),
              FunctionPackage.entryContent(function.getFiles()),
              action.getDomainId(),
              lang,
              UUID.randomUUID().toString(),
              (explanation, segments, meaning) ->
                  writeExplanation(id, action.getDomainId(), codeHash, segments, meaning));
        }
        if (written) successCount++;
        else skippedCount++;
      } catch (Exception e) {
        log.error("Failed to re-explain action {}: {}", id, e.getMessage(), e);
        JSONObject failure = new JSONObject();
        failure.put("id", id);
        failure.put("message", e.getMessage());
        failures.add(failure);
      }
    }
    JSONObject ret = new JSONObject();
    ret.put("success", failures.isEmpty());
    ret.put("successCount", successCount);
    ret.put("skippedCount", skippedCount);
    ret.put("failureCount", failures.size());
    ret.put("failures", failures);
    return ret;
  }

  /** Asset validity is independent of the edition-owned admission decision. */
  private void requireExecutable(Action action, String lang, User user, ExecutionTarget target) {
    if (action == null)
      throw new OwnerRefusal("ACTION_NOT_FOUND", langService.get(lang, "Action.notFound"));
    if (!user.getDomainId().equals(action.getDomainId()) ||
        action.getFunction() != null && !user.getDomainId().equals(action.getFunction().getDomainId()))
      throw new OwnerRefusal("ACTION_NOT_FOUND", "Action is outside the current domain");
    // A stored action whose function row no longer exists keeps no program to run; saving never produces one.
    if (action.getFunction() == null)
      throw new OwnerRefusal("ACTION_NOT_EXECUTABLE", langService.get(lang, "Action.functionMissing"));
    if (!target.testing() && !Action.STATUS_PUBLISHED.equals(action.getStatus()))
      throw new OwnerRefusal("ACTION_NOT_EXECUTABLE", langService.get(lang, "Action.notPublished"));
    try {
      ActionFunctionAdmission.requireSupported(action.getFunction(), langService, lang);
    } catch (IllegalArgumentException error) {
      throw new OwnerRefusal("ACTION_NOT_EXECUTABLE", error.getMessage());
    }
  }

  @Override
  public PythonExecuteResult execute(String id, JSONObject param, String lang, User user, UserDataPermission permission, int timeoutMinutes) throws Exception {
    return execute(id, param, lang, user, permission, timeoutMinutes, ExecutionTarget.LIVE);
  }

  @Override
  public PythonExecuteResult execute(String id, JSONObject param, String lang, User user, UserDataPermission permission, int timeoutMinutes, ExecutionTarget target, ActionPath path) throws Exception {
    return execute(id, param, lang, user, permission, timeoutMinutes, target, path, null);
  }

  @Override
  public PythonExecuteResult execute(String id, JSONObject param, String lang, User user, UserDataPermission permission,
      int timeoutMinutes, ExecutionTarget target, ActionPath path, String callerToken) throws Exception {
    Action action = queryById(id);
    requireExecutable(action, lang, user, target);
    Object[] o = executeAction(action, param, lang, user, permission, timeoutMinutes, target, null, path, callerToken);
    PythonExecuteResult result = (PythonExecuteResult)o[1];
    if (result.getError() != null && !result.getError().isBlank()) { result.setResult(null); }
    else if (o[0] != null) {
      result.setResult(JSON.toJSONString(JSONObject.of("answer", o[0]), Feature.WriteMapNullValue));
    } else if (result.getResult() == null || result.getResult().isBlank()) {
      result.setResult("{\"completed\":true}");
    }
    return result;
  }

  @Override
  public PythonExecuteResult executeScheduled(Action action, JSONObject param, String lang, User creator,
      UserDataPermission permission, int timeoutMinutes, UUID runId) throws Exception {
    requireExecutable(action, lang, creator, ExecutionTarget.LIVE);
    try {
      return (PythonExecuteResult) executeAction(action, param, lang, creator, permission, timeoutMinutes,
          ExecutionTarget.LIVE, runId, new Standalone(), null)[1];
    } catch (ActionAuthorization.Denied denied) {
      throw denied;
    } catch (OwnerRefusal refusal) {
      PythonExecuteResult result = new PythonExecuteResult();
      result.setError(refusal.getMessage());
      return result;
    }
  }

  private Object[] executeAction(Action action, JSONObject param, String lang, User user, UserDataPermission permission,
      int timeoutMinutes, ExecutionTarget target, UUID runId, ActionPath path, String callerToken) throws Exception {
    requireActiveWorkflowStep(action, path, target);
    var admission = authorization.requireExecution(authorization.subject(user), action, path, target);
    Function function = MetricViewBindings.executionWriteFunction(action.getFunction(), param);
    preconditions.requireCallerClasses(action, user.getDomainId(), target);
    checkExecutionTarget(action, param, lang, user, permission, target, admission, path);
    var grant = ActionRuntimeGrant.capture(action, user, param, path);
    List<String> affectedTypes = ActionDefinitionProjector.project(action).getList("affects", String.class);
    Object[] execution = abcProgramService.execute((runId == null ? UUID.randomUUID() : runId).toString(), function, user.getId(), permission, target.testing() ? target.sandboxId() : ServiceConst.NOT_SANDBOX, lang, timeoutMinutes, user.getDomainId(),
        new ABCProgramService.ExecutionContext(runId, identitySnapshot(user, path), target, grant, callerToken));
    PythonExecuteResult result = (PythonExecuteResult) execution[1];
    if (result.getError() == null || result.getError().isBlank()) {
      result.setAffects(affectedTypes == null ? List.of() : affectedTypes);
    }
    return execution;
  }

  private void requireActiveWorkflowStep(Action action, ActionPath path, ExecutionTarget target) {
    if (path instanceof WorkflowStep step) {
      if (target.testing()) throw new ActionAuthorization.Denied("WORKFLOW_STEP_FORBIDDEN", "A workflow step requires live execution.");
      workflowRuns.requireActiveStep(action, step);
    }
  }

  @Override
  public void requireCurrent(User user, ActionRuntimeGrant grant, ExecutionTarget execution) throws Exception {
    var action = queryById(grant.actionId());
    requireExecutable(action, "en", user, execution);
    var path = grant.path();
    requireActiveWorkflowStep(action, path, execution);
    var subject = authorization.subject(user);
    if (execution.actionTrial()) authorization.requireEdit(subject, action);
    var admission = authorization.requireExecution(subject, action, path, execution);
    var target = action.getTarget();
    var row = grant.target();
    if ((target == null) != (row == null) || target != null && !target.className().equals(row.className()))
      throw new ActionAuthorization.Denied("ACTION_TARGET_CHANGED", "The action no longer targets this execution's object class.");
    if (row != null && (!execution.actionTrial() || !admission.unrestricted())) {
      var permission = dataPermissions.getDataPermission(user.getId(), user.getDomainId());
      checkTargetScope(action, JSONObject.of(target.keyParameter(), row.key()), "en", user, permission, execution, admission, path);
    }
  }

  private void checkExecutionTarget(Action action, JSONObject params, String lang, User user,
      UserDataPermission permission, ExecutionTarget target, CapabilityGrantLookup.Admission admission,
      ActionPath path) {
    checkTargetScope(action, params, lang, user, permission, target, admission, path);
    checkPreconditions(action, params, lang, user, permission, target);
  }

  private void checkTargetScope(Action action, JSONObject params, String lang, User user,
      UserDataPermission permission, ExecutionTarget target, CapabilityGrantLookup.Admission admission,
      ActionPath path) {
    if (action.getTarget() != null) {
      String key = action.getTarget().key(params);
      if (path instanceof WorkflowStep step
          && (!action.getTarget().className().equals(step.targetClass()) || !key.equals(step.targetKey())))
        throw new ActionAuthorization.Denied("WORKFLOW_STEP_FORBIDDEN", "The target differs from the workflow instance.");
      var access = new QueryAccessService.Access(user, permission, null, null, null).withTarget(target);
      if (!queries.actionTargetExists(action.getTarget(), key, admission, access))
        throw new ActionAuthorization.Denied("ACTION_TARGET_OUT_OF_SCOPE", langService.get(lang, "Action.targetOutsideScope"));
    }
  }

  private void checkPreconditions(Action action, JSONObject params, String lang, User user,
      UserDataPermission permission, ExecutionTarget target) {
    var verdict = preconditions.evaluate(action, params, user, permission, target);
    requirePreconditions(verdict, lang);
  }

  private void requirePreconditions(ActionPreconditionService.Verdict verdict, String lang) {
    if (!verdict.satisfied())
      throw new OwnerRefusal("ACTION_PRECONDITION_FAILED", langService.get(lang, "Action.preconditionFailed")
          + ": " + String.join("; ", verdict.violations()));
  }

  private JSONObject identitySnapshot(User user, ActionPath path) {
    JSONObject snapshot = identitySnapshots.snapshot(user, user.getDomainId());
    if (path instanceof WorkflowStep step) snapshot.put("workflowRunId", step.runId());
    return snapshot;
  }

  @Override
  public JSONObject form(String id, JSONObject bound, JSONObject submitted, List<String> readOnly, String lang,
      User user, UserDataPermission permission, ExecutionTarget target) throws Exception {
    Action action = queryById(id);
    requireExecutable(action, lang, user, target);
    var path = new Standalone();
    var admission = authorization.requireExecution(authorization.subject(user), action, path, target);
    preconditions.requireCallerClasses(action, user.getDomainId(), target);
    return describeExecutionForm(action, bound, submitted, readOnly, lang, user, permission, target, admission, path);
  }

  @Override
  public void requireExecutionForm(Action action, JSONObject bound, List<String> readOnly, String lang,
      SubjectContext subject, CapabilityGrantLookup.Admission admission, ExecutionTarget target) {
    var identity = subject.identity();
    String userId = target == ExecutionTarget.LIVE ? identity.userId() : subject.javaUserId();
    var user = new SimpleUser(userId, null, null, true, identity.domainId());
    requireExecutable(action, lang, user, target);
    preconditions.requireCallerClasses(action, identity.domainId(), target);
    var permission = dataPermissions.getDataPermission(userId, identity.domainId());
    describeExecutionForm(action, bound, null, readOnly, lang, user, permission, target, admission, new Standalone());
  }

  private JSONObject describeExecutionForm(Action action, JSONObject bound, JSONObject submitted, List<String> readOnly,
      String lang, User user, UserDataPermission permission, ExecutionTarget target,
      CapabilityGrantLookup.Admission admission, Standalone path) {
    List<Parameter> parameters = action.getFunction().getParameters();
    var names = new HashSet<String>();
    for (Parameter parameter : parameters) {
      names.add(parameter.getName());
      if (!ParameterForms.supports(parameter.getType(), ParameterForms.Context.INTERACTIVE))
        throw new IllegalArgumentException("Unsupported parameter type: " + parameter.getType());
    }
    var named = new HashSet<String>(bound.keySet());
    named.addAll(readOnly);
    if (submitted != null) named.addAll(submitted.keySet());
    for (String name : named)
      if (!names.contains(name)) throw new IllegalArgumentException("Unknown parameter: " + name);
    for (String name : readOnly)
      if (!bound.containsKey(name)) throw new IllegalArgumentException("Read-only parameter without a bound value: " + name);
    if (submitted != null)
      for (var entry : submitted.entrySet())
        if (!(entry.getValue() instanceof String)) throw new IllegalArgumentException("The text of " + entry.getKey() + " must be a string");
    var values = ScheduleJson.object();
    for (Parameter parameter : parameters) {
      String name = parameter.getName();
      values.put(name, submitted == null || readOnly.contains(name)
          ? ParameterForms.text(bound.get(name)) : (String) submitted.getOrDefault(name, ""));
    }
    var form = new JSONObject();
    form.put("fields", ParameterForms.fields(parameters, ParameterForms.Context.INTERACTIVE, "", lang));
    form.put("values", values);
    if (submitted == null) {
      if (action.getTarget() != null && bound.get(action.getTarget().keyParameter()) != null)
        checkTargetScope(action, bound, lang, user, permission, target, admission, path);
      var criteria = action.getSubmissionCriteria();
      if (criteria != null && criteria.getJSONArray("conditions") != null
          && criteria.getJSONArray("conditions").toJavaList(JSONObject.class).stream()
              .allMatch(condition -> bound.get(condition.getString("objectParameter")) != null)) {
        checkPreconditions(action, bound, lang, user, permission, target);
      }
      form.put("errors", ScheduleJson.array());
      form.put("parameters", null);
      return form;
    }
    var interpreted = ParameterForms.interactive(parameters, values, bound, readOnly, lang);
    if (interpreted.errors().isEmpty())
      checkExecutionTarget(action, interpreted.values(), lang, user, permission, target, admission, path);
    form.put("errors", interpreted.errors());
    form.put("parameters", interpreted.errors().isEmpty() ? interpreted.values() : null);
    return form;
  }

  @Override
  public List<Action> listVisibleDefinitions(SubjectContext subject, String status, String className) {
    return queryList(status, null, className, subject.identity().domainId()).stream()
        .filter(action -> authorization.allowsDefinition(subject, action)).toList();
  }

  @Override
  public JSONObject definitionForm(JSONObject request, String lang, SubjectContext subject) {
    String domainId = subject.identity().domainId();
    JSONObject target = request.getJSONObject("target");
    if (target == null) throw new IllegalArgumentException("target is required");
    String kind = target.getString("kind");
    boolean existing;
    Action action;
    if ("object".equals(kind)) {
      if (!"platform:Action".equals(target.getString("objectType")))
        throw new IllegalArgumentException("target.objectType: expected platform:Action");
      String primaryKey = target.getString("primaryKey");
      if (primaryKey == null || primaryKey.isBlank())
        throw new IllegalArgumentException("target.primaryKey: expected an action id");
      action = queryById(primaryKey);
      if (action == null || !domainId.equals(action.getDomainId()))
        throw new IllegalArgumentException("Action not found");
      authorization.requireEdit(subject, action);
      existing = true;
    } else if ("draft".equals(kind)) {
      authorization.requireCreate(subject);
      action = ActionForm.defaultValues().to(Action.class);
      action.setDomainId(domainId);
      existing = false;
    } else {
      throw new IllegalArgumentException("target.kind: expected object or draft");
    }
    JSONObject values = request.getJSONObject("values");
    // A stored Action and a refresh carry no verdict; an incoming draft is checked and its errors returned with it.
    List<ObjectNode> errors = List.of();
    if (values == null) values = PanelFormFields.definitionValues(action, !existing);
    else if (request.get("changedField") == null) errors = ActionForm.fieldErrors(values);
    if (existing) values.remove("status");
    String readOnlyReason = null;
    if (Action.ORIGIN_SYSTEM.equals(action.getOrigin()))
      readOnlyReason = langService.get(lang, "Action.cannotModifySystem");
    String codeReadOnlyReason = null;
    if (existing && Action.STATUS_PUBLISHED.equals(action.getStatus()))
      codeReadOnlyReason = langService.get(lang, "Action.publishedIsFrozen");
    JSONArray classOptions = JSONArray.from(adminService.getJSONRule(domainId).get("classDef"));
    return ActionForm.describe(
        values, errors, readOnlyReason, codeReadOnlyReason, !existing, classOptions, lang, langService);
  }

  @Override
  public List<StatusResult> setStatus(
      String domainId, String userId, List<String> ids, String status, String lang) {
    if (ids == null || ids.isEmpty())
      throw new OwnerRefusal("ACTION_STATUS_INVALID", "ids: expected at least one action id");
    if (status == null
        || !Set.of(Action.STATUS_PENDING_REVIEW, Action.STATUS_PUBLISHED, Action.STATUS_UNUSED)
            .contains(status))
      throw new OwnerRefusal("ACTION_STATUS_INVALID", "status: expected PENDING_REVIEW, PUBLISHED or UNUSED");
    var subject = authorization.subject(domainId, userId);
    List<StatusResult> results = new ArrayList<>();
    for (String id : new LinkedHashSet<>(ids)) {
      try {
        Action saved = store.transaction(() -> {
          actionDao.lock(id, domainId);
          Action action = requireOwnedAction(id, domainId, lang);
          authorization.requireEdit(subject, action);
          if (Action.STATUS_PUBLISHED.equals(status)) {
            requireActionFunction(action.getFunction(), lang);
            actionTrials.requirePublishable(action, lang);
            action.setReviewedBy(userId);
          }
          action.setStatus(status);
          return actionDao.updateStatus(action);
        });
        results.add(new StatusResult(id, saved, null, null));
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
  public ExplainedDraft explainDraft(String code, List<Parameter> parameters, Owner owner, String lang) {
    List<FunctionFile> files = List.of(new FunctionFile(FunctionPackage.ENTRY_PATH, code));
    if (explanationService != null) {
      try {
        var explained = explanationService.explainDraft(
            Function.OPERATION_WRITE, files, parameters, null, owner, lang);
        return new ExplainedDraft(
            explained.codeSegments(), explained.businessMeaning(), explained.explanationRef());
      } catch (RuntimeException error) {
        throw error;
      } catch (Exception error) {
        throw new IllegalStateException(error.getMessage(), error);
      }
    }
    String digest = FunctionPackage.hash(files);
    return OntologyGenerationService.asOwner(
        new SimpleUser(owner.userId(), null, null, true, owner.domainId()),
        () ->
            explainCode(
                parameters,
                code,
                owner.domainId(),
                lang,
                UUID.randomUUID().toString(),
                (explanation, segments, meaning) ->
                    new ExplainedDraft(
                        segments,
                        meaning,
                        explanation.acceptExplanation(
                            digest,
                            Function.EXPLANATION_VERSION,
                            JSONObject.of("codeSegments", segments, "businessMeaning", meaning)))));
  }

  /**
   * Fills the explanation of an already assembled draft Action.
   */
  public void explainForDraft(Action action, String lang) throws Exception {
    Function function = action.getFunction();
    if (function == null) throw new Exception("The draft has no function");
    if (explanationService != null) {
      var explained = explanationService.explainFunction(function, lang);
      function.setCodeSegments(explained.codeSegments());
      function.setBusinessMeaning(explained.businessMeaning());
      function.setCodeHash(explained.codeHash());
      function.setExplanationVersion(explained.explanationVersion());
      return;
    }
    explainCode(
        function.getParameters(),
        FunctionPackage.entryContent(function.getFiles()),
        action.getDomainId(),
        lang,
        UUID.randomUUID().toString(),
        (explanation, segments, meaning) -> {
          function.setCodeSegments(segments);
          function.setBusinessMeaning(meaning);
          return null;
        });
  }

  @FunctionalInterface
  private interface ExplanationConsumer<T> {
    T accept(OntologyGenerationService.Generation explanation, JSONArray segments, BusinessMeaning meaning)
        throws Exception;
  }

  private <T> T explainCode(
      List<Parameter> parameters,
      String code,
      String domainId,
      String lang,
      String businessId,
      ExplanationConsumer<T> consumer)
      throws Exception {
    var schema = generationService.authorizedRule(adminService.getJSONRule(domainId), domainId);
    String prompt =
        OntologyGenerationPrompts.getActionCodeExplainerUserMessage(
            parameters, schema, lang, langService);
    try (var generation =
        generationService.generate("explain", businessId, prompt, lang, domainId, code)) {
      JSONObject result = generation.result();
      JSONArray segments = ActionCodeExplanationValidator.segments(result);
      BusinessMeaning meaning = ActionCodeExplanationValidator.businessMeaning(result);
      return generation.settle(() -> consumer.accept(generation, segments, meaning));
    } catch (Exception error) {
      throw new Exception(
          langService.get(lang, "Action.parseCodeExplainFailed") + ": " + error.getMessage(),
          error);
    }
  }
}
