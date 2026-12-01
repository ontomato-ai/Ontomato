package io.ontomato.dataengine.controller;

import io.ontomato.dataengine.service.authorization.ManagementRequestAccess.Owned;

import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.Parameter;

import java.time.Instant;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeFormatterBuilder;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.stream.Collectors;
import java.util.stream.Stream;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseBody;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.request.ServletRequestAttributes;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.server.ResponseStatusException;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.ontomato.dataengine.bean.PythonExecuteResult;
import io.ontomato.dataengine.bean.action.Action;
import io.ontomato.dataengine.config.BusinessConfig;
import io.ontomato.dataengine.config.ControllerConst;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.security.CaseExecutionGuard;
import io.ontomato.dataengine.service.ActionExecutionFiles;
import io.ontomato.dataengine.service.ActionForm;
import io.ontomato.dataengine.service.ActionPreconditionService.CallerScopeDenied;
import io.ontomato.dataengine.service.ActionService;
import io.ontomato.dataengine.service.ActionTrialService;
import io.ontomato.dataengine.service.ActionTrialStore;
import io.ontomato.dataengine.service.ActionDerivedPanelPresentation;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerFieldRefusal;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.PanelFormFields;
import io.ontomato.dataengine.service.PreviewExecution;
import io.ontomato.dataengine.service.SandboxPermissionPresentation;
import io.ontomato.dataengine.service.SubjectDirectory;
import io.ontomato.dataengine.service.agent.ActionCreationService;
import io.ontomato.dataengine.service.agent.OntologyAgentAccess;
import io.ontomato.dataengine.service.impl.ActionDraftService;
import io.ontomato.dataengine.service.BusinessConfigService;
import io.ontomato.dataengine.service.CapabilityGrantLookup.Admission;
import io.ontomato.dataengine.service.IdentityService;
import io.ontomato.dataengine.service.authorization.ActionAuthorization;
import io.ontomato.dataengine.service.authorization.AuthorizationService;
import io.ontomato.dataengine.service.authorization.AuthorizationService.Standalone;
import io.ontomato.dataengine.service.authorization.AuthorizationService.WorkflowStep;
import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import io.ontomato.dataengine.panelreads.WorkbenchPanelRead;
import org.springframework.context.annotation.Bean;
import org.springframework.context.i18n.LocaleContextHolder;
import java.util.function.BiFunction;
import java.util.function.Predicate;
import java.util.function.Supplier;
import io.ontomato.dataengine.service.ExecutionTarget;
import org.springframework.util.StringUtils;
import org.springframework.web.bind.annotation.ExceptionHandler;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import io.ontomato.dataengine.util.SystemUtils;

import lombok.extern.slf4j.Slf4j;

@Slf4j
@RestController
@Owned
public class ActionController {
    private static final DateTimeFormatter PANEL_UPDATED_AT = new DateTimeFormatterBuilder().appendInstant(3).toFormatter();

    private final io.ontomato.dataengine.service.agent.AgentExecutionScope agentExecutionScope;

    public ActionController(io.ontomato.dataengine.service.agent.AgentExecutionScope agentExecutionScope) {
        this.agentExecutionScope = agentExecutionScope;
    }

	@Autowired
    private IdentityService identityService;
	
	@Autowired
	private BusinessConfigService businessConfigService;
	
	@Autowired
	private ActionService actionService;

    @Autowired private ActionAuthorization authorization;

    @ExceptionHandler(ActionAuthorization.Denied.class)
    public ResponseEntity<JSONObject> forbidden(ActionAuthorization.Denied denied) {
        var body = new JSONObject();
        denied.writeTo(body);
        return ResponseEntity.status(403).body(body);
    }

	@Autowired
	private CaseExecutionGuard caseExecutionGuard;

	@Autowired
	private LangService langService;

	@Autowired
	private SandboxPermissionPresentation sandboxPermissionPresentation;

	@Autowired
	private ActionDraftService actionDraftService;

	@Autowired private ActionTrialService actionTrials;

	@Autowired private ActionTrialStore actionTrialStore;

	@Autowired
	private SubjectDirectory subjectDirectory;

	@Autowired
	private ObjectMapper objectMapper;
	
	@PostMapping("/action/generateFromNatureLanguage")
    @ResponseBody
    public JSONObject generateFromNatureLanguage(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang, @RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
	    	User user = SystemUtils.getCurUser();
			String question = param.getString("question");
			Boolean persistence = param.getBoolean("persistence");
			if (persistence == null) {
				persistence = false;
			}
			JSONObject structuredSpec = param.getJSONObject("structuredSpec");
			Action action = actionService.generateFromNatureLanguage(question, lang, user.getDomainId(), persistence, structuredSpec);
			if (action == null) {
				throw new Exception(langService.get(lang, "Action.notGenerated"));
			}
			ret.put("success", true);
			ret.put("data", action);
		} catch (Exception e) {
            if (e instanceof ActionAuthorization.Denied denied) throw denied;
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}
	
