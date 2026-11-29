package io.ontomato.dataengine.controller;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.config.BusinessConfig;
import io.ontomato.dataengine.config.ControllerConst;
import io.ontomato.dataengine.config.multisource.DataSourceEntry;
import io.ontomato.dataengine.config.multisource.MultiDataSourceDefinition;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.dataAdapter.ConfigurationProblem;
import io.ontomato.dataengine.dataAdapter.ConnectionSecretCodec;
import io.ontomato.dataengine.dataAdapter.DataAdapter;
import io.ontomato.dataengine.dataAdapter.DataAdapterConnection;
import io.ontomato.dataengine.dataAdapter.DataAdapterConnectionField;
import io.ontomato.dataengine.dataAdapter.DataAdapterConnectionTester;
import io.ontomato.dataengine.dataAdapter.DataAdapterProvider;
import io.ontomato.dataengine.dataAdapter.DataAdapterRegistry;
import io.ontomato.dataengine.dataAdapter.MultiDataSourceValidator;
import io.ontomato.dataengine.panelreads.WorkbenchPanelRead;
import io.ontomato.dataengine.service.AdminService;
import io.ontomato.dataengine.service.BusinessConfigService;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.SandboxPermissionPresentation;
import io.ontomato.dataengine.service.SandboxPermissionService;
import io.ontomato.dataengine.service.authorization.ManagementOperations;
import io.ontomato.dataengine.service.authorization.ManagementOperations.Operation;
import io.ontomato.dataengine.service.authorization.ManagementRequestAccess;
import io.ontomato.dataengine.service.authorization.ManagementRequestAccess.Owned;
import io.ontomato.dataengine.service.vector.VectorRebuildService;
import io.ontomato.dataengine.service.vector.VectorRebuildStatus;
import io.ontomato.dataengine.util.SystemUtils;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.stream.Collectors;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.annotation.Bean;
import org.springframework.context.i18n.LocaleContextHolder;
import org.springframework.stereotype.Component;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.ResponseBody;
import org.springframework.web.bind.annotation.RestController;

@Slf4j
@RestController
@Owned
public class BusinessConfigController {

    private static final String GENERAL_READ = "settings.general.read";
    private static final String GENERAL_CHANGE = "settings.general.change";
    private static final String CONNECTIONS_READ = "settings.connections.read";
    private static final String CONNECTIONS_CHANGE = "settings.connections.change";
    private static final String CONNECTIONS_TEST = "settings.connections.test";
    private static final String CONNECTIONS_PROBE = "settings.connections.probe-sandbox";
    private static final String VECTORS_READ = "settings.vectors.read";
    static final String VECTORS_CHANGE = "settings.vectors.change";
    private static final String DIAGNOSTIC_READ = "records.monitoring.config.read";

    @Component
    public static final class Operations implements ManagementOperations.Contributor {
        @Override
        public List<Operation> managementOperations() {
            return List.of(
                new Operation(GENERAL_READ, "Read general settings", ManagementOperations.Access.READ),
                new Operation(GENERAL_CHANGE, "Change general settings", ManagementOperations.Access.CHANGE),
                new Operation(CONNECTIONS_READ, "Read data connections", ManagementOperations.Access.READ),
                new Operation(CONNECTIONS_CHANGE, "Change data connections", ManagementOperations.Access.CHANGE),
                new Operation(CONNECTIONS_TEST, "Test data connections", ManagementOperations.Access.CHANGE),
                new Operation(CONNECTIONS_PROBE, "Probe the sandbox connection", ManagementOperations.Access.CHANGE),
                new Operation(VECTORS_READ, "Read vector index configuration", ManagementOperations.Access.READ),
                new Operation(VECTORS_CHANGE, "Change vector index configuration", ManagementOperations.Access.CHANGE),
                new Operation(DIAGNOSTIC_READ, "Read monitoring configuration", ManagementOperations.Access.READ));
        }
    }

	@Autowired
	private ManagementRequestAccess management;

	private static final String MULTI = "multi";

	@Autowired
	private BusinessConfigService businessConfigService;



	@Autowired
	private LangService langService;

	@Autowired
	private VectorRebuildService vectorRebuildService;

	@Autowired
	private ConnectionSecretCodec connectionSecretCodec;

	
	@Autowired
	private DataAdapterRegistry dataAdapterRegistry;

	@Autowired
	private AdminService adminService;

	@Autowired
	private SandboxPermissionService sandboxPermissions;

    @Autowired
    private SandboxPermissionPresentation sandboxPermissionPresentation;
	
	@GetMapping("/businessConfig/vectorRebuildStatus")
    @ResponseBody
    @Owned
    public JSONObject vectorRebuildStatus() {
        User user = management.require(VECTORS_READ);
    	JSONObject ret = new JSONObject();
    	try {
    		VectorRebuildStatus status = vectorRebuildService.status(user.getDomainId());
    		ret.put("data", status);
    		ret.put("success", true);
    	} catch (Exception e) {
    		log.error(e.getMessage(), e);
    		ret.put("success", false);
    		ret.put("message", e.getMessage());
    	}
		return ret;
	}

