package io.ontomato.dataengine.controller;

import io.ontomato.dataengine.service.authorization.ManagementRequestAccess.Owned;

import io.ontomato.dataengine.service.authorization.CapabilityDefinitions;
import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import io.ontomato.dataengine.service.authorization.DefinitionFirstPublication.Selection;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.Verb;
import static io.ontomato.dataengine.service.authorization.CapabilityDefinitions.access;

import io.ontomato.dataengine.bean.function.Function;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseEntity;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseBody;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import java.time.Instant;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeFormatterBuilder;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import io.ontomato.dataengine.panelreads.WorkbenchPanelRead;
import org.springframework.context.annotation.Bean;
import org.springframework.util.StringUtils;
import org.springframework.context.i18n.LocaleContextHolder;
import java.util.Objects;
import java.util.stream.Collectors;
import java.util.stream.Stream;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.PythonExecuteResult;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.bean.metricView.MetricView;
import io.ontomato.dataengine.bean.metricView.MetricViewContent;
import io.ontomato.dataengine.config.BusinessConfig;
import io.ontomato.dataengine.config.ControllerConst;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.service.BackendSessionEntrance;
import io.ontomato.dataengine.service.BusinessConfigService;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.MetricViewForm;
import io.ontomato.dataengine.service.MetricViewService;
import io.ontomato.dataengine.service.PanelFormFields;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.SessionCancelledException;
import io.ontomato.dataengine.service.SubjectDirectory;
import io.ontomato.dataengine.service.IdentityService;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import io.ontomato.dataengine.util.SseEmitterUtil;
import io.ontomato.dataengine.util.SystemUtils;

import lombok.extern.slf4j.Slf4j;

@Slf4j
@RestController
@Owned
public class MetricViewController {
    private static final List<String> PANEL_FIELDS = List.of("function", "origin", "status", "createdBy", "reviewedBy", "modified");
    private static final DateTimeFormatter PANEL_TIMESTAMP = new DateTimeFormatterBuilder().appendInstant(3).toFormatter();

    private final io.ontomato.dataengine.service.agent.AgentExecutionScope agentExecutionScope;

    public MetricViewController(io.ontomato.dataengine.service.agent.AgentExecutionScope agentExecutionScope) {
        this.agentExecutionScope = agentExecutionScope;
    }

	@Autowired
    private IdentityService identityService;
	
	@Autowired
	private BusinessConfigService businessConfigService;
	
	@Autowired
	private MetricViewService metricViewService;

    @Autowired private CapabilityDefinitions definitions;
	
	@Autowired
	private LangService langService;

	@Autowired
	private BackendSessionEntrance sessionEntrance;

	@Autowired
	private SubjectDirectory subjectDirectory;

	@Autowired
	private ObjectMapper objectMapper;
	