	@PostMapping("/action/exampleRequests")
    @ResponseBody
    public JSONObject exampleRequests(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang) {
		JSONObject ret = new JSONObject();
		try {
			User user = SystemUtils.getCurUser();
			authorization.requireCreate(authorization.subject(user));
			List<String> examples = actionService.exampleRequests(lang, user.getDomainId());
			ret.put("success", true);
			ret.put("data", JSONObject.of("examples", examples));
		} catch (Exception e) {
            if (e instanceof ActionAuthorization.Denied denied) throw denied;
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}

	/**
	 * The Action a save writes. A request that names its submittedFields changes only those: the saved Action, or a new
	 * one's defaults, with each submitted field taken from the request; a draft's explanation reference travels with it.
	 * Without them, the request is the whole Action.
	 */
	private JSONObject submittedValues(JSONObject param, String domainId, String lang) throws Exception {
		List<String> submitted = param.getList("submittedFields", String.class);
		param.remove("submittedFields");
		if (submitted == null) return param;
		String id = param.getString("id");
		JSONObject saved;
		if (id == null) {
			saved = ActionForm.defaultValues();
		} else {
			Action stored = actionService.queryById(id);
			if (stored == null || !domainId.equals(stored.getDomainId()))
				throw new OwnerRefusal("ACTION_NOT_FOUND", langService.get(lang, "Action.notFound"));
			saved = PanelFormFields.asset(stored);
		}
		JSONObject values = PanelFormFields.withSubmitted(saved, param, submitted);
		if (id != null) values.put("id", id);
		if (param.containsKey("explanationRef")) values.put("explanationRef", param.get("explanationRef"));
		return values;
	}

	@PostMapping("/action/save")
    @ResponseBody
    public JSONObject save(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang, @RequestBody JSONObject request) {
		JSONObject ret = new JSONObject();
		try {
			User user = SystemUtils.getCurUser();
			String requestedStatus = request.getString("status");
			ActionForm.requireDraftStatus(requestedStatus);
			JSONObject param = submittedValues(request, user.getDomainId(), lang);
			Function acceptedFunction;
			try {
				acceptedFunction = Function.fromAsset(param);
			} catch (IllegalArgumentException e) {
				throw new OwnerFieldRefusal("ACTION_FUNCTION_INVALID", "/function", "invalid_object", e.getMessage());
			}
            Action action = param.to(Action.class);
            if (param.get("coauthorIds") != null && (!(param.get("coauthorIds") instanceof List<?> authors)
                    || authors.stream().anyMatch(author -> !(author instanceof String id) || id.isBlank())))
                throw new OwnerFieldRefusal("ACTION_COAUTHORS_INVALID", "/coauthorIds", "invalid_option",
                        "Expected an array of nonempty user IDs.");
            action.setFunction(acceptedFunction);
            action.setStatus(requestedStatus);
			action.setDomainId(user.getDomainId());
			action.setCreatedBy(user.getId());
			Action saved = actionService.save(action, param.getString("explanationRef"),
					new io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner(user.getId(), user.getDomainId()), lang);
			ret.put("data", withDisplay(saved, subjectNames(user.getDomainId(), List.of(saved)), lang));
			ret.put("success", true);
		} catch (OwnerRefusal e) {
            if (e instanceof ActionAuthorization.Denied denied) throw denied;
			e.writeTo(ret);
		} catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}
	
	@GetMapping("/action/creationAgent")
    @ResponseBody
    public JSONObject creationAgent() {
        authorization.requireCreate(authorization.subject(SystemUtils.getCurUser()));
		return JSONObject.of("success", true, "data", JSONObject.of("agentId", ActionCreationService.AGENT));
	}

	/**
	 * Builds a draft from the last files of a conversational action-creation run. The explain
	 * agent runs here once; the returned draft carries its explanation for a direct save.
	 */
	@PostMapping("/action/drafts")
    @ResponseBody
    public JSONObject drafts(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang, @RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			String sessionId = param.getString("sessionId");
			String runId = param.getString("runId");
			if (sessionId == null || runId == null) {
				throw new Exception("sessionId and runId are required");
			}
			JSONObject draft = actionDraftService.create(sessionId, runId, lang);
			ret.put("success", true);
			ret.put("data", draft);
		} catch (Exception e) {
            if (e instanceof ActionAuthorization.Denied denied) throw denied;
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}

	/** Saves the snapshot as a pending draft, with explanation work done outside the request. */
	@PostMapping("/action/saveDraft")
    @ResponseBody
    public JSONObject saveDraft(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang, @RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			String draftId = param.getString("draftId");
			if (draftId == null) throw new Exception("draftId is required");
			Action action = actionDraftService.save(draftId, lang);
			ret.put("success", true);
			ret.put("data", action);
		} catch (Exception e) {
            if (e instanceof ActionAuthorization.Denied denied) throw denied;
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}

	@PostMapping("/action/delete")
    @ResponseBody
    public JSONObject delete(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang, @RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			String id = param.getString("id");
			actionService.delete(id, lang, SystemUtils.getCurUser());
			ret.put("success", true);
		} catch (OwnerRefusal e) {
            if (e instanceof ActionAuthorization.Denied denied) throw denied;
			e.writeTo(ret);
		} catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}
	@PostMapping("/action/queryById")
    @ResponseBody
    public JSONObject queryById(@RequestHeader(value = ControllerConst.LANG_HEADER_KEY, defaultValue = "en") String lang,
		@RequestBody JSONObject param, jakarta.servlet.http.HttpServletRequest request) {
		JSONObject ret = new JSONObject();
		try {
			User user = SystemUtils.getCurUser();
			String id = param.getString("id");
			Action action = ownedAction(id, user.getDomainId());
			ret.put("success", true);
			if (action == null) {
				ret.put("data", null);
			} else {
				if ("execute".equals(param.getString("purpose"))) {
                    admitExecutionDefinition(action, lang, () -> authorization.subject(user), ExecutionTarget.LIVE);
                    return JSONObject.of("success", true, "data", executionDefinition(action));
                }
                var subject = authorization.subject(user);
                boolean publicationReview = "publication-review".equals(param.getString("purpose"));
                ObjectNode display = readDefinition(action, user.getDomainId(), lang, subject, publicationReview);
				if (publicationReview) {
					display.set("sandboxTrialLabel", display.get("trialStatusLabel"));
					if (action.getCodeSegments() == null || action.getCodeSegments().isEmpty())
						display.put("explanationMissingLabel", langService.get(lang, "Action.explanationMissing"));
				}
				ret.put("data", display);
			}
		} catch (OwnerRefusal e) {
            if (e instanceof ActionAuthorization.Denied denied) throw denied;
			e.writeTo(ret);
		} catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}
	
	@Bean
	WorkbenchPanelRead actionPanelCount() {
		return new WorkbenchPanelRead("platform:Action", "count", (subject, parameters) ->
				Map.of("rows", List.of(), "total", actionService.count(null, null, null,
						subject.identity().domainId(), visibleActions(subject, false))));
	}

	private record ActionInstance(String id, String name, String status) {}
	private record ActionProvenance(String name, String createdBy, String reviewedBy) {}

	@Bean
	WorkbenchPanelRead actionInstanceDirectory() {
		return new WorkbenchPanelRead("platform:Action", "instanceDirectory", (subject, parameters) ->
				actionService.listVisibleDefinitions(subject, null, null).stream()
						.map(action -> new ActionInstance(action.getId(), action.getName(), action.getStatus())).toList());
	}

	@Bean
	WorkbenchPanelRead actionInstanceProvenance() {
		return new WorkbenchPanelRead("platform:Action", "instanceProvenance", (subject, parameters) ->
				actionService.listVisibleDefinitions(subject, null, null).stream()
						.map(action -> new ActionProvenance(
								StringUtils.hasText(action.getName()) ? action.getName() : action.getId(),
								action.getCreatedBy(), action.getReviewedBy())).toList());
	}