    @Bean
    WorkbenchPanelRead vectorRebuildPanelRead(io.ontomato.dataengine.service.vector.VectorRebuildPanel panel) {
        return new WorkbenchPanelRead("platform:ModelUsage", "vectorRebuild", (subject, parameters) -> {
            if (!"domain".equals(parameters.get("primaryKey"))) {
                throw new OwnerRefusal("NOT_FOUND", "Domain model usage not found");
            }
            management.require(subject, VECTORS_READ);
            return panel.record(vectorRebuildService.status(subject.identity().domainId()),
                    LocaleContextHolder.getLocale().toLanguageTag());
        });
    }

	@PostMapping("/businessConfig/rebuildVectors")
    @ResponseBody
    @Owned
    public JSONObject rebuildVectors(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang) {
        User user = management.require(VECTORS_CHANGE);
    	JSONObject ret = new JSONObject();
    	try {
    		vectorRebuildService.start(user.getDomainId(), lang);
    		ret.put("success", true);
    	} catch (Exception e) {
    		log.error(e.getMessage(), e);
    		ret.put("success", false);
    		ret.put("message", e.getMessage());
    	}
		return ret;
	}
	
    @PostMapping("/businessConfig/pauseVectorRebuild")
    @ResponseBody
    @Owned
    public JSONObject pauseVectorRebuild(@RequestHeader(ControllerConst.LANG_HEADER_KEY) String lang) {
        User user = management.require(VECTORS_CHANGE);
        JSONObject ret = new JSONObject();
        try {
            vectorRebuildService.pause(user.getDomainId(), lang);
            ret.put("success", true);
        } catch (Exception e) {
            log.error(e.getMessage(), e);
            ret.put("success", false);
            ret.put("message", e.getMessage());
        }
        return ret;
    }

    @PostMapping("/businessConfig/saveKnowledgeMaxResult")
    public JSONObject saveKnowledgeMaxResult(@RequestBody Map<String, Object> input) {
        return saveSingleGeneralSetting(input, KNOWLEDGE_MAX_RESULT, KNOWLEDGE_MAX_RESULT);
    }

    @PostMapping("/businessConfig/saveDslCookerTimeout")
    public JSONObject saveDslCookerTimeout(@RequestBody Map<String, Object> input) {
        return saveSingleGeneralSetting(input, "dslCookerTimeout", DSL_TIMEOUT_SECONDS);
    }

    @PostMapping("/businessConfig/saveLang")
    public JSONObject saveLang(@RequestBody Map<String, Object> input) {
        return saveSingleGeneralSetting(input, GENERAL_LANGUAGE, GENERAL_LANGUAGE);
    }

	@GetMapping("/businessConfig/dataAdapters")
    @ResponseBody
    public JSONObject dataAdapters() {
        User user = SystemUtils.getCurUser();
        return JSONObject.of("success", true, "data", readDataAdapterCatalogue(businessConfigService.get(user.getDomainId()).getDataAdapter()));
    }

    private JSONObject readDataAdapterCatalogue(String currentType) {
		JSONArray adapters = new JSONArray();
    	for (DataAdapterProvider provider : dataAdapterRegistry.installed()) {
    		JSONObject item = new JSONObject();
    		item.put("type", provider.type());
    		item.put("label", provider.label());
			item.put("requiresJoinFields", provider.requiresJoinFields());
    		item.put("fields", provider.connectionFields());
    		item.put("examples", provider.connectionExamples());
			JSONArray fieldInfos = new JSONArray();
			for (DataAdapterConnectionField field : provider.connectionFieldDefinitions()) {
				JSONObject info = new JSONObject();
				info.put("name", field.name());
				info.put("label", field.label());
				info.put("required", field.required());
				info.put("secret", field.secret());
				info.put("example", field.example());
				info.put("fullWidth", field.fullWidth());
				fieldInfos.add(info);
			}
			item.put("fieldInfos", fieldInfos);
			adapters.add(item);
    	}
		// The current domain's adapter type without its saved connections: what non-management readers need.
        return JSONObject.of("currentType", currentType, "adapters", adapters);
    }