	@PostMapping("/metricView/generateFromNatureLanguage")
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
			Selection publication = objectMapper.convertValue(param.get("publicationAccess"), Selection.class);
            MetricView metricView = metricViewService.generateFromNatureLanguage(question, lang, user.getDomainId(), persistence, publication);
			if (metricView == null) {
				throw new Exception(langService.get(lang, "MetricView.notGenerated"));
			}
			ret.put("success", true);
			ret.put("data", metricView);
		} catch (org.springframework.web.server.ResponseStatusException e) {
            throw e;
        } catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}
	
	/**
	 * The metric a save writes. A request that names its submittedFields changes only those: the saved metric, or a new
	 * one's defaults, with each submitted field taken from the request. Without them, the request is the whole metric.
	 */
	private JSONObject submittedValues(JSONObject param, String domainId, String lang) {
		List<String> submitted = param.getList("submittedFields", String.class);
		param.remove("submittedFields");
		if (submitted == null) return param;
		String id = param.getString("id");
		JSONObject saved;
		if (id == null) {
			saved = MetricViewForm.defaults();
		} else {
			MetricView stored = metricViewService.queryById(id, domainId);
			if (stored == null) throw new OwnerRefusal("METRIC_VIEW_NOT_FOUND", langService.get(lang, "MetricView.notFound"));
			definitions.require(definitions.current(), access(stored, Verb.EDIT));
			saved = PanelFormFields.asset(stored);
		}
		JSONObject values = PanelFormFields.withSubmitted(saved, param, submitted);
		if (id != null) values.put("id", id);
		if (param.containsKey("explanationRef")) values.put("explanationRef", param.get("explanationRef"));
		return values;
	}

	@PostMapping("/metricView/save")
    @ResponseBody
    public JSONObject save(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang, @RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			User user = SystemUtils.getCurUser();
			if (param.containsKey("type")) throw new OwnerRefusal("METRIC_VIEW_TYPE_RETIRED", "MetricView type is retired; edit parameter bindings on a dynamic metric");
			String explanationRef = param.getString("explanationRef");
			JSONObject values = submittedValues(param, user.getDomainId(), lang);
            var acceptedFunction = Function.fromAsset(values);
            MetricView metricView = values.to(MetricView.class);
            metricView.setFunction(acceptedFunction);
			metricView.setDomainId(user.getDomainId());
			// The saved Function belongs to the caller's domain whatever the request says; the DAO keys the vector write by it.
			if (metricView.getFunction() != null) {
				metricView.getFunction().setDomainId(user.getDomainId());
			}
			Selection publication = objectMapper.convertValue(param.get("publicationAccess"), Selection.class);
            MetricView saved = (explanationRef == null && publication == null)
                    ? metricViewService.save(metricView, lang)
                    : (explanationRef == null
                            ? metricViewService.save(metricView, lang, publication)
                            : metricViewService.save(metricView, explanationRef, lang, publication));
            ret.put("data", withDisplay(saved, subjectNames(user.getDomainId(), List.of(saved)), lang));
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
	
	@PostMapping("/metricView/delete")
    @ResponseBody
    public JSONObject delete(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang, @RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			String id = param.getString("id");
			metricViewService.delete(id, SystemUtils.getCurUser().getDomainId(), lang);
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
	@PostMapping("/metricView/queryById")
    @ResponseBody
    public JSONObject queryById(@RequestHeader(value = ControllerConst.LANG_HEADER_KEY, defaultValue = "en") String lang,
    		@RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			String id = param.getString("id");
			User user = SystemUtils.getCurUser();
			ret.put("data", readMetric(id, lang, definitions.subject(user)));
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
	WorkbenchPanelRead metricViewPanelDeleteRefusal() {
		return new WorkbenchPanelRead("platform:MetricView", "deleteRefusal", (subject, parameters) ->
				JSONObject.of("reason", metricViewService.systemDeletionRefusal((String) parameters.get("primaryKey"),
						LocaleContextHolder.getLocale().toLanguageTag(), subject)));
	}

	@Bean
	WorkbenchPanelRead metricViewPanelCount() {
		return new WorkbenchPanelRead("platform:MetricView", "count", (subject, parameters) ->
				Map.of("rows", List.of(), "total", metricViewService.count(null, null, null, null, subject)));
	}
	@PostMapping("/metricView/queryList")
    @ResponseBody
    public JSONObject queryList(@RequestHeader(value = ControllerConst.LANG_HEADER_KEY, defaultValue = "en") String lang,
		@RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			User user = SystemUtils.getCurUser();
			String status = param.getString("status");
			String origin = param.getString("origin");
			String className = param.getString("className");
			ret.put("success", true);
            var subject = definitions.subject(user);
            if (param.getBooleanValue("countOnly")) {
                ret.put("data", JSONObject.of("total", metricViewService.count(status, null, className, origin, subject)));
                return ret;
            }
            ret.put("data", readMetrics(status, className, origin, lang, subject));
		} catch (org.springframework.web.server.ResponseStatusException e) {
            throw e;
        } catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}
	@GetMapping("/metricView/export")
	public ResponseEntity<byte[]> exportMetricViews(@RequestHeader(value = ControllerConst.LANG_HEADER_KEY, required = false) String lang) {
		try {
			byte[] data = metricViewService.exportMetricViews(SystemUtils.getCurUser().getDomainId(), lang);
			return ResponseEntity.ok()
					.header(HttpHeaders.CONTENT_DISPOSITION, "attachment; filename=\"metricViews.zip\"")
					.contentType(MediaType.APPLICATION_OCTET_STREAM)
					.body(data);
		} catch (org.springframework.web.server.ResponseStatusException e) {
            throw e;
        } catch (Exception e) {
			log.error(e.getMessage(), e);
			return ResponseEntity.internalServerError().build();
		}
	}

	private static final long MAX_IMPORT_FILE_BYTES = 10L * 1024L * 1024L;

	@PostMapping("/metricView/import")
	@ResponseBody
	public JSONObject importMetricViews(@RequestHeader(value = ControllerConst.LANG_HEADER_KEY, required = false) String lang,
			@RequestParam("file") MultipartFile file) {
		JSONObject ret = new JSONObject();
		try {
			if (file.getSize() > MAX_IMPORT_FILE_BYTES) {
				ret.put("success", false);
				ret.put("message", "File size exceeds 10MB limit");
				return ret;
			}
			ret = metricViewService.importMetricViews(file.getBytes(), lang);
		} catch (org.springframework.web.server.ResponseStatusException e) {
            throw e;
        } catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}
	@PostMapping("/metricView/form")
	@ResponseBody
	public JSONObject form(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang, @RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			ret.put("data", metricViewService.form(param, lang, definitions.current()));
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

	@PostMapping("/metricView/setStatus")
	@ResponseBody
	public JSONObject setStatus(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang, @RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			User user = SystemUtils.getCurUser();
			Selection publication = objectMapper.convertValue(param.get("publicationAccess"), Selection.class);
            var ids = statusIds(param);
            String status = param.getString("status");
            var results = publication == null ? metricViewService.setStatus(user.getDomainId(), ids, status, lang)
                    : metricViewService.setStatus(user.getDomainId(), ids, status, lang, publication);
			JSONArray items = new JSONArray();
			for (MetricViewService.StatusResult result : results) {
				if (result.refusal() != null) {
					items.add(result.refusal().item(result.id()));
					continue;
				}
				JSONObject item = JSONObject.of("id", result.id(),
						"outcome", result.error() == null ? "success" : "failure");
				if (result.error() == null) item.put("data", result.data());
				else item.put("error", JSONObject.of("message", result.error()));
				items.add(item);
			}
			ret.put("data", JSONObject.of("items", items));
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

	/** The ids a batch publication-status change acts on; Jackson binds the request array as a List. */
	private static List<String> statusIds(JSONObject param) {
		Object raw = param.get("ids");
		if (!(raw instanceof List<?> list) || list.isEmpty())
			throw new OwnerRefusal("METRIC_VIEW_STATUS_INVALID", "ids: expected at least one metric id");
		List<String> ids = new ArrayList<>();
		for (Object id : list) {
			if (!(id instanceof String text) || text.isBlank())
				throw new OwnerRefusal("METRIC_VIEW_STATUS_INVALID", "ids: expected metric ids");
			ids.add(text);
		}
		return ids;
	}

	private record MetricInstance(String id, String name, String status) {}
	private record MetricProvenance(String name, String createdBy, String reviewedBy) {}

	@Bean
	WorkbenchPanelRead metricViewInstanceDirectory() {
		return new WorkbenchPanelRead("platform:MetricView", "instanceDirectory", (subject, parameters) ->
				metricInstances(subject).map(metric -> new MetricInstance(metric.getId(), metric.getName(), metric.getStatus())).toList());
	}

	@Bean
	WorkbenchPanelRead metricViewInstanceProvenance() {
		return new WorkbenchPanelRead("platform:MetricView", "instanceProvenance", (subject, parameters) ->
				metricInstances(subject).map(metric -> new MetricProvenance(
						StringUtils.hasText(metric.getName()) ? metric.getName() : metric.getId(),
						metric.getCreatedBy(), metric.getReviewedBy())).toList());
	}

	private Stream<MetricView> metricInstances(SubjectContext subject) {
		return metricViewService.queryList(null, null, null, subject.identity().domainId()).stream()
				.filter(metric -> definitions.canRead(subject, access(metric, Verb.USE)));
	}

	@Bean
	WorkbenchPanelRead metricViewPanelList() {
		return metricViewCatalogueRead("list", false);
	}

	@Bean
	WorkbenchPanelRead metricViewPanelQuery() {
		return metricViewCatalogueRead("query", true);
	}

	@Bean
	WorkbenchPanelRead metricViewPanelRecord() {
		return new WorkbenchPanelRead("platform:MetricView", "record", (subject, parameters) -> {
			String lang = LocaleContextHolder.getLocale().toLanguageTag();
			MetricView metric = requireMetric((String) parameters.get("primaryKey"), lang, subject, null);
			var names = subjectNames(subject.identity().domainId(), List.of(metric));
			return panelRecord(metric, names, panelFieldLabels(lang), lang);
		});
	}

	@Bean
	WorkbenchPanelRead metricViewPanelForm() {
		return WorkbenchPanelRead.form("platform:MetricView", false, metricViewService::form);
	}

	@Bean
	WorkbenchPanelRead metricViewPanelCreateForm() {
		return WorkbenchPanelRead.form("platform:MetricView", true, metricViewService::form);
	}

	@Bean
	WorkbenchPanelRead metricViewPanelAnnotatedExplanation() {
		return new WorkbenchPanelRead("platform:MetricView", "annotatedExplanation", (subject, parameters) -> {
			String lang = LocaleContextHolder.getLocale().toLanguageTag();
			MetricView metric = requireMetric((String) parameters.get("primaryKey"), lang, subject, null);
			if (metric.getFunction() == null) return objectMapper.createObjectNode().set("segments", objectMapper.createArrayNode());
			return io.ontomato.dataengine.service.ActionDerivedPanelPresentation.forFunction(
					objectMapper.valueToTree(metric.getFunction()), key -> langService.get(lang, key));
		});
	}

	private WorkbenchPanelRead metricViewCatalogueRead(String name, boolean paged) {
		return new WorkbenchPanelRead("platform:MetricView", name, (subject, parameters) -> {
			String lang = LocaleContextHolder.getLocale().toLanguageTag();
			var metrics = visibleMetrics((String) parameters.get("status"), null, (String) parameters.get("origin"), subject);
			var names = subjectNames(subject.identity().domainId(), metrics);
			var labels = panelFieldLabels(lang);
			var records = metrics.stream().map(metric -> panelRecord(metric, names, labels, lang)).toList();
			return MetricFunctionPanelRecords.page(records, parameters, paged);
		});
	}

	private Map<String, String> panelFieldLabels(String lang) {
		Map<String, String> labels = new LinkedHashMap<>();
		for (String field : PANEL_FIELDS)
			labels.put(field, langService.get(lang, "panels.metricView.fields." + field));
		return labels;
	}

	private Map<String, Object> panelRecord(MetricView metric, Map<String, String> names, Map<String, String> labels, String lang) {
		var function = metric.getFunction();
		var modified = metric.getModifyTimestamp();
		Map<String, String> fields = new LinkedHashMap<>();
		fields.put("function", function == null ? "" : Objects.toString(function.getName(), ""));
		fields.put("origin", Objects.toString(originLabel(metric.getOrigin(), lang), ""));
		fields.put("status", Objects.toString(statusLabel(metric.getStatus(), lang), ""));
		fields.put("createdBy", Objects.toString(names.get(metric.getCreatedBy()), ""));
		fields.put("reviewedBy", Objects.toString(names.get(metric.getReviewedBy()), ""));
		fields.put("modified", modified == null ? "" : PANEL_TIMESTAMP.format(Instant.ofEpochMilli(modified)));

		String status = metric.getStatus();
		String tone = MetricView.STATUS_PUBLISHED.equals(status) ? "success"
				: MetricView.STATUS_PENDING_REVIEW.equals(status) ? "warning" : "info";
		Map<String, Object> record = new LinkedHashMap<>();
		record.put("primaryKey", metric.getId());
		record.put("label", metric.getName());
		if (StringUtils.hasLength(metric.getDescription())) record.put("subtitle", metric.getDescription());
		record.put("fieldLabels", labels);
		record.put("fields", fields);
		record.put("tones", Map.of("status", tone));
		return record;
	}

	private ObjectNode readMetric(String id, String lang, SubjectContext subject) {
		MetricView metric = requireMetric(id, lang, subject, "METRIC_VIEW_NOT_FOUND");
		return withDisplay(metric, subjectNames(subject.identity().domainId(), List.of(metric)), lang);
	}

	private MetricView requireMetric(String id, String lang, SubjectContext subject, String notFoundCode) {
		MetricView metric = metricViewService.queryById(id, subject.identity().domainId());
		if (metric == null) throw new OwnerRefusal(notFoundCode, langService.get(lang, "MetricView.notFound"));
		definitions.requireRead(subject, access(metric, Verb.USE));
		return metric;
	}

	private ArrayNode readMetrics(String status, String className, String origin, String lang, SubjectContext subject) {
		return withDisplay(visibleMetrics(status, className, origin, subject), subject.identity().domainId(), lang);
	}

	private List<MetricView> visibleMetrics(String status, String className, String origin, SubjectContext subject) {
		String expectedOrigin = origin == null ? "" : origin.trim();
		return metricViewService.queryList(status, null, className, subject.identity().domainId()).stream()
				.filter(metric -> expectedOrigin.isEmpty() || expectedOrigin.equals(metric.getOrigin()))
				.filter(metric -> definitions.canRead(subject, access(metric, Verb.USE))).toList();
	}

	/** Resolves the metric's creator and reviewer display names. */
	private ObjectNode withDisplay(MetricView metricView, Map<String, String> names, String lang) {
		ObjectNode item = objectMapper.valueToTree(metricView);
		item.put("createdByName", names.get(metricView.getCreatedBy()));
		item.put("reviewedByName", names.get(metricView.getReviewedBy()));
		item.put("statusLabel", statusLabel(metricView.getStatus(), lang));
		item.put("originLabel", originLabel(metricView.getOrigin(), lang));
		return item;
	}

	private ArrayNode withDisplay(List<MetricView> metricViews, String domainId, String lang) {
		Map<String, String> names = subjectNames(domainId, metricViews);
		ArrayNode items = objectMapper.createArrayNode();
		for (MetricView metricView : metricViews) items.add(withDisplay(metricView, names, lang));
		return items;
	}

	private Map<String, String> subjectNames(String domainId, List<MetricView> metricViews) {
		var ids = metricViews.stream().flatMap(row -> Stream.of(row.getCreatedBy(), row.getReviewedBy()))
				.filter(Objects::nonNull).collect(Collectors.toSet());
		return subjectDirectory.displayNamesInDomain(domainId, ids);
	}

	private String statusLabel(String status, String lang) {
		if (status == null) return null;
		return switch (status) {
			case MetricView.STATUS_PENDING_REVIEW -> langService.get(lang, "PanelForm.status.pendingReview");
			case MetricView.STATUS_PUBLISHED -> langService.get(lang, "PanelForm.status.published");
			case MetricView.STATUS_UNUSED -> langService.get(lang, "PanelForm.status.unused");
			default -> status;
		};
	}

	private String originLabel(String origin, String lang) {
		if (origin == null) return null;
		return switch (origin) {
			case MetricView.ORIGIN_SYSTEM -> langService.get(lang, "PanelForm.origin.system");
			case MetricView.ORIGIN_USER -> langService.get(lang, "PanelForm.origin.user");
			default -> origin;
		};
	}
	@PostMapping("/metricView/find")
    @ResponseBody
    public JSONObject find(@RequestBody JSONObject param) {
		JSONObject ret = new JSONObject();
		try {
			User user = SystemUtils.getCurUser();
			String question = param.getString("question");
			String className = param.getString("className");
			List<MetricView> metricViews;
			if (question == null || "".equals(question.trim())) {
				metricViews = metricViewService.queryList(MetricView.STATUS_PUBLISHED, null, className, user.getDomainId());
			} else {
				metricViews = metricViewService.find(question.trim(), className, user.getDomainId());
			}
			JSONArray metricViewDefs = new JSONArray();
			var subject = definitions.subject(user);
            for (MetricView metricView : metricViews) {
                if (!definitions.allows(subject, access(metricView, Verb.USE))) continue;
                JSONObject metricViewDef = new JSONObject();
				metricViewDef.put("id", metricView.getId());
				metricViewDef.put("name", metricView.getName());
				metricViewDef.put("logic", metricView.getFunction().getLogic());
                metricViewDef.put("parameters", metricView.getFunction().getParameters());
                metricViewDef.put("bindings", metricView.getBindings());
				metricViewDef.put("returnDef", metricView.getFunction().getReturnDef());
				metricViewDefs.add(metricViewDef);
			}
			ret.put("success", true);
			ret.put("data", metricViewDefs);
		} catch (org.springframework.web.server.ResponseStatusException e) {
            throw e;
        } catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
		}
		return ret;
	}
	@PostMapping("/metricView/test")
    @ResponseBody
    public JSONObject test(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang, @RequestBody JSONObject param, jakarta.servlet.http.HttpServletRequest executionRequest) {
		JSONObject ret = new JSONObject();
		try {
			UserDataPermission curUserDataPermission = identityService.getCurrentUserDataPermission();
	    	User user = SystemUtils.getCurUser();
			if (param.containsKey("type")) throw new OwnerRefusal("METRIC_VIEW_TYPE_RETIRED", "MetricView type is retired; edit parameter bindings on a dynamic metric");
            var acceptedFunction = Function.fromAsset(param);
            MetricView metricView = param.to(MetricView.class);
            metricView.setFunction(acceptedFunction);
			BusinessConfig businessConfig = businessConfigService.get(user.getDomainId());
    		int timeoutMinutes = Long.valueOf(businessConfig.getDslCookerTimeout() / 60000).intValue();
			if (timeoutMinutes <= 0) {
				timeoutMinutes = 1;
			}
			MetricViewContent metricViewContent = metricViewService.test(metricView, lang, user, curUserDataPermission, timeoutMinutes, agentExecutionScope.target(executionRequest,user,curUserDataPermission,io.ontomato.dataengine.service.ExecutionTarget.LIVE));
			ret.put("success", true);
			ret.put("data", metricViewContent);
		} catch (OwnerRefusal e) {
			e.writeTo(ret);
		} catch (org.springframework.web.server.ResponseStatusException e) {
            throw e;
        } catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
            io.ontomato.dataengine.service.ExecutionTarget.failure(ret,e);
		}
		return ret;
	}
	@PostMapping("/metricView/execute")
    @ResponseBody
    public JSONObject execute(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang, @RequestBody JSONObject param, jakarta.servlet.http.HttpServletRequest executionRequest) {
		JSONObject ret = new JSONObject();
		try {
			UserDataPermission curUserDataPermission = identityService.getCurrentUserDataPermission();
	    	User user = SystemUtils.getCurUser();
			String id = param.getString("id");
			JSONObject p = param.getJSONObject("param");
			BusinessConfig businessConfig = businessConfigService.get(user.getDomainId());
    		int timeoutMinutes = Long.valueOf(businessConfig.getDslCookerTimeout() / 60000).intValue();
			if (timeoutMinutes <= 0) {
				timeoutMinutes = 1;
			}
			Object[] o = metricViewService.execute(id, param.getString("bindingId"), p, param.getJSONObject("parameterTexts"), lang, user, curUserDataPermission, timeoutMinutes, agentExecutionScope.target(executionRequest,user,curUserDataPermission,io.ontomato.dataengine.service.ExecutionTarget.LIVE));
			ret.put("success", true);
			ret.put("data", o[0]);
			((PythonExecuteResult)o[1]).markCompleteness(ret);
		} catch (org.springframework.web.server.ResponseStatusException e) {
            throw e;
        } catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
            io.ontomato.dataengine.service.ExecutionTarget.failure(ret,e);
		}
		return ret;
	}
	@PostMapping("/metricView/testExecute")
    @ResponseBody
    public JSONObject testExecute(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang, @RequestBody JSONObject param, jakarta.servlet.http.HttpServletRequest executionRequest) {
		JSONObject ret = new JSONObject();
		try {
			UserDataPermission curUserDataPermission = identityService.getCurrentUserDataPermission();
	    	User user = SystemUtils.getCurUser();
			var acceptedFunction = Function.fromAsset(param.getJSONObject("metricView"));
            MetricView metricView = param.getJSONObject("metricView").to(MetricView.class);
            metricView.setFunction(acceptedFunction);
			JSONObject p = param.getJSONObject("param");
			BusinessConfig businessConfig = businessConfigService.get(user.getDomainId());
    		int timeoutMinutes = Long.valueOf(businessConfig.getDslCookerTimeout() / 60000).intValue();
			if (timeoutMinutes <= 0) {
				timeoutMinutes = 1;
			}
			Object[] o = metricViewService.testExecute(metricView, param.getString("bindingId"), p, lang, user, curUserDataPermission, timeoutMinutes, agentExecutionScope.target(executionRequest,user,curUserDataPermission,io.ontomato.dataengine.service.ExecutionTarget.LIVE));
			ret.put("success", true);
			ret.put("data", o[0]);
			((PythonExecuteResult)o[1]).markCompleteness(ret);
		} catch (OwnerRefusal e) {
			e.writeTo(ret);
		} catch (org.springframework.web.server.ResponseStatusException e) {
            throw e;
        } catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", e.getMessage());
            io.ontomato.dataengine.service.ExecutionTarget.failure(ret,e);
		}
		return ret;
	}

	private String failureMessage(Exception e) {
		String message = e.getMessage();
		if (message == null || message.isBlank()) {
			return e.getClass().getName();
		}
		return message;
	}
	
}