	@Bean
	WorkbenchPanelRead actionPanelList() {
		return new WorkbenchPanelRead("platform:Action", "list", (subject, parameters) -> {
			String lang = LocaleContextHolder.getLocale().toLanguageTag();
			var actions = readDefinitions(subject, null, null, lang);
			var labels = actionRecordLabels(lang);
			ArrayNode records = objectMapper.createArrayNode();
			for (JsonNode action : actions) records.add(actionRecord(action, labels));
			return records;
		});
	}

	@Bean
	WorkbenchPanelRead actionPanelExecutionCatalog() {
		return new WorkbenchPanelRead("platform:Action", "executionCatalog", (subject, parameters) -> {
			if (!(parameters.get("ids") instanceof List<?> ids) || ids.isEmpty()
					|| ids.stream().anyMatch(id -> !(id instanceof String key) || key.isBlank()))
				throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Expected nonempty Action IDs");
			var candidates = actionService.queryPublishedByIds(subject.identity().domainId(),
					ids.stream().map(String.class::cast).toList());
			return executionCatalog(subject, candidates);
		});
	}

	@Bean
	WorkbenchPanelRead actionPanelSandboxCapability() {
		return new WorkbenchPanelRead("platform:Action", "sandboxCapability", (subject, parameters) -> {
			String lang = LocaleContextHolder.getLocale().toLanguageTag();
			var capability = sandboxPermissions.read(subject.identity().domainId());
			var sandbox = sandboxPermissionPresentation.present(capability, lang);
			return JSONObject.of("primaryKey", "domain",
					"label", langService.get(lang, "panels.dataAdapters.sandbox.title"),
					"fields", JSONObject.of("sandboxStatus", sandbox.status(), "sandboxDetail", sandbox.detail()),
					"fieldLabels", JSONObject.of(
							"sandboxStatus", langService.get(lang, "panels.dataAdapters.sandbox.status"),
							"sandboxDetail", langService.get(lang, "panels.dataAdapters.sandbox.detail")),
					"tones", JSONObject.of("sandboxStatus", sandbox.tone()),
					"outputs", JSONObject.of("sandboxStatus", capability.getString("status"),
							"sandboxSupported", capability.getBoolean("supported"),
							"sandboxCanCreateAndDrop", capability.getBoolean("canCreateAndDrop"),
							"sandboxReason", capability.getString("reason"),
							"sandboxProbeNote", capability.getString("probeNote")));
		});
	}

	@Bean
	WorkbenchPanelRead actionPanelRecord() {
		return actionDefinitionPanelRead("record", (action, lang) -> actionRecord(action, actionRecordLabels(lang)));
	}

	public String productGraphLabel(SubjectContext subject, String id) {
		Action action = ownedAction(id, subject.identity().domainId());
		if (action == null) return null;
		authorization.requireDefinition(subject, action);
		return action.getName();
	}

	@Bean
	WorkbenchPanelRead actionPanelTrialSummary() {
		return actionDefinitionPanelRead("trialSummary", this::actionTrialSummary);
	}

	@Bean
	WorkbenchPanelRead actionPanelTrialInput() {
		return new WorkbenchPanelRead("platform:Action", "trialInput", (subject, parameters) -> {
			String domain = subject.identity().domainId();
			Action action = ownedAction((String) parameters.get("primaryKey"), domain);
			if (action == null) return null;
			authorization.requireDefinition(subject, action);
			Function function = action.getFunction();
			List<JSONObject> paramDefs = function == null || function.getParameters() == null
					? List.of()
					: function.getParameters().stream()
							.map(parameter -> JSONObject.of("name", parameter.getName(), "type", parameter.getType(),
									"description", parameter.getDescription()))
							.toList();
			return JSONObject.of("parameters", paramDefs, "maxFileBytes", ActionExecutionFiles.MAX_FILE_BYTES);
		});
	}

	@Bean
	WorkbenchPanelRead actionPanelDefinition() {
		return actionDefinitionPanelRead("definition", (action, lang) -> action.get("definition"));
	}

	@Bean
	WorkbenchPanelRead actionPanelExplanation() {
		return actionDefinitionPanelRead("explanation", (action, lang) -> actionExplanation(action));
	}

	@Bean
	WorkbenchPanelRead actionPanelDerivedSummary() {
		return actionDerivedPanelRead("derivedSummary", ActionDerivedPanelPresentation::derivedSummary);
	}

	@Bean
	WorkbenchPanelRead actionPanelDerivedEffects() {
		return actionDerivedPanelRead("derivedEffects", ActionDerivedPanelPresentation::derivedEffects);
	}

	@Bean
	WorkbenchPanelRead actionPanelDerivedParameters() {
		return actionDerivedPanelRead("derivedParameters", ActionDerivedPanelPresentation::derivedParameters);
	}

	@Bean
	WorkbenchPanelRead actionPanelDerivedConditions() {
		return actionDerivedPanelRead("derivedConditions", ActionDerivedPanelPresentation::derivedConditions);
	}

	@Bean
	WorkbenchPanelRead actionPanelAnnotatedExplanation() {
		return actionDerivedPanelRead("annotatedExplanation", ActionDerivedPanelPresentation::annotatedExplanation);
	}

	@Bean
	WorkbenchPanelRead actionPanelForm() {
		return WorkbenchPanelRead.form("platform:Action", false, actionService::definitionForm);
	}

	@Bean
	WorkbenchPanelRead actionPanelCreateForm() {
		return WorkbenchPanelRead.form("platform:Action", true, actionService::definitionForm);
	}

	@Bean
	WorkbenchPanelRead actionPanelDeleteRefusal() {
		return new WorkbenchPanelRead("platform:Action", "deleteRefusal", (subject, parameters) ->
				JSONObject.of("reason", actionService.deleteRefusal((String) parameters.get("primaryKey"),
						LocaleContextHolder.getLocale().toLanguageTag(), subject)));
	}

	@Bean
	WorkbenchPanelRead actionPanelExecutionDefinitions() {
		return WorkbenchPanelRead.callerScopedMetadata("platform:Action", "executionDefinitions",
				(subject, parameters, scope) -> {
					if (!(parameters.get("actions") instanceof List<?> actions))
						throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Expected action descriptions");
					var results = new ArrayList<JSONObject>(actions.size());
					for (Object item : actions) {
						if (!(item instanceof Map<?, ?> description))
							throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Expected an action description");
						results.add(panelExecutionDescription(subject, description, scope));
					}
					return results;
				});
	}