	@PostMapping("/businessConfig/useDataAdapter")
    @ResponseBody
    @Owned
    public JSONObject useDataAdapter(@RequestBody JSONObject input) {
        User user = management.require(CONNECTIONS_CHANGE);
    	JSONObject ret = new JSONObject();
    	try {
    		DataAdapterProvider provider = dataAdapterRegistry.provider(input.getString("type"));
    		if (MULTI.equals(provider.type())) {
    			throw new IllegalArgumentException("The multi data adapter is saved through /businessConfig/useMultiDataSource");
    		}
    		BusinessConfig businessConfig = businessConfigService.get(user.getDomainId());
    		DataAdapterConnection connection = connectionOf(provider, input);
    		if (connectionSecretCodec != null) {
    			connectionSecretCodec.keepMasked(provider.type(),
    					businessConfig.getDataAdapterConnections().get(provider.type()), connection);
    		}
    		businessConfig.getDataAdapterConnections().put(provider.type(), connection);
    		businessConfig.setDataAdapter(provider.type());
    		businessConfigService.set(businessConfig, user.getDomainId());
            ret.put("data", JSONObject.of("sandboxCapability",
                    sandboxPermissions.check(user.getDomainId(), businessConfig)));
    		ret.put("success", true);
    	} catch (Exception e) {
    		log.error(e.getMessage(), e);
    		ret.put("success", false);
    		ret.put("message", e.getMessage());
    	}
		return ret;
	}

	/**
	 * Switch the current domain to the multi data adapter with the given definition.
	 *
	 * <p>The definition is checked on its own and against the domain's ontomap under the multi adapter's
	 * rules; nothing is saved unless both pass, and a failure lists every located problem. Each source keeps
	 * only the connection fields its type declares. The single-source connections are left untouched.</p>
	 */
	@PostMapping("/businessConfig/useMultiDataSource")
    @ResponseBody
    @Owned
    public JSONObject useMultiDataSource(@RequestBody JSONObject input) {
        User user = management.require(CONNECTIONS_CHANGE);
    	JSONObject ret = new JSONObject();
    	try {
    		MultiDataSourceDefinition definition = input.to(MultiDataSourceDefinition.class);
    		List<ConfigurationProblem> problems = MultiDataSourceValidator.problems(definition, dataAdapterRegistry);
    		if (problems.isEmpty()) {
    			for (DataSourceEntry source : definition.getDataSources()) {
    				DataAdapterConnection given = source.getConnection();
    				source.setConnection(connectionOf(dataAdapterRegistry.provider(source.getAdapterType()),
    						given == null ? new JSONObject() : JSONObject.from(given)));
    			}
    			BusinessConfig businessConfig = businessConfigService.get(user.getDomainId());
    			if (connectionSecretCodec != null) {
    				connectionSecretCodec.keepMaskedMulti(businessConfig, definition);
    			}
    			businessConfig.setMultiDataSource(definition);
    			businessConfig.setDataAdapter(MULTI);
    			Map<String, Object> jsonRule = adminService.getJSONRule(user.getDomainId());
    			problems = dataAdapterRegistry.create(businessConfig, jsonRule).validateOntoMap(jsonRule);
    			if (problems.isEmpty()) {
    				businessConfigService.set(businessConfig, user.getDomainId());
                    ret.put("data", JSONObject.of("sandboxCapability",
                            sandboxPermissions.check(user.getDomainId(), businessConfig)));
    				ret.put("success", true);
    				return ret;
    			}
    		}
    		ret.put("success", false);
    		ret.put("message", "Invalid multi-source configuration: "
    				+ String.join("; ", problems.stream().map(ConfigurationProblem::detail).toList()));
    		ret.put("data", JSONObject.of("problems", problems));
    	} catch (Exception e) {
    		log.error(e.getMessage(), e);
    		ret.put("success", false);
    		ret.put("message", e.getMessage());
    	}
		return ret;
	}

	@PostMapping("/businessConfig/testDataAdapter")
	@ResponseBody
	@Owned
	public JSONObject testDataAdapter(@RequestBody JSONObject input) {
		User user = management.require(CONNECTIONS_TEST);
		JSONObject ret = new JSONObject();
		try {
			DataAdapterProvider provider = dataAdapterRegistry.provider(input.getString("type"));
			String sourceId = input.getString("sourceId");
			DataAdapterConnection candidate = connectionOf(provider, input);
			if (connectionSecretCodec != null) {
				BusinessConfig stored = businessConfigService.get(user.getDomainId());
				DataAdapterConnection saved = stored.getDataAdapterConnections().get(provider.type());
				var multiSource = stored.getMultiDataSource();
				if (sourceId != null && !sourceId.isBlank() && multiSource != null) {
					DataSourceEntry source = multiSource.source(sourceId);
					if (source != null && provider.type().equals(source.getAdapterType())) saved = source.getConnection();
				}
				connectionSecretCodec.keepMasked(provider.type(), saved, candidate);
			}
			DataAdapter adapter = dataAdapterRegistry.createForTest(provider.type(), candidate);
			JSONObject report = adapter.testConnection();
			report.put("sandboxCapability", sandboxPermissions.test(user.getDomainId(), provider.type(), candidate, adapter));
			ret.put("data", report);
			ret.put("success", true);
		} catch (Exception e) {
			log.error(e.getMessage(), e);
			ret.put("success", false);
			ret.put("message", DataAdapterConnectionTester.failureMessage(e));
		}
		return ret;
	}

