package io.ontomato.dataengine.controller;

import io.ontomato.dataengine.service.authorization.ManagementRequestAccess.Owned;

import io.ontomato.dataengine.service.authorization.CapabilityDefinitions;
import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import io.ontomato.dataengine.service.authorization.DefinitionFirstPublication.Selection;
import io.ontomato.dataengine.service.authorization.AuthorizationService.Create;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.Kind;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.Verb;
import static io.ontomato.dataengine.service.authorization.CapabilityDefinitions.access;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import io.ontomato.dataengine.panelreads.WorkbenchPanelRead;
import org.springframework.context.annotation.Bean;
import org.springframework.context.i18n.LocaleContextHolder;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpStatus;
import org.springframework.util.StringUtils;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.ResponseBody;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

import com.alibaba.fastjson2.JSONObject;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.config.ControllerConst;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.service.FunctionCodeExplanationService;
import io.ontomato.dataengine.service.FunctionForm;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.FunctionReExplainJobService;
import io.ontomato.dataengine.service.FunctionService;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.MetricViewService;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.PanelFormFields;
import io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner;
import io.ontomato.dataengine.util.SystemUtils;

import lombok.extern.slf4j.Slf4j;

@Slf4j
@RestController
@Owned
public class FunctionController {
	
	@Autowired
	private FunctionService functionService;

	@Autowired
	private MetricViewService metricViewService;

    @Autowired private CapabilityDefinitions definitions;

	@Autowired
	private LangService langService;

	@Autowired
	private ObjectMapper objectMapper;

	@Autowired(required = false)
	private FunctionCodeExplanationService explanationService;

	@Autowired(required = false)
	private FunctionReExplainJobService reExplainJobService;

	/**
	 * The Function a save writes. A request that names its submittedFields changes only those: the saved Function, or a
	 * new one's defaults, with each submitted field taken from the request. Without them, the request is the whole Function.
	 */
	private JSONObject submittedValues(JSONObject param, String domainId, String lang) {
		List<String> submitted = param.getList("submittedFields", String.class);
		param.remove("submittedFields");
		if (submitted == null) return param;
		String id = param.getString("id");
		JSONObject saved;
		if (id == null) {
			saved = FunctionForm.defaultValues();
		} else {
			Function stored = functionService.queryById(id);
			if (stored == null || !domainId.equals(stored.getDomainId()))
				throw new OwnerRefusal("FUNCTION_NOT_FOUND", langService.get(lang, "Function.notFound"));
			if (!Function.OPERATION_PRODUCT.equals(stored.getOperation()))
                definitions.require(definitions.current(), access(stored, Verb.EDIT));
            saved = PanelFormFields.asset(stored);
		}
		JSONObject values = PanelFormFields.withSubmitted(saved, param, submitted);
		if (id != null) values.put("id", id);
		if (param.containsKey("explanationRef")) values.put("explanationRef", param.get("explanationRef"));
		return values;
	}