	private JSONObject panelExecutionDescription(SubjectContext subject, Map<?, ?> description, ExecutionTarget scope) {
		try {
			return panelExecutionDefinition(subject, description, scope);
		} catch (ActionAuthorization.Denied refusal) {
			return JSONObject.of("status", "forbidden", "code", refusal.code(), "error", refusal.getMessage());
		} catch (OwnerRefusal refusal) {
			return JSONObject.of("status", "error", "code", refusal.code(), "error", refusal.getMessage());
		} catch (ResponseStatusException refusal) {
			if (refusal.getStatusCode().value() != 403) throw refusal;
			return JSONObject.of("status", "forbidden", "error", refusal.getReason());
		}
	}

	private JSONObject panelExecutionDefinition(SubjectContext subject, Map<?, ?> parameters, ExecutionTarget scope) {
		if (!(parameters.get("primaryKey") instanceof String id) || id.isBlank())
			throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Expected an action id");
		String lang = LocaleContextHolder.getLocale().toLanguageTag();
		Action action = ownedAction(id, subject.identity().domainId());
		if (action == null) throw new OwnerRefusal("ACTION_NOT_FOUND", "The action does not exist");
		var admission = admitExecutionDefinition(action, lang, () -> subject, scope);
		var object = parameters.get("object");
		var target = action.getTarget();
		var bound = new JSONObject();
		var readOnly = List.<String>of();
		if (target == null) {
			if (object != null)
				throw new OwnerRefusal("ACTION_NOT_OBJECT_ACTION", "This action does not act on an object");
		} else {
			if (object == null)
				throw new OwnerRefusal("ACTION_TARGET_REQUIRED", "This action requires a target object");
			if (!(object instanceof Map<?, ?> selected) || !(selected.get("className") instanceof String className)
					|| className.isBlank() || !(selected.get("primaryKey") instanceof String key) || key.isBlank())
				throw new OwnerRefusal("ACTION_TARGET_INVALID", "Expected an object class name and primary key");
			if (!target.className().equals(className))
				throw new OwnerRefusal("ACTION_TARGET_MISMATCH", "This action acts on another object type");
			bound.put(target.keyParameter(), key);
			readOnly = List.of(target.keyParameter());
		}
		try {
			actionService.requireExecutionForm(action, bound, readOnly, lang, subject, admission, scope);
		} catch (CallerScopeDenied refusal) {
			// The definition and binding were admitted. Only send the fields used to render the disabled button.
			var parametersForDisplay = action.getFunction().getParameters().stream()
					.map(parameter -> JSONObject.of("name", parameter.getName(), "type", parameter.getType(),
							"description", parameter.getDescription())).toList();
			var payload = JSONObject.of("id", action.getId(), "name", action.getName(), "target", target,
					"function", JSONObject.of("parameters", parametersForDisplay));
			if (Parameter.hasFileParameter(action.getFunction().getParameters())) {
				payload.put("maxFileBytes", ActionExecutionFiles.MAX_FILE_BYTES);
			}
			return JSONObject.of("status", "forbidden", "code", refusal.code(), "error", refusal.getMessage(), "payload", payload);
		}
		var definition = executionDefinition(action);
		return JSONObject.of("status", "ready", "payload", definition);
	}

	private Admission admitExecutionDefinition(Action action, String lang, Supplier<SubjectContext> subject, ExecutionTarget target) {
		if (!target.testing() && !Action.STATUS_PUBLISHED.equals(action.getStatus()))
			throw new OwnerRefusal("ACTION_NOT_EXECUTABLE", langService.get(lang, "Action.notPublished"));
		return authorization.requireExecution(subject.get(), action, new Standalone(), target);
	}

	private WorkbenchPanelRead actionDerivedPanelRead(String name,
			java.util.function.Function<ActionDerivedPanelPresentation, JsonNode> present) {
		return actionDefinitionPanelRead(name, (action, lang) ->
				present.apply(new ActionDerivedPanelPresentation(action, key -> langService.get(lang, key))));
	}

	private WorkbenchPanelRead actionDefinitionPanelRead(String name, BiFunction<ObjectNode, String, JsonNode> present) {
		return new WorkbenchPanelRead("platform:Action", name, (subject, parameters) -> {
			String domain = subject.identity().domainId();
			Action action = ownedAction((String) parameters.get("primaryKey"), domain);
			if (action == null) return null;
			String lang = LocaleContextHolder.getLocale().toLanguageTag();
			return present.apply(readDefinition(action, domain, lang, subject, false), lang);
		});
	}

	private ObjectNode actionRecordLabels(String lang) {
		var labels = objectMapper.createObjectNode();
		for (String field : List.of("status", "origin", "createdBy", "reviewedBy", "function", "updatedAt"))
			labels.put(field, langService.get(lang, "panels.action.fields." + field));
		return labels;
	}

	private ObjectNode actionRecord(JsonNode action, ObjectNode labels) {
		var record = actionRecordIdentity(action);
		// Match the panel's JavaScript trim semantics for stored descriptions.
		String description = action.path("description").asText("").replaceAll(
				"^[\\s\\p{Z}\\uFEFF]+|[\\s\\p{Z}\\uFEFF]+\\z", "");
		if (!description.isEmpty()) record.put("subtitle", description);
		record.set("fieldLabels", labels);
		var fields = record.putObject("fields");
		fields.put("status", action.path("statusLabel").asText(""));
		fields.put("origin", action.path("originLabel").asText(""));
		fields.put("createdBy", action.path("createdByName").asText(""));
		fields.put("reviewedBy", action.path("reviewedByName").asText(""));
		fields.put("function", action.path("function").path("name").asText(""));
		fields.put("updatedAt", action.hasNonNull("modifyTimestamp")
				? PANEL_UPDATED_AT.format(Instant.ofEpochMilli(action.get("modifyTimestamp").longValue())) : "");
		String tone = switch (action.path("status").asText("")) {
			case Action.STATUS_PUBLISHED -> "success";
			case Action.STATUS_PENDING_REVIEW -> "warning";
			case Action.STATUS_UNUSED -> "info";
			default -> null;
		};
		if (tone != null) record.putObject("tones").put("status", tone);
		record.set("outputs", actionTrialOutputs(action));
		return record;
	}

	private ObjectNode actionRecordIdentity(JsonNode action) {
		var record = objectMapper.createObjectNode();
		record.set("primaryKey", action.get("id"));
		record.set("label", action.get("name"));
		return record;
	}