	/**
	 * The request values of the fields this provider declares; undeclared fields are ignored.
	 *
	 * <p>Every declared field is copied by name into the flat connection map, so the shared
	 * controller has no knowledge of url/user/password or of any other adapter's vocabulary.
	 * A value may be sent flat (the normal wire shape) or under {@code properties} (kept as a
	 * compatibility path for clients that already build the nested shape).</p>
	 */
	private static DataAdapterConnection connectionOf(DataAdapterProvider provider, JSONObject input) {
		DataAdapterConnection connection = new DataAdapterConnection();
		JSONObject nested = input.getJSONObject("properties");
		for (String field : provider.connectionFields()) {
			String value = input.getString(field);
			if (value == null && nested != null) {
				value = nested.getString(field);
			}
			if (value != null) {
				connection.put(field, value);
			}
		}
		validateConnection(provider, connection);
		return connection;
	}

	private static void validateConnection(DataAdapterProvider provider, DataAdapterConnection connection) {
		for (DataAdapterConnectionField field : provider.connectionFieldDefinitions()) {
			if (!field.required()) {
				continue;
			}
			String value = connection.get(field.name());
			if (value == null || value.isBlank()) {
				throw new IllegalArgumentException(
						"Connection field '" + field.name() + "' is required");
			}
		}
	}
    @GetMapping("/businessConfig/generalForm")
    @Owned
    public JSONObject generalForm(@RequestHeader(value = ControllerConst.LANG_HEADER_KEY, required = false) String locale) {
        User user = management.require(GENERAL_READ);
        return readGeneralForm(user.getDomainId(), locale);
    }

    private static final String GENERAL_KEY = "general";
    private static final String KNOWLEDGE_MAX_RESULT = "knowledgeMaxResult";
    private static final String DSL_TIMEOUT_SECONDS = "dslCookerTimeoutSeconds";
    private static final String GENERAL_LANGUAGE = "lang";
    private static final long MAX_DSL_TIMEOUT_SECONDS = 9_007_199_254_740L;
    private static final List<String> GENERAL_FIELDS = List.of(KNOWLEDGE_MAX_RESULT, DSL_TIMEOUT_SECONDS, GENERAL_LANGUAGE);
    private static final List<GeneralLanguage> GENERAL_LANGUAGES = List.of(
            new GeneralLanguage("zh-CN", "简体中文"), new GeneralLanguage("zh-TW", "繁體中文"),
            new GeneralLanguage("en", "English"), new GeneralLanguage("ja", "日本語"),
            new GeneralLanguage("fr", "Français"), new GeneralLanguage("it", "Italiano"),
            new GeneralLanguage("de", "Deutsch"), new GeneralLanguage("ar", "العربية"));

    private record GeneralLanguage(String value, String label) {
        JSONObject option() {
            return JSONObject.of("value", value, "label", label, "description", null,
                    "disabled", false, "disabledReason", null);
        }
    }

    @Bean
    WorkbenchPanelRead generalSettingsPanelList() {
        return generalSettingsPanelRead("list", false);
    }

    @Bean
    WorkbenchPanelRead generalSettingsPanelRecord() {
        return generalSettingsPanelRead("record", true);
    }

    @Bean
    WorkbenchPanelRead generalSettingsPanelForm() {
        return generalSettingsPanelRead("form", true);
    }

    private WorkbenchPanelRead generalSettingsPanelRead(String name, boolean selected) {
        return new WorkbenchPanelRead("platform:GeneralSettings", name, (subject, parameters) -> {
            management.require(subject, GENERAL_READ);
            if (selected && !GENERAL_KEY.equals(parameters.get("primaryKey")))
                throw new OwnerRefusal("NOT_FOUND", "General settings not found");
            String locale = LocaleContextHolder.getLocale().toLanguageTag();
            BusinessConfig settings = businessConfigService.get(subject.identity().domainId());
            var languages = generalLanguages();
            var values = generalValues(settings, languages);
            var captions = generalFieldCaptions(locale);
            if ("form".equals(name))
                return generalPanelForm(locale, values, captions, languages, parameters.get("values"));
            var fields = JSONObject.of(KNOWLEDGE_MAX_RESULT, values.get(KNOWLEDGE_MAX_RESULT).toString(),
                    DSL_TIMEOUT_SECONDS, values.get(DSL_TIMEOUT_SECONDS).toString(), GENERAL_LANGUAGE, generalLanguage(settings, languages).label());
            var fieldLabels = new JSONObject();
            for (String field : GENERAL_FIELDS) fieldLabels.put(field, captions.getJSONObject(field).getString("label"));
            var record = JSONObject.of("primaryKey", GENERAL_KEY, "label", langService.get(locale, "GeneralSettings.title"),
                    "fields", fields, "fieldLabels", fieldLabels);
            return "list".equals(name) ? List.of(record) : record;
        });
    }