	@PostMapping("/function/save")
    @ResponseBody
    public JSONObject save(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang, @RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			User user = SystemUtils.getCurUser();
			Selection publication = objectMapper.convertValue(param.get("publicationAccess"), Selection.class);
			String explanationRef = param.getString("explanationRef");
			JSONObject values = submittedValues(param, user.getDomainId(), lang);
            Function function = Function.fromInput(values);
			function.setDomainId(user.getDomainId());
			Function saved = (explanationRef == null && publication == null)
					? functionService.save(function, lang)
					: (explanationRef == null
							? functionService.save(function, lang, publication)
							: functionService.save(function, explanationRef, lang, publication));
			ret.put("data", withDisplay(saved, lang));
			ret.put("success", true);
		} catch (OwnerRefusal e) {
			e.writeTo(ret);
		} catch (org.springframework.web.server.ResponseStatusException e) {
            throw e;
        } catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}

	@PostMapping("/function/explainDraft")
	@ResponseBody
	public JSONObject explainDraft(
			@RequestHeader(value = ControllerConst.LANG_HEADER_KEY, defaultValue = "en") String lang,
			@RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			if (explanationService == null) {
				throw new IllegalStateException("FunctionCodeExplanationService is not configured");
			}
			User user = SystemUtils.getCurUser();
			String operation = param.getString("operation");
			if (!Function.OPERATION_READ.equals(operation) && !Function.OPERATION_WRITE.equals(operation)) {
				throw new OwnerRefusal("FUNCTION_OPERATION_INVALID", "operation: expected OPERATION_READ or OPERATION_WRITE");
			}
			requireDraftExplanation(param.getJSONObject("target"), operation, user);
			List<FunctionFile> files = FunctionPackage.parseFilesInput(param.get("files"));
			List<Parameter> parameters = param.get("parameters") == null
					? List.of() : param.getList("parameters", Parameter.class);
			JSONObject columnLabels = param.getJSONObject("columnLabels");
			var explained = explanationService.explainDraft(
					operation, files, parameters, columnLabels, new Owner(user.getId(), user.getDomainId()), lang);
			JSONObject data = new JSONObject();
			data.put("explanationRef", explained.explanationRef());
			data.put("codeHash", explained.codeHash());
			data.put("explanationVersion", explained.explanationVersion());
			data.put("codeSegments", explained.codeSegments());
			data.put("businessMeaning", explained.businessMeaning());
			data.put("sourceAnalysis", explained.sourceAnalysis());
			ret.put("data", data);
			ret.put("success", true);
		} catch (OwnerRefusal e) {
			e.writeTo(ret);
		} catch (org.springframework.web.server.ResponseStatusException e) {
			throw e;
		} catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}

	private void requireDraftExplanation(JSONObject target, String operation, User user) {
		if (user == null || user.getDomainId() == null) {
			throw new ResponseStatusException(HttpStatus.FORBIDDEN, "A current domain credential is required");
		}
		if (target == null) {
			throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "An explanation target is required");
		}
		String domain = user.getDomainId();
		String id = target.getString("id");
		var subject = definitions.current();
		String kind = target.getString("kind");
		if ("metric".equals(kind) && Function.OPERATION_READ.equals(operation)) {
			if (id == null) {
				definitions.require(subject, new Create(Kind.METRIC));
			} else {
				var metric = metricViewService.queryById(id, domain);
				if (metric == null) throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Metric view not found");
				definitions.require(subject, access(metric, Verb.EDIT));
			}
		} else if ("function".equals(kind)) {
			if (id == null) {
				definitions.require(subject, new Create(CapabilityDefinitions.functionKind(operation)));
			} else {
				var function = functionService.queryById(id);
				if (function == null || !domain.equals(function.getDomainId()) || !operation.equals(function.getOperation())) {
					throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Function not found");
				}
				definitions.require(subject, access(function, Verb.EDIT));
			}
		} else {
			throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid explanation target");
		}
	}

	@PostMapping("/function/reExplain")
	@ResponseBody
	public JSONObject reExplain(
			@RequestHeader(value = ControllerConst.LANG_HEADER_KEY, defaultValue = "en") String lang,
			@RequestBody(required = false) JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			if (reExplainJobService == null) {
				throw new IllegalStateException("FunctionReExplainJobService is not configured");
			}
			User user = SystemUtils.getCurUser();
			List<String> ids = param == null ? null : param.getList("ids", String.class);
			Boolean missingOnly = param == null ? null : param.getBoolean("missingOnly");
			ret.put("data", reExplainJobService.start(ids, missingOnly == null || missingOnly, user, lang));
			ret.put("success", true);
		} catch (OwnerRefusal e) {
			e.writeTo(ret);
		} catch (org.springframework.web.server.ResponseStatusException e) {
			throw e;
		} catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}

	@GetMapping("/function/reExplain/latest")
	@ResponseBody
	public JSONObject reExplainLatest() {
		JSONObject ret = new JSONObject();
		try {
			if (reExplainJobService == null) {
				throw new IllegalStateException("FunctionReExplainJobService is not configured");
			}
			User user = SystemUtils.getCurUser();
			ret.put("data", reExplainJobService.latest(user));
			ret.put("success", true);
		} catch (OwnerRefusal e) {
			e.writeTo(ret);
		} catch (org.springframework.web.server.ResponseStatusException e) {
			throw e;
		} catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}

	@GetMapping("/function/reExplain/{jobId}")
	@ResponseBody
	public JSONObject reExplainStatus(@PathVariable("jobId") String jobId) {
		JSONObject ret = new JSONObject();
		try {
			if (reExplainJobService == null) {
				throw new IllegalStateException("FunctionReExplainJobService is not configured");
			}
			User user = SystemUtils.getCurUser();
			ret.put("data", reExplainJobService.status(jobId, user));
			ret.put("success", true);
		} catch (OwnerRefusal e) {
			e.writeTo(ret);
		} catch (org.springframework.web.server.ResponseStatusException e) {
			throw e;
		} catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}
	
	@PostMapping("/function/delete")
    @ResponseBody
    public JSONObject delete(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang, @RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			String id = param.getString("id");
			functionService.delete(id, SystemUtils.getCurUser().getDomainId(), lang);
			ret.put("success", true);
		} catch (OwnerRefusal e) {
			e.writeTo(ret);
		} catch (org.springframework.web.server.ResponseStatusException e) {
            throw e;
        } catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}
	
	@PostMapping("/function/queryById")
    @ResponseBody
    public JSONObject queryById(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang, @RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			String id = param.getString("id");
			User user = SystemUtils.getCurUser();
			ret.put("data", readFunction(id, lang, definitions.subject(user)));
			ret.put("success", true);
		} catch (OwnerRefusal e) {
			e.writeTo(ret);
		} catch (org.springframework.web.server.ResponseStatusException e) {
            throw e;
        } catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}
	@PostMapping("/function/form")
    @ResponseBody
    public JSONObject form(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang, @RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			ret.put("data", functionService.form(param, lang, definitions.current()));
			ret.put("success", true);
		} catch (OwnerRefusal e) {
			e.writeTo(ret);
		} catch (org.springframework.web.server.ResponseStatusException e) {
            throw e;
        } catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}

	@Bean
	WorkbenchPanelRead functionPanelDeleteRefusal() {
		return new WorkbenchPanelRead("platform:Function", "deleteRefusal", (subject, parameters) ->
				JSONObject.of("reason", functionService.deleteRefusal((String) parameters.get("primaryKey"),
						LocaleContextHolder.getLocale().toLanguageTag(), subject)));
	}

	@Bean
	WorkbenchPanelRead functionPanelCount() {
		return new WorkbenchPanelRead("platform:Function", "count", (subject, parameters) ->
				Map.of("rows", List.of(), "total", functionService.countVisible(subject)));
	}
	@PostMapping("/function/queryList")
    @ResponseBody
    public JSONObject queryList(@RequestHeader(value = ControllerConst.LANG_HEADER_KEY, defaultValue = "en") String lang,
		@RequestBody JSONObject param) {
		if (param.getBooleanValue("countOnly")) {
			User user = SystemUtils.getCurUser();
			if (param.containsKey("operation") || param.containsKey("className")) {
				throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "countOnly does not support operation or className");
			}
			return JSONObject.of("success", true, "data", JSONObject.of("total", functionService.countVisible(definitions.subject(user))));
		}
		JSONObject ret = new JSONObject();
		try {
			User user = SystemUtils.getCurUser();
			String operation = param.getString("operation");
			String className = param.getString("className");
			ret.put("data", readFunctions(operation, className, lang, definitions.subject(user)));
			ret.put("success", true);
		} catch (org.springframework.web.server.ResponseStatusException e) {
            throw e;
        } catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}

	private record FunctionInstance(String id, String name, String operation) {}

	@Bean
	WorkbenchPanelRead functionInstanceDirectory() {
		return new WorkbenchPanelRead("platform:Function", "instanceDirectory", (subject, parameters) ->
				functionService.listVisible(null, null, subject).stream()
						.map(function -> new FunctionInstance(function.getId(), function.getName(), function.getOperation())).toList());
	}

	@Bean
	WorkbenchPanelRead functionPanelList() {
		return functionCatalogueRead("list", false);
	}

	@Bean
	WorkbenchPanelRead functionPanelQuery() {
		return functionCatalogueRead("query", true);
	}

	@Bean
	WorkbenchPanelRead functionPanelRecord() {
		return new WorkbenchPanelRead("platform:Function", "record", (subject, parameters) -> {
			String lang = LocaleContextHolder.getLocale().toLanguageTag();
			Function function = requireFunction((String) parameters.get("primaryKey"), lang, subject, null);
			return panelRecord(function, panelFieldLabels(lang), lang);
		});
	}

	@Bean
	WorkbenchPanelRead functionPanelForm() {
		return WorkbenchPanelRead.form("platform:Function", false, functionService::form);
	}

	@Bean
	WorkbenchPanelRead functionPanelCreateForm() {
		return WorkbenchPanelRead.form("platform:Function", true, functionService::form);
	}

	@Bean
	WorkbenchPanelRead functionPanelAnnotatedExplanation() {
		return new WorkbenchPanelRead("platform:Function", "annotatedExplanation", (subject, parameters) -> {
			String lang = LocaleContextHolder.getLocale().toLanguageTag();
			Function function = requireFunction((String) parameters.get("primaryKey"), lang, subject, null);
			return io.ontomato.dataengine.service.ActionDerivedPanelPresentation.forFunction(
					objectMapper.valueToTree(function), key -> langService.get(lang, key));
		});
	}

	private WorkbenchPanelRead functionCatalogueRead(String name, boolean paged) {
		return new WorkbenchPanelRead("platform:Function", name, (subject, parameters) -> {
			String lang = LocaleContextHolder.getLocale().toLanguageTag();
			var functions = functionService.listVisible((String) parameters.get("operation"), null, subject);
			var labels = panelFieldLabels(lang);
			var records = functions.stream().map(function -> panelRecord(function, labels, lang)).toList();
			return MetricFunctionPanelRecords.page(records, parameters, paged);
		});
	}

	private Map<String, String> panelFieldLabels(String lang) {
		return Map.of("operation", langService.get(lang, "panels.function.fields.operation"));
	}

	private Map<String, Object> panelRecord(Function function, Map<String, String> labels, String lang) {
		Map<String, Object> record = new LinkedHashMap<>();
		record.put("primaryKey", function.getId());
		record.put("label", function.getName());
		if (StringUtils.hasLength(function.getDescription())) record.put("subtitle", function.getDescription());
		record.put("fieldLabels", labels);
		record.put("fields", Map.of("operation", Objects.toString(operationLabel(function.getOperation(), lang), "")));
		return record;
	}

	private ObjectNode readFunction(String id, String lang, SubjectContext subject) {
		return withDisplay(requireFunction(id, lang, subject, "FUNCTION_NOT_FOUND"), lang);
	}

	private Function requireFunction(String id, String lang, SubjectContext subject, String notFoundCode) {
		Function function = functionService.queryById(id);
		// A Function is read in its own domain, as the list and the form read it; elsewhere it does not exist.
		if (function == null || !subject.identity().domainId().equals(function.getDomainId()))
			throw new OwnerRefusal(notFoundCode, langService.get(lang, "Function.notFound"));
		if (!Function.OPERATION_PRODUCT.equals(function.getOperation()))
			definitions.requireRead(subject, access(function, Verb.USE));
		return function;
	}

	private ArrayNode readFunctions(String operation, String className, String lang, SubjectContext subject) {
		return withDisplay(functionService.listVisible(operation, className, subject), lang);
	}

	private ObjectNode withDisplay(Function function, String lang) {
		ObjectNode item = objectMapper.valueToTree(function);
		item.put("operationLabel", operationLabel(function.getOperation(), lang));
		return item;
	}

	private ArrayNode withDisplay(List<Function> functions, String lang) {
		ArrayNode items = objectMapper.createArrayNode();
		for (Function function : functions) items.add(withDisplay(function, lang));
		return items;
	}

	private String operationLabel(String operation, String lang) {
		if (operation == null) return null;
		return switch (operation) {
			case Function.OPERATION_READ -> langService.get(lang, "PanelForm.operation.read");
			case Function.OPERATION_WRITE -> langService.get(lang, "PanelForm.operation.write");
			case Function.OPERATION_PRODUCT -> langService.get(lang, "PanelForm.operation.product");
			default -> operation;
		};
	}
	
}