	private ObjectNode actionTrialOutputs(JsonNode action) {
		var outputs = objectMapper.createObjectNode();
		outputs.set("actionStatus", action.get("status"));
		for (String key : List.of("trialStatus", "trialStatusLabel", "lastTrialAt", "lastTrialError",
				"publishBlockedCode", "publishBlockedReason"))
			outputs.set(key, action.get(key));
		return outputs;
	}

	private ObjectNode actionTrialSummary(ObjectNode action, String lang) {
		var record = actionRecordIdentity(action);
		var labels = record.putObject("fieldLabels");
		labels.put("trialStatus", langService.get(lang, "panels.action.trial.fields.status"));
		labels.put("lastTrialAt", langService.get(lang, "panels.action.trial.fields.testedAt"));
		labels.put("trialDetail", langService.get(lang, "panels.action.trial.fields.detail"));
		var outputs = actionTrialOutputs(action);
		var fields = record.putObject("fields");
		fields.set("trialStatus", outputs.get("trialStatusLabel"));
		fields.put("lastTrialAt", outputs.get("lastTrialAt").asText("—"));
		String trialStatus = outputs.get("trialStatus").asText();
		String detail = trialStatus.equals("failed") ? outputs.get("lastTrialError").asText(null) : null;
		if (detail == null) detail = outputs.get("publishBlockedReason").asText(null);
		if (detail == null) {
			detail = Action.STATUS_PUBLISHED.equals(outputs.get("actionStatus").asText())
					? langService.get(lang, "panels.action.trial.alreadyPublished")
					: trialStatus.equals("passed") && outputs.get("publishBlockedCode").isNull()
							? langService.get(lang, "panels.action.trial.readyToPublish") : "";
		}
		fields.put("trialDetail", detail);
		record.putObject("tones").put("trialStatus", switch (trialStatus) {
			case "passed" -> "success";
			case "failed" -> "danger";
			default -> "warning";
		});
		record.set("outputs", outputs);
		return record;
	}

	private ObjectNode actionExplanation(ObjectNode action) {
		var explanation = objectMapper.createObjectNode();
		var function = action.path("function");
		var files = function.path("files");
		if (files.isArray() && !files.isEmpty()) {
			explanation.set("files", files);
			if (files.size() == 1 && files.get(0).hasNonNull("content")) {
				explanation.set("code", files.get(0).get("content"));
			}
		}
		for (String key : List.of("codeHash", "explanationVersion", "businessMeaning"))
			if (action.hasNonNull(key)) explanation.set(key, action.get(key));
		if (action.hasNonNull("codeSegments")) explanation.set("codeSegments", action.get("codeSegments"));
		else explanation.putArray("codeSegments");
		return explanation;
	}

	private Action ownedAction(String id, String domain) {
		Action action = actionService.queryById(id);
		return action != null && domain.equals(action.getDomainId()) ? action : null;
	}

	private ObjectNode readDefinition(Action action, String domain, String lang, SubjectContext subject,
			boolean publicationReview) {
		if (publicationReview) authorization.requireEdit(subject, action);
		else authorization.requireDefinition(subject, action);
		return withDisplay(action, subjectNames(domain, List.of(action)), lang);
	}

	private ArrayNode readDefinitions(SubjectContext subject, String status, String className, String lang) {
		return withDisplay(actionService.listVisibleDefinitions(subject, status, className), subject.identity().domainId(), lang);
	}

	private Predicate<Action> visibleActions(SubjectContext subject, boolean execution) {
		return execution ? action -> authorization.standalone(subject, action, ExecutionTarget.LIVE).admitted()
				: action -> authorization.allowsDefinition(subject, action);
	}

	private List<JSONObject> executionCatalog(SubjectContext subject, List<Action> candidates) {
		return candidates.stream().filter(visibleActions(subject, true)).map(ActionController::executionDefinition).toList();
	}
	@PostMapping("/action/queryList")
    @ResponseBody
    public JSONObject queryList(@RequestHeader(value = ControllerConst.LANG_HEADER_KEY, defaultValue = "en") String lang,
		@RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			User user = SystemUtils.getCurUser();
			String status = param.getString("status");
			String className = param.getString("className");
            var subject = authorization.subject(user);
            boolean execution = "execute".equals(param.getString("purpose"));
            String selectedStatus = execution ? Action.STATUS_PUBLISHED : status;
            ret.put("success", true);
            if (param.getBooleanValue("countOnly")) {
                ret.put("data", JSONObject.of("total", actionService.count(selectedStatus, null, className, user.getDomainId(),
                        visibleActions(subject, execution))));
            } else if (execution) {
                ret.put("data", executionCatalog(subject, actionService.queryList(selectedStatus, null, className, user.getDomainId())));
            } else {
                ret.put("data", readDefinitions(subject, status, className, lang));
            }
		} catch (Exception e) {
            if (e instanceof ActionAuthorization.Denied denied) throw denied;
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}

    static JSONObject executionDefinition(Action action) {
        var function = action.getFunction();
        boolean hasFileParam = function != null && Parameter.hasFileParameter(function.getParameters());
        JSONObject def = JSONObject.of("id", action.getId(), "name", action.getName(), "target", action.getTarget(),
                "status", action.getStatus(), "description", action.getDescription(),
                "codeHash", action.getCodeHash(), "approvalMode", action.getApprovalMode(),
                "agentAvailable", !hasFileParam,
                "definition", JSONObject.of("affects", action.getDefinition().get("affects")),
                "function", function == null ? null : JSONObject.of("parameters", function.getParameters()));
        if (hasFileParam) {
            def.put("maxFileBytes", ActionExecutionFiles.MAX_FILE_BYTES);
            def.put("agentUnavailableReason", ActionExecutionFiles.AGENT_UNAVAILABLE_REASON);
        }
        return def;
    }

	@org.springframework.beans.factory.annotation.Autowired
	private io.ontomato.dataengine.service.SandboxPermissionService sandboxPermissions;
	@GetMapping("/action/sandboxCapability")
	public JSONObject sandboxCapability() {
		User user = SystemUtils.getCurUser();
		return JSONObject.of("success", true, "data", sandboxPermissions.read(user.getDomainId()));
	}
	@PostMapping("/action/definitionForm")
	@ResponseBody
	public JSONObject definitionForm(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang, @RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			var subject = authorization.subject(SystemUtils.getCurUser());
			ret.put("data", actionService.definitionForm(param, lang, subject));
			ret.put("success", true);
		} catch (Exception e) {
            if (e instanceof ActionAuthorization.Denied denied) throw denied;
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}