    private List<GeneralLanguage> generalLanguages() {
        var installed = langService.installedLanguages();
        return GENERAL_LANGUAGES.stream().filter(language -> installed.contains(language.value())).toList();
    }

    private static GeneralLanguage generalLanguage(BusinessConfig settings, List<GeneralLanguage> languages) {
        return languages.stream().filter(option -> option.value().equals(settings.getLang()))
                .findFirst().orElseGet(languages::getFirst);
    }

    private static Map<String, Object> generalValues(BusinessConfig settings, List<GeneralLanguage> languages) {
        Long timeout = settings.getDslCookerTimeout();
        var values = new LinkedHashMap<String, Object>();
        values.put(KNOWLEDGE_MAX_RESULT, Math.max(1, settings.getKnowledgeMaxResult()));
        values.put(DSL_TIMEOUT_SECONDS, Math.max(1L, Math.round((timeout == null ? 300_000L : timeout) / 1000.0)));
        values.put(GENERAL_LANGUAGE, generalLanguage(settings, languages).value());
        return values;
    }

    public record GeneralSaveInput(Object values, List<String> submittedFields) {}

    @PostMapping("/businessConfig/saveGeneral")
    public JSONObject saveGeneral(@RequestBody GeneralSaveInput input) {
        var user = management.require(GENERAL_READ);
        return saveGeneralPatch(user.getDomainId(), input, false, false);
    }

    private JSONObject saveSingleGeneralSetting(Map<String, Object> input, String nativeField, String field) {
        var user = management.require(GENERAL_CHANGE);
        for (String supplied : input.keySet()) {
            if (!nativeField.equals(supplied))
                return invalidGeneralField(requestLocale(), supplied, "invalid_format", 400);
        }
        var values = new LinkedHashMap<String, Object>();
        if (input.containsKey(nativeField)) values.put(field, input.get(nativeField));
        return saveGeneralPatch(user.getDomainId(), new GeneralSaveInput(values, null), true,
                DSL_TIMEOUT_SECONDS.equals(field));
    }

    private JSONObject saveGeneralPatch(String domain, GeneralSaveInput input, boolean alreadyAuthorized, boolean milliseconds) {
        String locale = requestLocale();
        if (!(input.values() instanceof Map<?, ?> values))
            return invalidGeneralField(locale, "", "invalid_object", 400);

        var languages = generalLanguages();
        var errors = new ArrayList<JSONObject>();
        var changes = new LinkedHashMap<String, Object>();
        boolean invalidRequest = false;
        for (var entry : values.entrySet()) {
            String field = (String) entry.getKey();
            Object value = entry.getValue();
            if (!GENERAL_FIELDS.contains(field)) {
                errors.add(generalFieldError(locale, field, "invalid_format"));
                invalidRequest = true;
                continue;
            }
            boolean submitted = input.submittedFields() == null || input.submittedFields().contains("/" + field);
            if (GENERAL_LANGUAGE.equals(field)) {
                if (!(value instanceof String lang) || (submitted && lang.isEmpty())) {
                    errors.add(generalFieldError(locale, field, "invalid_option"));
                    invalidRequest = true;
                } else if (submitted && !generalLanguageAvailable(lang, languages)) {
                    errors.add(generalFieldError(locale, field, "invalid_option"));
                } else if (submitted) changes.put(field, lang);
            } else {
                var numberErrors = generalNumberErrors(value, submitted, generalNumberMaximum(field, milliseconds));
                if (numberErrors > 0) {
                    errors.add(generalFieldError(locale, field, "invalid_number"));
                    invalidRequest = true;
                } else if (submitted) {
                    Number number = (Number) value;
                    if (DSL_TIMEOUT_SECONDS.equals(field)) changes.put(field, number.longValue());
                    else changes.put(field, number.intValue());
                }
            }
        }
        if (!errors.isEmpty()) return invalidGeneralSettings(locale, errors, invalidRequest ? 400 : 422);
        var settings = businessConfigService.get(domain);
        var baseline = alreadyAuthorized
                ? JSONObject.of(KNOWLEDGE_MAX_RESULT, settings.getKnowledgeMaxResult(), GENERAL_LANGUAGE, settings.getLang(),
                        DSL_TIMEOUT_SECONDS, settings.getDslCookerTimeout())
                : generalValues(settings, languages);
        changes.entrySet().removeIf(change -> Objects.equals(baseline.get(change.getKey()), change.getValue()));
        if (!changes.isEmpty()) {
            if (!alreadyAuthorized) management.require(GENERAL_CHANGE);
            changes.forEach((field, value) -> {
                switch (field) {
                    case KNOWLEDGE_MAX_RESULT -> settings.setKnowledgeMaxResult((Integer) value);
                    case DSL_TIMEOUT_SECONDS -> settings.setDslCookerTimeout((Long) value * (milliseconds ? 1 : 1000));
                    case GENERAL_LANGUAGE -> settings.setLang((String) value);
                }
            });
            businessConfigService.set(settings, domain);
        }
        return alreadyAuthorized ? JSONObject.of("success", true)
                : JSONObject.of("success", true, "data", generalValues(settings, languages));
    }

    private static String requestLocale() {
        return LocaleContextHolder.getLocale().toLanguageTag();
    }

    private JSONObject invalidGeneralField(String locale, String field, String code, int status) {
        return invalidGeneralSettings(locale, List.of(generalFieldError(locale, field, code)), status);
    }

    private JSONObject invalidGeneralSettings(String locale, List<JSONObject> errors, int status) {
        return JSONObject.of("success", false, "code", "INVALID_GENERAL_SETTING", "status", status,
                "message", langService.get(locale, "GeneralSettings.invalidValue"), "errors", errors);
    }

    private static boolean generalLanguageAvailable(String lang, List<GeneralLanguage> languages) {
        return languages.stream().anyMatch(option -> option.value().equals(lang));
    }

    private JSONObject generalPanelForm(String locale, Map<String, Object> values, JSONObject captions,
            List<GeneralLanguage> languages, Object draftValues) {
        if (draftValues instanceof Map<?, ?> draft) {
            for (var entry : draft.entrySet()) {
                values.put((String) entry.getKey(), entry.getValue());
            }
        }
        var languageValues = languages.stream().map(GeneralLanguage::value).toList();
        var languageOptions = languages.stream().map(GeneralLanguage::option).toList();
        var fields = new ArrayList<JSONObject>();
        var errors = new ArrayList<JSONObject>();
        var saveProperties = new JSONObject();
        for (String field : GENERAL_FIELDS) {
            boolean isLanguage = GENERAL_LANGUAGE.equals(field);
            boolean isTimeout = DSL_TIMEOUT_SECONDS.equals(field);
            long max = generalNumberMaximum(field, false);
            var schema = isLanguage ? JSONObject.of("type", "string", "enum", languageValues)
                    : JSONObject.of("type", "integer", "minimum", 1, "maximum", max);
            saveProperties.put(field, isLanguage ? JSONObject.of("type", "string", "minLength", 1) : schema);
            var caption = captions.getJSONObject(field);
            var control = isLanguage ? JSONObject.of("kind", "select", "options", languageOptions)
                    : JSONObject.of("kind", "number", "min", 1, "step", isTimeout ? 10 : 1, "presentation", "stepper");
            fields.add(JSONObject.of("path", "/" + field, "label", caption.getString("label"), "help", caption.getString("help"),
                    "valueSchema", generalJsonSchema(schema), "required", true, "readOnly", false, "control", control));
            Object value = values.get(field);
            if (isLanguage) {
                if (!(value instanceof String lang) || !generalLanguageAvailable(lang, languages))
                    errors.add(generalFieldError(locale, field, "invalid_option"));
            } else {
                int failures = generalNumberErrors(value, true, max);
                for (int i = 0; i < failures; i++) errors.add(generalFieldError(locale, field, "invalid_number"));
            }
        }
        if (values.size() > GENERAL_FIELDS.size()) errors.add(generalFieldError(locale, GENERAL_LANGUAGE, "invalid_number"));
        var bodySchema = generalJsonSchema(JSONObject.of("type", "object", "properties", saveProperties, "additionalProperties", false));
        return JSONObject.of("values", values, "errors", errors, "fields", fields,
                "save", JSONObject.of("method", "POST", "path", "/api/system-config/general", "bodySchema", bodySchema));
    }

    private static long generalNumberMaximum(String field, boolean milliseconds) {
        return DSL_TIMEOUT_SECONDS.equals(field) ? MAX_DSL_TIMEOUT_SECONDS * (milliseconds ? 1000 : 1) : Integer.MAX_VALUE;
    }

    private static int generalNumberErrors(Object value, boolean checkRange, long max) {
        if (!(value instanceof Number number)) return 1;
        double numeric = number.doubleValue();
        return (numeric == Math.rint(numeric) ? 0 : 1) + (checkRange && (numeric < 1 || numeric > max) ? 1 : 0);
    }

    private JSONObject generalFieldError(String locale, String field, String code) {
        String pointer = "/" + field.replace("~", "~0").replace("/", "~1");
        return JSONObject.of("field", pointer, "code", code, "message", langService.get(locale, "GeneralSettings.invalidValue"));
    }

    private static JSONObject generalJsonSchema(JSONObject schema) {
        var result = new JSONObject(schema);
        result.put("$schema", "http://json-schema.org/draft-07/schema#");
        return result;
    }