	@PostMapping("/action/setStatus")
	@ResponseBody
	public JSONObject setStatus(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang, @RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			User user = SystemUtils.getCurUser();
			List<ActionService.StatusResult> results = actionService.setStatus(user.getDomainId(), user.getId(),
                    statusIds(param), param.getString("status"), lang);
            if (results.stream().allMatch(result -> result.refusal() instanceof ActionAuthorization.Denied))
                throw (ActionAuthorization.Denied) results.getFirst().refusal();
			JSONArray items = new JSONArray();
			for (ActionService.StatusResult result : results) {
				if (result.data() != null) {
					items.add(JSONObject.of("id", result.id(), "outcome", "success", "data", result.data()));
				} else if (result.refusal() != null) {
					items.add(result.refusal().item(result.id()));
				} else {
					items.add(JSONObject.of("id", result.id(), "outcome", "failure",
							"error", JSONObject.of("message", result.error())));
				}
			}
			ret.put("data", JSONObject.of("items", items));
			ret.put("success", true);
		} catch (OwnerRefusal e) {
            if (e instanceof ActionAuthorization.Denied denied) throw denied;
			e.writeTo(ret);
		} catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}

	/** The ids a batch publication-status change acts on; Jackson binds the request array as a List. */
	private static List<String> statusIds(JSONObject param) {
		Object raw = param.get("ids");
		if (!(raw instanceof List<?> list) || list.isEmpty())
			throw new OwnerRefusal("ACTION_STATUS_INVALID", "ids: expected at least one action id");
		List<String> ids = new ArrayList<>();
		for (Object id : list) {
			if (!(id instanceof String text) || text.isBlank())
				throw new OwnerRefusal("ACTION_STATUS_INVALID", "ids: expected action ids");
			ids.add(text);
		}
		return ids;
	}

	@PostMapping("/action/re-explain")
	@ResponseBody
	public JSONObject reExplainActions(@RequestHeader(value = ControllerConst.LANG_HEADER_KEY, required = false) String lang,
			@RequestBody(required = false) JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			List<String> ids = new ArrayList<String>();
			JSONArray array = param == null ? null : param.getJSONArray("ids");
			if (array != null) {
				for (int i = 0; i < array.size(); i++) {
					ids.add(array.getString(i));
				}
			}
			Boolean missingOnly = param == null ? null : param.getBoolean("missingOnly");
			ret.put("success", true);
			ret.put("data", actionService.reExplainActions(ids, missingOnly == null || missingOnly, lang));
		} catch (Exception e) {
            if (e instanceof ActionAuthorization.Denied denied) throw denied;
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}
	@GetMapping("/action/export")
	public ResponseEntity<byte[]> exportActions(@RequestHeader(value = ControllerConst.LANG_HEADER_KEY, required = false) String lang) {
		try {
			byte[] data = actionService.exportActions(lang);
			return ResponseEntity.ok()
					.header(HttpHeaders.CONTENT_DISPOSITION, "attachment; filename=\"actions.zip\"")
					.contentType(MediaType.APPLICATION_OCTET_STREAM)
					.body(data);
		} catch (Exception e) {
            if (e instanceof ActionAuthorization.Denied denied) throw denied;
			log.error(e.getMessage(), e);
			return ResponseEntity.internalServerError().build();
		}
	}

	private static final long MAX_IMPORT_FILE_BYTES = 10L * 1024L * 1024L;

	@PostMapping("/action/import")
	@ResponseBody
	public JSONObject importActions(@RequestHeader(value = ControllerConst.LANG_HEADER_KEY, required = false) String lang,
			@RequestParam("file") MultipartFile file) {
		JSONObject ret = new JSONObject();
		try {
			if (file.getSize() > MAX_IMPORT_FILE_BYTES) {
				ret.put("success", false);
				ret.put("message", "File size exceeds 10MB limit");
				return ret;
			}
			ret = actionService.importActions(file.getBytes(), lang);
		} catch (Exception e) {
            if (e instanceof ActionAuthorization.Denied denied) throw denied;
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}
	@PostMapping("/action/find")
    @ResponseBody
    public JSONObject find(@RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			User user = SystemUtils.getCurUser();
			String question = param.getString("question");
			String className = param.getString("className");
			List<Action> actions;
			if (question == null || "".equals(question.trim())) {
				actions = actionService.queryList(Action.STATUS_PUBLISHED, null, className, user.getDomainId());
			} else {
				actions = actionService.find(question.trim(), className, user.getDomainId());
			}
			JSONArray actionDefs = new JSONArray();
            var subject = authorization.subject(user);
            for (Action action : actions) {
                if (!Action.STATUS_PUBLISHED.equals(action.getStatus()) || action.getFunction() == null
                        || !authorization.standalone(subject, action, ExecutionTarget.LIVE).admitted()) continue;
                JSONObject actionDef = new JSONObject();
                boolean hasFileParam = Parameter.hasFileParameter(action.getFunction().getParameters());
				actionDef.put("id", action.getId());
				actionDef.put("name", action.getName());
                actionDef.put("description", action.getDescription());
                actionDef.put("status", action.getStatus());
				actionDef.put("parameters", action.getFunction().getParameters());
				actionDef.put("returnDef", action.getFunction().getReturnDef());
				actionDef.put("definition", JSONObject.of("affects", action.getDefinition().get("affects")));
                actionDef.put("agentAvailable", !hasFileParam);
                if (hasFileParam) {
                    actionDef.put("maxFileBytes", ActionExecutionFiles.MAX_FILE_BYTES);
                    actionDef.put("agentUnavailableReason", ActionExecutionFiles.AGENT_UNAVAILABLE_REASON);
                }
				actionDefs.add(actionDef);
			}
			ret.put("success", true);
			ret.put("data", actionDefs);
		} catch (Exception e) {
            if (e instanceof ActionAuthorization.Denied denied) throw denied;
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}
	
	/**
	 * An Action's form: without {@code values} its fields and their initial text from the bound {@code parameters};
	 * with them the field errors, or the typed parameters that {@code /action/execute} then takes.
	 */
	@PostMapping("/action/form")
    @ResponseBody
    public JSONObject form(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang, @RequestBody JSONObject param,
            jakarta.servlet.http.HttpServletRequest request) {
		JSONObject ret = new JSONObject();
		try {
			JSONObject bound = param.getJSONObject("parameters");
			JSONArray readOnly = param.getJSONArray("readOnlyParameters");
            User user = SystemUtils.getCurUser();
            var permission = identityService.getCurrentUserDataPermission();
            var target = agentExecutionScope.target(request, user, permission, ExecutionTarget.LIVE);
            ret.put("data", actionService.form(param.getString("id"), bound == null ? new JSONObject() : bound,
					param.getJSONObject("values"), readOnly == null ? List.of() : readOnly.toJavaList(String.class),
					lang, user, permission, target));
			ret.put("success", true);
		} catch (OwnerRefusal e) {
            if (e instanceof ActionAuthorization.Denied denied) throw denied;
			e.writeTo(ret);
		} catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}

	@PostMapping(value = "/action/trial", consumes = "!" + MediaType.MULTIPART_FORM_DATA_VALUE)
	public JSONObject trial(@RequestHeader(value = ControllerConst.LANG_HEADER_KEY, defaultValue = "en") String lang,
			jakarta.servlet.http.HttpServletRequest executionRequest,
			@RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			if (!(param.get("id") instanceof String id) || id.isBlank())
				throw new OwnerRefusal("ACTION_TRIAL_INVALID", "id: expected a nonempty action id");
			JSONObject sample = trialObject(param, "sample");
			JSONObject parameters = trialObject(param, "parameters");
			User user = SystemUtils.getCurUser();
			Action action = ownedAction(id, user.getDomainId());
			JSONObject preparedParams = parameters;
			if (action != null && action.getFunction() != null) {
				preparedParams = ActionExecutionFiles.prepare(
						action.getFunction(), parameters, null, List.of(), "ACTION_TRIAL_INVALID").params();
			}
			ret.put("data", actionTrials.trialSavedAction(id, sample, preparedParams, lang, user,
					identityService.getCurrentUserDataPermission(), executionTimeout(user),
					callerToken(executionRequest)));
			ret.put("success", true);
		} catch (OwnerRefusal e) {
            if (e instanceof ActionAuthorization.Denied denied) throw denied;
			e.writeTo(ret);
		} catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}

	@PostMapping(value = "/action/trial", consumes = MediaType.MULTIPART_FORM_DATA_VALUE)
	public JSONObject trialMultipart(
			@RequestHeader(value = ControllerConst.LANG_HEADER_KEY, defaultValue = "en") String lang,
			jakarta.servlet.http.HttpServletRequest executionRequest,
			@RequestParam("id") String id,
			@RequestParam(value = "sample", required = false) String sampleJson,
			@RequestParam(value = "parameters", required = false) String parametersJson,
			@RequestParam(value = "fileMap", required = false) String fileMapJson,
			@RequestParam(value = "file", required = false) List<MultipartFile> files) {
		JSONObject ret = new JSONObject();
		try {
			if (id == null || id.isBlank())
				throw new OwnerRefusal("ACTION_TRIAL_INVALID", "id: expected a nonempty action id");
			JSONObject sample = parseTrialJsonObject(sampleJson, "sample");
			JSONObject parameters = parseTrialJsonObject(parametersJson, "parameters");
			User user = SystemUtils.getCurUser();
			Action action = ownedAction(id, user.getDomainId());
			if (action == null)
				throw new OwnerRefusal("ACTION_NOT_FOUND", langService.get(lang, "Action.notFound"));
			if (action.getFunction() == null)
				throw new OwnerRefusal("ACTION_TRIAL_INVALID", langService.get(lang, "Action.functionMissing"));
			ActionExecutionFiles.Prepared prepared = ActionExecutionFiles.prepare(
					action.getFunction(), parameters, fileMapJson, files, "ACTION_TRIAL_INVALID");
			ret.put("data", prepared.files().isEmpty()
					? actionTrials.trialSavedAction(id, sample, prepared.params(), lang, user,
							identityService.getCurrentUserDataPermission(), executionTimeout(user),
							callerToken(executionRequest))
					: actionTrials.trialSavedAction(id, sample, prepared.params(), lang, user,
							identityService.getCurrentUserDataPermission(), executionTimeout(user),
							callerToken(executionRequest), prepared.files()));
			ret.put("success", true);
		} catch (OwnerRefusal e) {
            if (e instanceof ActionAuthorization.Denied denied) throw denied;
			e.writeTo(ret);
		} catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}

	private static JSONObject parseTrialJsonObject(String raw, String field) {
		if (raw == null || raw.isBlank()) return null;
		Object parsed;
		try {
			parsed = com.alibaba.fastjson2.JSON.parse(raw);
		} catch (RuntimeException error) {
			throw new OwnerRefusal("ACTION_TRIAL_INVALID", field + ": expected a JSON object");
		}
		if (!(parsed instanceof JSONObject obj))
			throw new OwnerRefusal("ACTION_TRIAL_INVALID", field + ": expected an object");
		return obj;
	}

	private static JSONObject trialObject(JSONObject body, String field) {
		Object value = body.get(field);
		if (value != null && !(value instanceof Map<?, ?>))
			throw new OwnerRefusal("ACTION_TRIAL_INVALID", field + ": expected an object");
		return body.getJSONObject(field);
	}

	private int executionTimeout(User user) {
		BusinessConfig config = businessConfigService.get(user.getDomainId());
		return Math.max(1, (int) (config.getDslCookerTimeout() / 60000));
	}
	@PostMapping("/action/execute")
    @ResponseBody
    public JSONObject execute(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang,
    		jakarta.servlet.http.HttpServletRequest executionRequest,
    		@RequestParam("id") String id,
    		@RequestParam("param") String paramJson,
    		@RequestParam(value = "fileMap", required = false) String fileMapJson,
    		@RequestParam(value = "file", required = false) List<MultipartFile> files) {
		JSONObject ret = new JSONObject();
		PreviewExecution.refuseActionExecution(executionRequest);
		try {
			UserDataPermission curUserDataPermission = identityService.getCurrentUserDataPermission();
	    	User user = SystemUtils.getCurUser();
			var path = caseExecutionGuard.resolve(executionRequest, id, paramJson, user);
			boolean hasUploads = (files != null && !files.isEmpty()) || (fileMapJson != null && !fileMapJson.isBlank());
            if (path instanceof WorkflowStep && hasUploads)
                throw new ActionAuthorization.Denied("WORKFLOW_STEP_FORBIDDEN", "Workflow steps do not accept uploaded files.");
			Action action = ownedAction(id, user.getDomainId());
			boolean agentExecution = executionRequest.getHeader(OntologyAgentAccess.AGENT_EXECUTION_HEADER) != null;
			if (agentExecution && (hasUploads
					|| (action != null && action.getFunction() != null
							&& Parameter.hasFileParameter(action.getFunction().getParameters())))) {
				throw new OwnerRefusal("AGENT_UPLOAD_UNSUPPORTED", ActionExecutionFiles.AGENT_UNAVAILABLE_REASON);
			}
			JSONObject p = paramJson == null || paramJson.isBlank() ? new JSONObject() : JSONObject.parseObject(paramJson);
			List<ActionExecutionFiles.UploadedFile> uploadedFiles = List.of();
			if (action != null && action.getFunction() != null) {
				ActionExecutionFiles.Prepared prepared = ActionExecutionFiles.prepare(
						action.getFunction(), p, fileMapJson, files, "ACTION_FILE_INVALID");
				p = prepared.params();
				uploadedFiles = prepared.files();
			} else if (hasUploads) {
				throw new OwnerRefusal("ACTION_NOT_FOUND", langService.get(lang, "Action.notFound"));
			}
			int timeoutMinutes = executionTimeout(user);
			var target = agentExecutionScope.target(executionRequest, user, curUserDataPermission, ExecutionTarget.LIVE);
			String token = callerToken(executionRequest);
			PythonExecuteResult result = uploadedFiles.isEmpty()
					? actionService.execute(id, p, lang, user, curUserDataPermission, timeoutMinutes, target, path, token)
					: actionService.execute(id, p, lang, user, curUserDataPermission, timeoutMinutes, target, path, token, uploadedFiles);
			if (result.getError() != null && !"".equals(result.getError().trim())) {
				throw new Exception(result.getError());
			}
			ret.put("success", true);
			ret.put("data", result);
		} catch (OwnerRefusal e) {
            if (e instanceof ActionAuthorization.Denied denied) throw denied;
			e.writeTo(ret);
		} catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
            if (e instanceof org.springframework.web.server.ResponseStatusException denied && denied.getStatusCode().value() == 403) {
                ((ServletRequestAttributes) RequestContextHolder.currentRequestAttributes()).getResponse().setStatus(403);
                ret.put("code", 403);
            }
            io.ontomato.dataengine.service.ExecutionTarget.failure(ret,e);
		}
		return ret;
	}

	private static String callerToken(jakarta.servlet.http.HttpServletRequest request) {
		String token = request.getHeader("tk");
		if (token == null || token.isBlank()) {
			String authorization = request.getHeader("Authorization");
			if (authorization != null && authorization.regionMatches(true, 0, "Bearer ", 0, 7))
				token = authorization.substring(7);
		}
		return token == null || token.isBlank() ? null : token.trim();
	}

	/** The action's creator and reviewer ids become the names a reader sees; a missing subject stays null. */
	private ObjectNode withDisplay(Action action, Map<String, String> names, String lang) {
		return withDisplay(action, names, lang, actionTrialStore.latest(action));
	}

	private ObjectNode withDisplay(Action action, Map<String, String> names, String lang, ActionTrialStore.TrialSummary latest) {
		ObjectNode item = objectMapper.valueToTree(action);
		item.put("createdByName", names.get(action.getCreatedBy()));
		item.put("reviewedByName", names.get(action.getReviewedBy()));
		item.put("statusLabel", statusLabel(action.getStatus(), lang));
		item.put("originLabel", originLabel(action.getOrigin(), lang));
		String trialStatus = actionTrialStore.statusCode(latest);
		var block = actionTrialStore.publishBlock(action, latest, lang);
		item.put("trialStatus", trialStatus);
		item.put("trialStatusLabel", langService.get(lang, "Action.sandboxTrial." + trialStatus));
		item.put("lastTrialAt", latest == null ? null : latest.testedAt().toString());
		item.put("lastTrialError", "failed".equals(trialStatus) ? latest.error() : null);
		item.put("publishBlockedCode", block == null ? null : block.code());
		item.put("publishBlockedReason", block == null ? null : block.reason());
		labelKinds(item.path("codeSegments"), lang);
		labelKinds(item.path("definition").path("effects"), lang);
		return item;
	}

	/** Each explained code segment at every depth, and each derived effect, named by its kind in the reader's language. */
	private void labelKinds(JsonNode items, String lang) {
		for (JsonNode node : items) {
			ObjectNode item = (ObjectNode) node;
			item.put("kindLabel", langService.get(lang, "ActionSegment.kind." + item.path("kind").asText()));
			labelKinds(item.path("segs"), lang);
			labelKinds(item.path("trySegs"), lang);
			for (JsonNode group : item.path("catchs")) labelKinds(group.path("segs"), lang);
			for (JsonNode group : item.path("branchArms")) labelKinds(group.path("segs"), lang);
		}
	}

	private ArrayNode withDisplay(List<Action> actions, String domainId, String lang) {
		Map<String, String> names = subjectNames(domainId, actions);
		ArrayNode items = objectMapper.createArrayNode();
		var trials = actionTrialStore.latestByActions(domainId, actions);
		for (Action action : actions) items.add(withDisplay(action, names, lang, trials.get(action.getId())));
		return items;
	}

	private Map<String, String> subjectNames(String domainId, List<Action> actions) {
		var ids = actions.stream().flatMap(row -> Stream.of(row.getCreatedBy(), row.getReviewedBy()))
				.filter(Objects::nonNull).collect(Collectors.toSet());
		return subjectDirectory.displayNamesInDomain(domainId, ids);
	}

	private String statusLabel(String status, String lang) {
		if (status == null) return null;
		return switch (status) {
			case Action.STATUS_PENDING_REVIEW -> langService.get(lang, "PanelForm.status.pendingReview");
			case Action.STATUS_PUBLISHED -> langService.get(lang, "PanelForm.status.published");
			case Action.STATUS_UNUSED -> langService.get(lang, "PanelForm.status.unused");
			default -> status;
		};
	}

	private String originLabel(String origin, String lang) {
		if (origin == null) return null;
		return switch (origin) {
			case Action.ORIGIN_SYSTEM -> langService.get(lang, "PanelForm.origin.system");
			case Action.ORIGIN_USER -> langService.get(lang, "PanelForm.origin.user");
			default -> origin;
		};
	}
	
}