    private JSONObject generalFieldCaptions(String locale) {
        JSONObject fields = new JSONObject();
        for (String name : GENERAL_FIELDS) {
            String key = "GeneralSettings." + name;
            fields.put(name, JSONObject.of("label", langService.get(locale, key), "help", langService.get(locale, key + "Hint")));
        }
        return fields;
    }

    private JSONObject readGeneralForm(String domainId, String locale) {
        BusinessConfig settings = businessConfigService.get(domainId);
        JSONObject fields = generalFieldCaptions(locale);
        return JSONObject.of(
                "knowledgeMaxResult", settings.getKnowledgeMaxResult(),
                "dslCookerTimeout", settings.getDslCookerTimeout(),
                "lang", settings.getLang(),
                "languages", langService.installedLanguages(),
                "fields", fields);
    }

    @PostMapping("/businessConfig/checkSandboxPermission")
    @Owned
    public JSONObject checkSandboxPermission() {
        User user = management.require(CONNECTIONS_PROBE);
        try {
            return JSONObject.of("success", true,
                    "data", JSONObject.of("sandboxCapability", sandboxPermissions.check(user.getDomainId())));
        } catch (Exception failure) {
            log.error(failure.getMessage(), failure);
            return JSONObject.of("success", false, "message", failure.getMessage());
        }
    }

	@GetMapping("/businessConfig/getConfig")
    @ResponseBody
    @Owned
    public JSONObject getConfig() {
        User user = management.require(CONNECTIONS_READ);
    	JSONObject ret = new JSONObject();
    	try {
            ret.put("data", readConnectionConfig(user.getDomainId()));
    		ret.put("success", true);
    	} catch (Exception e) {
    		log.error(e.getMessage(), e);
    		ret.put("success", false);
    		ret.put("message", e.getMessage());
    	}
		return ret;
	}

    private JSONObject readConnectionConfig(String domainId) {
        BusinessConfig businessConfig = businessConfigService.get(domainId);
        JSONObject data = JSONObject.from(connectionSecretCodec.maskedCopy(businessConfig));
        data.put("sandboxCapability", sandboxPermissions.read(domainId, businessConfig));
        return data;
    }

    @Bean
    WorkbenchPanelRead dataAdapterConfigPanelRecord() {
        return new WorkbenchPanelRead("platform:DataAdapterConfig", "record", (subject, parameters) -> {
            management.require(subject, CONNECTIONS_READ);
            if (!"domain".equals(parameters.get("primaryKey")))
                throw new OwnerRefusal("NOT_FOUND", "Data adapter configuration not found");

            String domainId = subject.identity().domainId();
            BusinessConfig configuration = businessConfigService.get(domainId);
            String locale = LocaleContextHolder.getLocale().toLanguageTag();
            BusinessConfig masked = connectionSecretCodec.maskedCopy(configuration);
            String currentType = Objects.requireNonNullElse(masked.getDataAdapter(), "");
            boolean configured = !currentType.isEmpty();
            String unconfigured = langService.get(locale, "panels.dataAdapters.record.unconfigured");
            var labels = dataAdapterRegistry.installed().stream()
                    .collect(Collectors.toMap(DataAdapterProvider::type, DataAdapterProvider::label));
            String displayName = configured ? labels.getOrDefault(currentType, currentType) : unconfigured;
            String mode = "unconfigured";
            String modeLabel = unconfigured;
            String summary = unconfigured;
            if (MULTI.equals(currentType)) {
                mode = MULTI;
                modeLabel = langService.get(locale, "panels.dataAdapters.record.modeMulti");
                var definition = masked.getMultiDataSource();
                List<DataSourceEntry> sources = definition == null ? List.of()
                        : Objects.requireNonNullElse(definition.getDataSources(), List.of());
                summary = sources.isEmpty() ? langService.get(locale, "panels.dataAdapters.multiSourceNoSources")
                        : langService.get(locale, "panels.dataAdapters.record.multiSummary")
                                .replace("{count}", Integer.toString(sources.size()))
                                .replace("{sources}", sources.stream()
                                        .map(source -> source.getId() + " ("
                                                + labels.getOrDefault(source.getAdapterType(), source.getAdapterType()) + ")")
                                        .collect(Collectors.joining(", ")));
            } else if (configured) {
                mode = "single";
                modeLabel = langService.get(locale, "panels.dataAdapters.record.modeSingle");
                String endpoint = dataAdapterRecordEndpoint(masked, currentType);
                summary = endpoint.isEmpty() ? displayName
                        : langService.get(locale, "panels.dataAdapters.record.singleSummaryWithEndpoint")
                                .replace("{name}", displayName).replace("{endpoint}", endpoint);
            }

            var capability = configured ? sandboxPermissions.read(domainId, configuration)
                    : JSONObject.of("status", "unsupported", "supported", false, "canCreateAndDrop", false,
                            "reason", langService.get(locale, "panels.dataAdapters.sandbox.unconfiguredDetail"), "probeNote", "");
            var sandbox = sandboxPermissionPresentation.present(capability, locale);
            return JSONObject.of("primaryKey", "domain", "label", displayName,
                    "fields", JSONObject.of("adapterType", configured ? currentType : unconfigured,
                            "displayName", displayName, "mode", modeLabel, "summary", summary,
                            "sandboxStatus", configured ? sandbox.status() : unconfigured,
                            "sandboxDetail", configured ? sandbox.detail() : capability.getString("reason")),
                    "fieldLabels", JSONObject.of(
                            "adapterType", langService.get(locale, "panels.dataAdapters.record.adapterType"),
                            "displayName", langService.get(locale, "panels.dataAdapters.record.displayName"),
                            "mode", langService.get(locale, "panels.dataAdapters.record.mode"),
                            "summary", langService.get(locale, "panels.dataAdapters.record.summary"),
                            "sandboxStatus", langService.get(locale, "panels.dataAdapters.sandbox.status"),
                            "sandboxDetail", langService.get(locale, "panels.dataAdapters.sandbox.detail")),
                    "tones", JSONObject.of("sandboxStatus", sandbox.tone()),
                    "outputs", JSONObject.of("currentType", currentType, "mode", mode, "configured", configured,
                            "sandboxStatus", capability.getString("status"), "sandboxSupported", capability.getBoolean("supported"),
                            "sandboxCanCreateAndDrop", capability.getBoolean("canCreateAndDrop"),
                            "sandboxReason", capability.getString("reason"), "sandboxProbeNote", capability.getString("probeNote")));
        });
    }

    private static String dataAdapterRecordEndpoint(BusinessConfig masked, String currentType) {
        var connections = masked.getDataAdapterConnections();
        var connection = connections == null ? null : connections.get(currentType);
        if (connection != null) {
            for (String field : List.of("url", "jdbcUrl", "host", "serverHostname")) {
                String value = connection.get(field);
                if (value != null && !value.isEmpty()) return value;
            }
        }
        return "";
    }

    @Bean
    WorkbenchPanelRead dataAdapterConfigPanelForm() {
        return dataAdapterPanelRead("form");
    }

    @Bean
    WorkbenchPanelRead dataAdapterConfigPanelRoutingForm() {
        return dataAdapterPanelRead("routingForm");
    }

    private WorkbenchPanelRead dataAdapterPanelRead(String name) {
        return new WorkbenchPanelRead("platform:DataAdapterConfig", name, (subject, parameters) -> {
            management.require(subject, CONNECTIONS_READ);
            if (!"domain".equals(parameters.get("primaryKey")))
                throw new OwnerRefusal("NOT_FOUND", "Data adapter configuration not found");
            boolean routing = "routingForm".equals(name);
            if (routing) management.require(subject, OntologyModelController.Operations.READ);

            String domainId = subject.identity().domainId();
            BusinessConfig configuration = businessConfigService.get(domainId);
            BusinessConfig masked = connectionSecretCodec.maskedCopy(configuration);
            var config = JSONObject.of("multiDataSource", masked.getMultiDataSource());
            if (!routing) {
                config.put("dataAdapter", masked.getDataAdapter());
                config.put("dataAdapterConnections", masked.getDataAdapterConnections());
            }
            var facts = JSONObject.of("config", config, "catalogue", readDataAdapterCatalogue(configuration.getDataAdapter()));
            if (routing) facts.put("ontology", readDataAdapterOntologyOutline(domainId));
            return facts;
        });
    }

    private JSONObject readDataAdapterOntologyOutline(String domainId) {
        var schema = adminService.getPrettyJSONRule(domainId);
        var classes = new JSONArray();
        for (Object value : schema.getJSONArray("classDefs")) {
            var definition = (JSONObject) value;
            classes.add(JSONObject.of("name", definition.getString("name")));
        }
        var relationships = new JSONObject();
        schema.getJSONObject("relationshipDefs").forEach((name, value) -> {
            var definition = (JSONObject) value;
            relationships.put(name, JSONObject.of("fromClass", definition.getString("fromClass"),
                    "toClass", definition.getString("toClass")));
        });
        return JSONObject.of("classDefs", classes, "relationshipDefs", relationships);
    }

	@GetMapping("/businessConfig/getConfigAndDesc")
    @ResponseBody
    @Owned
    public JSONObject getConfigAndDesc() {
        User user = management.require(DIAGNOSTIC_READ);
    	JSONObject ret = new JSONObject();
    	try {
    		JSONObject data = new JSONObject();
			data.put("config", businessConfigService.getDiagnosticConfig(user.getDomainId()));
    		data.put("desc", businessConfigService.getWholeConfigDesc());
    		ret.put("data", data);
    		ret.put("success", true);
    	} catch (Exception e) {
    		log.error(e.getMessage(), e);
    		ret.put("success", false);
    		ret.put("message", e.getMessage());
    	}
		return ret;
	}
	
}
