package io.ontomato.dataengine.dataAdapter;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.sql.Connection;
import java.util.concurrent.TimeUnit;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.concurrent.ConcurrentHashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONWriter.Feature;

import io.ontomato.dataengine.bean.DslExecutionResult;
import io.ontomato.dataengine.config.DataRagConfig;
import io.ontomato.dataengine.dao.VectorResourceDao;
import io.ontomato.dataengine.util.ErrorText;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import io.ontomato.dataengine.util.DslUtil;
import io.ontomato.dataengine.util.HttpRequestUtil;
import lombok.extern.slf4j.Slf4j;

/**
 * Elasticsearch / OpenSearch data adapter.
 *
 * <p>Single-class reads use native search and aggregation where an exact translation exists.
 * Cross-index joins retain a bounded build side and stream large inputs, with term filters pushed
 * into the search engine. A working set that reaches its bound produces a marked partial result;
 * that marker survives later aggregation and projection. Object CRUD uses one class/index at a time.</p>
 */
@Slf4j
public class EsAdapter extends SandboxDataAdapter {

	/** Engine cap on a single terms clause. */
	static final int MAX_TERMS = 65536;
	/** Page size for streaming reads. */
	static final int PAGE = 1000;
	/** Default bound for application-side working sets; overflow returns a marked partial result. */
	static final long DEFAULT_MAX_MATERIALIZE = 100_000;


	/**
	 * The junction index's only field besides the two keys: the pairing digest, which is stored so a
	 * cursor can order this index. It carries no meaning the two keys do not already carry.
	 */
	static final String PAIR_ID = "pair_id";

	private final DataAdapterConnection connection;
	private final Map<String, Object> jsonRule;
	private final EsDialect dialect;
	private final long maxMaterialize;
	private final int maxTerms;
	private final Map<String, Map<String, String>> fieldCaps = new HashMap<>();
	/**
	 * Whether a cluster accepts {@code _shard_doc} as the PIT tiebreaker. Keyed by connection URL
	 * and dialect so an old cluster is probed once per JVM, not once per DSL execution; adapters
	 * are cheap per-call shells and do not otherwise share state.
	 */
	private static final Map<String, Boolean> SHARD_DOC_SUPPORT = new ConcurrentHashMap<>();
	private EsHttp http;

	public EsAdapter(DataAdapterConnection connection, Map<String, Object> jsonRule, EsDialect dialect) {
		this.connection = connection;
		this.jsonRule = jsonRule == null ? new HashMap<>() : jsonRule;
		this.dialect = dialect;
		this.maxMaterialize = Long.getLong("ontomato.es.maxMaterialize", DEFAULT_MAX_MATERIALIZE);
		this.maxTerms = Long.getLong("ontomato.es.maxTerms", MAX_TERMS).intValue();
	}

	private EsHttp http() {
		if (http == null) {
			http = new EsHttp(connection);
		}
		return http;
	}

	// ----------------------------------------------------------------------------------
	// Connection (non-JDBC)
	// ----------------------------------------------------------------------------------

	@Override
	public Connection openConnection() {
		throw new UnsupportedOperationException(dialect.label() + " is not a JDBC data source");
	}

	@Override
	public JSONObject testConnection() throws Exception {
		return new DataAdapterConnectionTester().test(() -> {
			long startNanos = System.nanoTime();
			try (EsHttp probeHttp = new EsHttp(connection)) {
				JSONObject info = probeHttp.get("/", null);
				JSONObject version = info.getJSONObject("version");
				String databaseVersion = version == null ? null : version.getString("number");
				String clusterName = info.getString("cluster_name");

				JSONArray catIndices = probeHttp.getArray("/_cat/indices/*", Map.of(
						"format", "json",
						"h", "index",
						"expand_wildcards", "open"));
				List<String> indices = new ArrayList<>();
				for (int i = 0; i < catIndices.size(); i++) {
					JSONObject item = catIndices.getJSONObject(i);
					String indexName = item == null ? null : item.getString("index");
					if (indexName == null || indexName.isBlank()) {
						throw new IOException(dialect.label() + " index listing returned a row without an index name");
					}
					indices.add(indexName);
				}
				indices.sort(String::compareTo);

				JSONObject report = new JSONObject();
				report.put("kind", "search");
				report.put("elapsedMs", TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNanos));
				report.put("databaseProduct", dialect.label());
				report.put("databaseVersion", databaseVersion);
				report.put("clusterName", clusterName);
				report.put("indices", indices);
				return report;
			}
		});
	}

	// ----------------------------------------------------------------------------------
	// Statement / sample data / validation
	// ----------------------------------------------------------------------------------

	@Override
	public String getSampleDataFileName(String sampleDataDirName, String className) {
		return "conf/" + sampleDataDirName + "/" + className + ".json";
	}

	@Override
	public String querySampleDataByClassName(String className, List<String> attrs) {
		try {
			JSONObject body = new JSONObject();
			body.put("size", 1);
			JSONArray source = new JSONArray();
			attrs.forEach(source::add);
			body.put("_source", source);
			JSONObject response = http().post("/" + EsNaming.sanitize(className) + "/_search", body);
			JSONArray hits = response.getJSONObject("hits").getJSONArray("hits");
			if (hits != null && !hits.isEmpty()) {
				JSONObject datum = hits.getJSONObject(0).getJSONObject("_source");
				for (String key : new ArrayList<>(datum.keySet())) {
					Object value = datum.get(key);
					if (value instanceof String str && str.length() > 100) {
						datum.put(key, str.substring(0, 100) + "...");
					}
				}
				return datum.toString();
			}
			return className + " class has no data";
		} catch (Exception e) {
			log.error(e.getMessage(), e);
			return "Failed to get sample data for class [" + className + "]";
		}
	}

	@Override
	public void validateClassNameFormat(String className) {
	}

	@Override
	public void validatePrimaryKeyName(String attrName) {
	}

	// ----------------------------------------------------------------------------------
	// Namespace lifecycle
	// ----------------------------------------------------------------------------------

    @Override public void validateSandboxClasses(String namespace,List<Map<String,Object>> classes) {
      var names=new java.util.HashMap<String,String>();
      for(var cls:classes) {
        String logical=(String)cls.get("className"),key=sandboxClassName(namespace,logical),previous=names.putIfAbsent(key,logical);
        if(previous!=null) throw new IllegalArgumentException("Sandbox index collision: "+previous+" and "+logical+" resolve to "+key);
      }
    }
    @Override public JSONObject createRecordedClass(String namespace,Map<String,Object> definition) {
      createClass(namespace,definition);
      try {
        var indices=http().getArray("/_cat/indices/"+sandboxClassName(namespace,(String)definition.get("className")),Map.of("format","json","h","index"));
        if(indices.size()!=1) throw new IllegalStateException("Database did not identify the created index");
        return JSONObject.of("kind","index","name",indices.getJSONObject(0).getString("index"));
      } catch(Exception failure) { throw new IllegalStateException("Cannot identify sandbox index",failure); }
    }
    @Override
    public JSONObject sandboxEdgeArtifact(String name) {
      return JSONObject.of("kind", "index", "name", sandboxTarget.edgeTable(name));
    }

    @Override
    public JSONObject sandboxClassArtifact(String namespace, String name) {
      return JSONObject.of("kind", "index", "name", sandboxClassName(namespace, name));
    }

    @Override public void dropRecordedResource(JSONObject resource) {
      try {
        http().delete("/" + resource.getString("name"));
      } catch (Exception failure) {
        if (failure.getCause() instanceof org.elasticsearch.client.ResponseException response
            && (response.getResponse().getStatusLine().getStatusCode() == 404
                || failure.getMessage().contains("index_not_found_exception"))) return;
        throw new IllegalStateException("Cannot drop recorded index: " + resource, failure);
      }
    }

    @Override
    public SandboxCapability probeSandboxPermission(String deployTag) {
      return SandboxCapability.probe(deployTag, name -> http().put("/" + name, new JSONObject()),
          name -> http().delete("/" + name));
    }

    @Override
    public List<JSONObject> listSandboxArtifacts(String deploymentPrefix) {
      try {
        return indicesOf(deploymentPrefix).stream().filter(name -> name.startsWith(deploymentPrefix))
            .map(name -> JSONObject.of("kind", "index", "name", name)).toList();
      } catch (Exception failure) {
        throw new IllegalStateException("Cannot list sandbox indices: " + failure.getMessage(), failure);
      }
    }

    @Override
    public boolean supportsSandbox() { return true; }

	@Override
	public void createNamespace(String namespace) {
		// Indices are created per class; a namespace is only an index-name prefix.
	}

	@Override
	public void truncateNamespace(String namespace) {
			try {
				for (String index : indicesOf(namespace)) {
					JSONObject body = new JSONObject();
					body.put("query", matchAll());
					http().post("/" + index + "/_delete_by_query", body, Map.of("refresh", "true"));
				}
			} catch (Exception e) {
			throw new IllegalStateException("Sandbox structure operation failed", e);
		}
	}

	@Override
	public void dropNamespace(String namespace) {
		try {
			for (String index : indicesOf(namespace)) {
				http().delete("/" + index);
			}
		} catch (Exception e) {
			throw new IllegalStateException("Sandbox structure operation failed", e);
		}
	}

	/** Every non-system index whose name starts with the namespace; a blank namespace matches all. */
	private List<String> indicesOf(String namespace) throws Exception {
		String pattern = namespace == null || namespace.isBlank() ? "*" : namespace + "*";
		JSONArray rows = http().getArray("/_cat/indices/" + pattern, Map.of("format", "json", "h", "index"));
		List<String> indices = new ArrayList<>();
		for (int i = 0; i < rows.size(); i++) {
			String index = rows.getJSONObject(i).getString("index");
			if (index != null && !index.startsWith(".")) {
				indices.add(index);
			}
		}
		return indices;
	}

	// ----------------------------------------------------------------------------------
	// Schema
	// ----------------------------------------------------------------------------------

	@Override
	public void createClass(String namespace, Map<String, Object> classDef) {
		try {
			String index = sandboxClassName(namespace, (String) classDef.get("className"));
			JSONObject properties = new JSONObject();
			@SuppressWarnings("unchecked")
			List<Map<String, Object>> attrs = (List<Map<String, Object>>) classDef.get("attrs");
			if (attrs != null) {
				for (Map<String, Object> attr : attrs) {
					if (attr.get("enable") == null || (Boolean) attr.get("enable")) {
						String name = (String) attr.get("name");
						String type = (String) attr.get("type");
						properties.put(name, mappingOf(type));
					}
				}
			}
			JSONObject body = new JSONObject();
			JSONObject mappings = new JSONObject();
			mappings.put("properties", properties);
			body.put("mappings", mappings);
			try {
				http().put("/" + index, body);
			} catch (Exception e) {
				if (!String.valueOf(e.getMessage()).contains("resource_already_exists_exception")) {
					throw e;
				}
			}
		} catch (Exception e) {
			throw new IllegalStateException("Cannot create class [" + classDef.get("className") + "]: " + e.getMessage(), e);
		}
	}

	/**
	 * Create the physical carrier of one relationship.
	 *
	 * <p>Only an {@code n:n} relationship needs one, and in a search engine that carrier is an index of
	 * its own: there is no table a column could be added to, and a document cannot grow one field per
	 * pairing. Both junction columns are mapped as {@code keyword} because they hold the two classes'
	 * primary keys verbatim — nothing about them is analysed or scored.</p>
	 *
	 * <p>A {@code fk} relationship is a field on a document, and a {@code graph} relationship is an edge
	 * this source kind cannot store; neither has anything to create here.</p>
	 *
	 * <p>Idempotent on purpose: the environment build drops the namespace and creates every class and
	 * relationship again, so an interrupted run must be able to repeat itself.</p>
	 */
	@Override
	public void createEdgeType(String namespace, String edgeName) {
		try {
			Object definition = relationshipRule().get(edgeName);
			if (definition == null) {
				return; // nothing declared under this name; createEdge reports the missing definition
			}
			OntologyRelation rel = OntologyRelation.of(edgeName, definition, "relationship_rule[" + edgeName + "]");
			if (!rel.junction()) {
				return;
			}
			JSONObject properties = new JSONObject();
			properties.put(PAIR_ID, keywordMapping());
			properties.put(rel.linkTableFromField(), keywordMapping());
			properties.put(rel.linkTableToField(), keywordMapping());
			JSONObject mappings = new JSONObject();
			mappings.put("properties", properties);
			JSONObject body = new JSONObject();
			body.put("mappings", mappings);
			try {
				http().put("/" + junctionIndex(namespace, rel), body);
			} catch (Exception e) {
				if (!String.valueOf(e.getMessage()).contains("resource_already_exists_exception")) {
					throw e;
				}
			}
		} catch (Exception e) {
			throw new IllegalStateException("Cannot create relationship [" + edgeName + "]: " + e.getMessage(), e);
		}
	}

	private static JSONObject keywordMapping() {
		JSONObject mapping = new JSONObject();
		mapping.put("type", "keyword");
		return mapping;
	}

	static JSONObject mappingOf(String type) {
		JSONObject mapping = new JSONObject();
		switch (type) {
			case "varchar" -> mapping.put("type", "keyword");
			case "text", "vector" -> mapping.put("type", "text");
			case "int" -> mapping.put("type", "integer");
			case "long" -> mapping.put("type", "long");
			case "float", "double", "boolean" -> mapping.put("type", type);
			case "date" -> {
				mapping.put("type", "date");
				mapping.put("format", "yyyy-MM-dd");
			}
			case "timestamp", "datetime" -> {
				mapping.put("type", "date");
				mapping.put("format", "yyyy-MM-dd HH:mm:ss");
			}
			default -> throw new IllegalArgumentException("Unsupported attribute type: " + type);
		}
		return mapping;
	}


	// ----------------------------------------------------------------------------------
	// Object CRUD
	// ----------------------------------------------------------------------------------

	@Override
	public void insertObjects(String namespace, Map<String, Object> classDef, JSONArray objs) throws Exception {
		String className = (String) classDef.get("className");
		String index = sandboxClassName(namespace, className);
		Map<String, String> attrTypes = attrTypes(classDef);
		String pk = DslUtil.getPrimaryKey(classDef);
		if (pk == null) {
			throw new Exception("The insert statement must contain the primary key field");
		}

		StringBuilder bulk = new StringBuilder();
		for (int i = 0; i < objs.size(); i++) {
			JSONObject obj = objs.getJSONObject(i);
			if (obj.get(pk) == null || obj.getString(pk) == null || obj.getString(pk).trim().isEmpty()) {
				throw new Exception("The insert statement must contain the primary key [" + pk + "] field");
			}
			String id = obj.getString(pk);
			JSONObject doc = new JSONObject();
			for (Map.Entry<String, String> attr : attrTypes.entrySet()) {
				Object value = obj.get(attr.getKey());
				if (value != null) {
					doc.put(attr.getKey(), normalizeForWrite(attr.getValue(), value));
				}
			}
			JSONObject action = new JSONObject();
			JSONObject meta = new JSONObject();
			meta.put("_index", index);
			meta.put("_id", id);
			action.put("index", meta);
			bulk.append(action.toJSONString()).append('\n').append(doc.toJSONString()).append('\n');
		}
		if (bulk.length() > 0) {
			http().request("POST", "/_bulk", bulk.toString(), Map.of("refresh", "true"));
		}
	}

	@Override
	public void updateObjects(String namespace, Map<String, Object> classDef, JSONObject setValues, JSONObject where)
			throws Exception {
		String className = (String) classDef.get("className");
		String index = sandboxClassName(namespace, className);
		Map<String, String> attrTypes = attrTypes(classDef);
		String pk = DslUtil.getPrimaryKey(classDef);

		StringBuilder script = new StringBuilder();
		JSONObject params = new JSONObject();
		int n = 0;
		for (String key : setValues.keySet()) {
			if (key.equals(pk)) {
				throw new Exception("Updating the primary key [" + pk + "] field is not allowed");
			}
			String type = attrTypes.get(key);
			if (type == null) {
				throw new Exception("Field [" + key + "] does not exist");
			}
			Object raw = setValues.get(key);
			if (raw == null) {
				// JSON omits null map values, so a null cannot ride in as a script parameter.
				script.append("ctx._source['").append(key).append("'] = null; ");
			} else {
				String param = "v" + n++;
				script.append("ctx._source['").append(key).append("'] = params.").append(param).append("; ");
				params.put(param, normalizeForWrite(type, raw));
			}
		}
		JSONObject body = new JSONObject();
		body.put("query", buildWhereQuery(where, attrTypes, index));
		JSONObject scriptObj = new JSONObject();
		scriptObj.put("lang", "painless");
		scriptObj.put("source", script.toString());
		scriptObj.put("params", params);
		body.put("script", scriptObj);
		http().post("/" + index + "/_update_by_query", body, Map.of("refresh", "true"));
	}

	@Override
	public void deleteObjects(String namespace, Map<String, Object> classDef, JSONObject where) throws Exception {
		String className = (String) classDef.get("className");
		String index = sandboxClassName(namespace, className);
		Map<String, String> attrTypes = attrTypes(classDef);
		JSONObject body = new JSONObject();
		body.put("query", buildWhereQuery(where, attrTypes, index));
		http().post("/" + index + "/_delete_by_query", body, Map.of("refresh", "true"));
	}

	@Override
	public void createEdge(String namespace, String relationName, String sourceClassName, String sourceObjId,
			String targetClassName, String targetObjId) throws Exception {
		applyEdge(namespace, relationName, sourceClassName, sourceObjId, targetClassName, targetObjId, true);
	}

	@Override
	public void deleteEdge(String namespace, String relationName, String sourceClassName, String sourceObjId,
			String targetClassName, String targetObjId) throws Exception {
		applyEdge(namespace, relationName, sourceClassName, sourceObjId, targetClassName, targetObjId, false);
	}

	/**
	 * Maintain one edge. An {@code n:n} relationship has no key field on either end, so the pairing is
	 * one document in the junction index instead of a field written into a class document; a
	 * {@code fk} relationship keeps the four-branch key-field maintenance.
	 */
	private void applyEdge(String namespace, String relationName, String sourceClassName, String sourceObjId,
			String targetClassName, String targetObjId, boolean connect) throws Exception {
		Map<String, Object> sourceClassDef = classDefOf(sourceClassName);
		Map<String, Object> targetClassDef = classDefOf(targetClassName);
		Object definition = relationshipRule().get(relationName);
		if (definition == null || sourceClassDef == null || targetClassDef == null) {
			throw new Exception("Object class [" + sourceClassName + "] and object class [" + targetClassName
					+ "] have no relationship definition [" + relationName + "]");
		}
		OntologyRelation rel = OntologyRelation.of(relationName, definition,
				"relationship_rule[" + relationName + "]");
		if (!rel.fromEnd(sourceClassName) || !rel.toClass().equals(targetClassName)) {
			throw new Exception("Object class [" + sourceClassName + "] and object class [" + targetClassName
					+ "] have no relationship definition [" + relationName + "]");
		}

		if (rel.junction()) {
			String index = junctionIndex(namespace, rel);
			String pairId = pairId(sourceObjId, targetObjId);
			if (connect) {
				// The pair digest is the document id, so re-adding a pairing overwrites it instead of
				// recording the same pairing twice — a search engine has no unique constraint to do that.
				JSONObject doc = new JSONObject();
				doc.put(PAIR_ID, pairId);
				doc.put(rel.linkTableFromField(), sourceObjId);
				doc.put(rel.linkTableToField(), targetObjId);
				http().request("PUT", "/" + index + "/_doc/" + pairId, doc.toJSONString(),
						Map.of("refresh", "true"));
			} else {
				// Removing a pairing that is not there leaves the state the caller asked for; the engine
				// answers 404 for the missing document, which is not a failure of this operation.
				try {
					http().request("DELETE", "/" + index + "/_doc/" + pairId, null, Map.of("refresh", "true"));
				} catch (Exception e) {
					if (!String.valueOf(e.getMessage()).contains("404")) {
						throw e;
					}
				}
			}
			return;
		}
		if (!rel.usesKeyFields()) {
			throw new UnsupportedDataAdapterOperationException(dialect.type(),
					"an edge stored as a graph relationship; relationship [" + relationName + "] declares type '"
							+ rel.kind() + "' but this source stores edges as key fields");
		}

		String sourcePk = DslUtil.getPrimaryKey(sourceClassDef);
		String targetPk = DslUtil.getPrimaryKey(targetClassDef);
		String sourceInnerField = rel.fromField();
		String targetInnerField = rel.toField();

		if (sourcePk.equals(sourceInnerField)) {
			if (!targetPk.equals(targetInnerField)) {
				String index = sandboxClassName(namespace, (String) targetClassDef.get("className"));
				setFieldByPk(index, targetPk, targetObjId, targetInnerField, connect ? sourceObjId : null);
			}
		} else if (targetPk.equals(targetInnerField)) {
			String index = sandboxClassName(namespace, (String) sourceClassDef.get("className"));
			setFieldByPk(index, sourcePk, sourceObjId, sourceInnerField, connect ? targetObjId : null);
		} else {
			// Neither end is a primary key: no document field can carry this connection, so a junction
			// index is the only realization. Saying so beats silently writing nothing.
			throw new DslContractViolationException(DslContractViolationException.Code.UNSUPPORTED_CONSTRUCT,
					"relationship_rule[" + relationName + "]",
					"relationship [" + relationName + "] joins two non-key fields (" + sourceInnerField + ", "
							+ targetInnerField + "), which needs a junction; declare it as n:n with a linkTable");
		}
	}

	/** The stable document id of one pairing, so a pair is recorded once no matter how often it is added. */
	private static String pairId(String fromId, String toId) throws Exception {
		MessageDigest sha256 = MessageDigest.getInstance("SHA-256");
		byte[] digest = sha256.digest((fromId + "\u0000" + toId).getBytes(StandardCharsets.UTF_8));
		StringBuilder hex = new StringBuilder(digest.length * 2);
		for (byte b : digest) {
			hex.append(Character.forDigit((b >> 4) & 0xf, 16)).append(Character.forDigit(b & 0xf, 16));
		}
		return hex.toString();
	}

	private void setFieldByPk(String index, String pk, String pkValue, String field, Object value) throws Exception {
		JSONObject body = new JSONObject();
		JSONObject term = new JSONObject();
		term.put(pk, pkValue);
		JSONObject query = new JSONObject();
		query.put("term", term);
		body.put("query", query);
		JSONObject scriptObj = new JSONObject();
		scriptObj.put("lang", "painless");
		if (value == null) {
			// JSON omits null map values, so a null cannot ride in as a script parameter.
			scriptObj.put("source", "ctx._source['" + field + "'] = null;");
		} else {
			scriptObj.put("source", "ctx._source['" + field + "'] = params.v;");
			JSONObject params = new JSONObject();
			params.put("v", value);
			scriptObj.put("params", params);
		}
		body.put("script", scriptObj);
		http().post("/" + index + "/_update_by_query", body, Map.of("refresh", "true"));
	}

	// ----------------------------------------------------------------------------------
	// Vector attribute
	// ----------------------------------------------------------------------------------

	@Override
	public JSONArray queryVectorAttr(Map<String, Object> classDef, String attrName, String objectId) throws Exception {
		String index = EsNaming.indexName(null, (String) classDef.get("className"));
		JSONObject response = http().get("/" + index + "/_doc/" + objectId, null);
		if (response.getBooleanValue("found") == false) {
			throw new IllegalArgumentException("Object " + objectId + " of class " + index + " does not exist");
		}
		return DslUtil.parseVectorAttr(response.getJSONObject("_source").get(attrName));
	}

	// ----------------------------------------------------------------------------------
	// Object-graph query (mirrors the relational adapters)
	// ----------------------------------------------------------------------------------

	@Override
	public Map<String, Object> query(JSONObject dsl, String sandboxId, String domainId, VectorResourceDao vectorResourceDao,
			DataRagConfig dataRagConfig, UserDataPermission permission) throws Exception {
		JSONArray dsls = new JSONArray();
		dsls.add(dsl);
		@SuppressWarnings("unchecked")
		List<Map<String, Object>> classDefs = (List<Map<String, Object>>) jsonRule.get("classDef");
		String dslStr = DslUtil.normalizeClassNames(JSONArray.toJSONString(dsls, Feature.WriteMapNullValue), classDefs);
		dslStr = DslUtil.setConditionTimeColumnToCorrectFormat(dslStr, dataRagConfig.getDslMightTimeFormats(), classDefs, timeConditionsAsEpochMillis(), timeConditionZone());
		JSONObject dataMap = new JSONObject();
		DslExecutionResult result;
		if (sandboxId != null && !sandboxId.trim().isEmpty()) {
			classDefs = sandboxClasses(classDefs);
			var sandboxPermission = sandboxRows(sandboxId, classDefs, permission);
			jsonRule.put("classDef", classDefs);
			for (Map<String, Object> classDef : classDefs) {
				classDef.put("className", sandboxClassName(sandboxId, (String) classDef.get("className")));
			}
			String sandboxDsl = rewriteSandboxDsl(dslStr, sandboxId);
			result = HttpRequestUtil.executeDsl(dataRagConfig, this, sandboxDsl, null, true, jsonRule, vectorResourceDao,
					sandboxPermission, DslExecutionMode.OPTIMIZED, domainId)[1];
		} else {
			result = HttpRequestUtil.executeDsl(dataRagConfig, this, dslStr, null, true, jsonRule, vectorResourceDao,
					permission, DslExecutionMode.OPTIMIZED, domainId)[1];
		}
		dataMap.putAll(result.data());
		if (result.failed()) {
			dataMap.put("error", ErrorText.queryError(result.failure().cause()));
		}
		return dataMap;
	}



	// ----------------------------------------------------------------------------------
	// Read path: DSL -> rows
	// ----------------------------------------------------------------------------------

	@Override
	public String executeDsl(String queryJson, String sessionId, DslExecutionMode mode, List<String> generatedMqls)
			throws Exception {
		JSONArray dsls = JSONArray.parseArray(queryJson);
		JSONObject dsl = dsls.getJSONObject(0);
		JSONArray steps = dsl.getJSONObject("answer").getJSONArray("steps");
		DslRowLimit.Tracker rowLimit = new DslRowLimit.Tracker();
		List<JSONObject> rows = steps.size() <= 1
				? executeStep(steps.getJSONObject(0), generatedMqls, rowLimit, true)
				: executeTwoStep(steps.getJSONObject(0), steps.getJSONObject(1), generatedMqls, rowLimit);
		JSONArray answers = new JSONArray();
		JSONObject answer = new JSONObject();
		answer.put("answer", JSONArray.of(rows.toArray()));
		answer.put("mqls", generatedMqls);
		if (rowLimit.truncated()) {
			answer.put(DslRowLimit.TRUNCATED, true);
			answer.put(DslRowLimit.ROW_LIMIT, rowLimit.truncatedLimit());
			answer.put(DslRowLimit.TRUNCATION_HINT, rowLimit.hint());
			log.warn("[{}] {}", sessionId, rowLimit.hint());
		}
		answers.add(answer);
		return JSON.toJSONString(answers, Feature.WriteMapNullValue);
	}

	/**
	 * Two-step DSL: step 0 is the graph pattern and its projection; step 1 aggregates / sorts / limits
	 * over step 0's result. The engine has no cross-query temporary relation, so the adapter wraps each
	 * step 0 row as the object of step 1's first variable and runs step 1 in memory — the relational
	 * {@code select ... from (subquery) as tmp} shape.
	 */
	private List<JSONObject> executeTwoStep(JSONObject first, JSONObject second, List<String> generatedMqls,
			DslRowLimit.Tracker rowLimit) throws Exception {
		JSONObject firstOutput = first.getJSONObject("output");
		JSONObject secondOutput = second.getJSONObject("output");
		if (!isAggregated(firstOutput) && !hasDistinct(firstOutput.getJSONArray("fields"))
				&& firstOutput.getJSONObject("limit") == null
				&& (isAggregated(secondOutput) || hasDistinct(secondOutput.getJSONArray("fields")))) {
			// A plain, unbounded projection is only a rename, not a materialization boundary.
			Map<String, JSONObject> columns = new HashMap<>();
			for (Object item : firstOutput.getJSONArray("fields")) {
				JSONObject field = (JSONObject) item;
				columns.put(field.getString("as"), field);
			}
			JSONObject output = JSONObject.parseObject(secondOutput.toJSONString());
			if (resolveProjectedFields(output, columns)) {
				return executeStep(JSONObject.of("graph", first.getJSONObject("graph"), "output", output), generatedMqls, rowLimit, true);
			}
		}
		List<JSONObject> firstRows = executeStep(first, generatedMqls, rowLimit, false);
		JSONArray secondObjects = second.getJSONObject("graph").getJSONArray("patterns").getJSONObject(0)
				.getJSONArray("objects");
		String tmpAlias = secondObjects.getJSONObject(0).getString("variable");
		List<Map<String, JSONObject>> rows = new ArrayList<>();
		for (JSONObject row : firstRows) {
			Map<String, JSONObject> wrapped = new LinkedHashMap<>();
			wrapped.put(tmpAlias, row);
			rows.add(wrapped);
		}
		if (generatedMqls != null) {
			generatedMqls.add("TWO-STEP " + tmpAlias + " rows=" + rows.size());
		}
		return project(rows, second.getJSONObject("output"), rowLimit, true);
	}

	private boolean resolveProjectedFields(Object node, Map<String, JSONObject> columns) {
		if (node instanceof JSONArray list) {
			for (Object item : list) if (!resolveProjectedFields(item, columns)) return false;
		} else if (node instanceof JSONObject object) {
			if (object.containsKey("variable") && object.containsKey("field")) {
				JSONObject column = columns.get(object.getString("field"));
				if (column == null) return false;
				object.put("variable", column.getString("variable"));
				object.put("field", column.getString("field"));
			} else {
				for (Object value : object.values()) if (!resolveProjectedFields(value, columns)) return false;
			}
		}
		return true;
	}

	/** One step: join the graph's objects, then project / aggregate / sort / limit. */
	private List<JSONObject> executeStep(JSONObject step, List<String> generatedMqls, DslRowLimit.Tracker rowLimit,
			boolean terminal) throws Exception {
		JSONObject pattern = step.getJSONObject("graph").getJSONArray("patterns").getJSONObject(0);
		JSONArray objects = pattern.getJSONArray("objects");
		JSONArray relationships = pattern.getJSONArray("relationship");
		// This source resolves an edge to the two ends' key fields, so exactly one hop is all it can
		// render. A wider range must fail loudly: returning the one-hop pairing would look like the
		// requested traversal and no caller could tell the difference.
		KeyFieldGraphContract.requireSupported(relationships, "relationship");

		Map<String, Map<String, String>> attrTypesByClass = new HashMap<>();
		Map<String, Set<String>> enabledAttrsByClass = new HashMap<>();
		for (Map<String, Object> classDef : classDefs()) {
			String index = EsNaming.sanitize((String) classDef.get("className"));
			Map<String, String> types = new HashMap<>();
			Set<String> enabled = new HashSet<>();
			@SuppressWarnings("unchecked")
			List<Map<String, Object>> attrs = (List<Map<String, Object>>) classDef.get("attrs");
			if (attrs != null) {
				for (Map<String, Object> attr : attrs) {
					String name = (String) attr.get("name");
					types.put(name, (String) attr.get("type"));
					if (attr.get("enable") == null || (Boolean) attr.get("enable")) {
						enabled.add(name);
					}
				}
			}
			attrTypesByClass.put(index, types);
			enabledAttrsByClass.put(index, enabled);
		}

		Map<Integer, JSONObject> byIdx = new LinkedHashMap<>();
		for (int i = 0; i < objects.size(); i++) {
			byIdx.put(objects.getJSONObject(i).getInteger("idx"), objects.getJSONObject(i));
		}

		// Leaf filters and cardinalities.
		Map<Integer, JSONObject> filters = new LinkedHashMap<>();
		Map<Integer, Long> counts = new LinkedHashMap<>();
		for (Map.Entry<Integer, JSONObject> e : byIdx.entrySet()) {
			JSONObject obj = e.getValue();
			String index = EsNaming.sanitize(obj.getString("class"));
			JSONObject query = objectQuery(obj, attrTypesByClass, enabledAttrsByClass);
			filters.put(e.getKey(), query);
		}
		JSONObject output = step.getJSONObject("output");
		if (byIdx.size() == 1 && (relationships == null || relationships.isEmpty())) {
			JSONObject object = objects.getJSONObject(0);
			String index = EsNaming.sanitize(object.getString("class"));
			if (nativeOutputSupported(output, index)) {
				JSONObject query = filters.get(object.getInteger("idx"));
				return isAggregated(output) || hasDistinct(output.getJSONArray("fields"))
						? aggregateSingleIndex(index, query, output, generatedMqls, rowLimit, terminal)
						: readSingleIndex(index, query, output, generatedMqls, rowLimit, terminal);
			}
		}
		for (Map.Entry<Integer, JSONObject> e : byIdx.entrySet()) {
			counts.put(e.getKey(), count(EsNaming.sanitize(e.getValue().getString("class")), filters.get(e.getKey())));
		}

		// Edges, resolved to the two ends and their join fields.
		List<Edge> edges = new ArrayList<>();
		if (relationships != null) {
			for (int i = 0; i < relationships.size(); i++) {
				JSONObject rel = relationships.getJSONObject(i);
				String relName = rel.getJSONArray("type").getString(0).trim();
				Object definition = relationshipRule().get(relName);
				if (definition == null) {
					continue;
				}
				OntologyRelation relation = OntologyRelation.of(relName, definition,
						"relationship_rule[" + relName + "]");
				if (!relation.usesKeyFields()) {
					throw new DslContractViolationException(DslContractViolationException.Code.UNSUPPORTED_CONSTRUCT,
							"relationship[" + relName + "]",
							"relationship [" + relName + "] declares type '" + relation.kind()
									+ "', which this source cannot traverse; it stores edges as a link index or a key field");
				}
				Integer fromIdx = rel.getInteger("from");
				Integer toIdx = rel.getInteger("to");
				// The DSL may traverse the relationship either way; fromField/toField belong to the
				// ontomap's ends, so resolve which side is which before placing any of them.
				boolean dslFromIsOntoFrom = classMatches(EsNaming.sanitize(byIdx.get(fromIdx).getString("class")),
						relation.fromClass());
				String fromField = dslFromIsOntoFrom ? relation.fromField() : relation.toField();
				String toField = dslFromIsOntoFrom ? relation.toField() : relation.fromField();
				if (!relation.junction()) {
					edges.add(new Edge(fromIdx, toIdx, fromField, toField, null, null, null));
					continue;
				}
				edges.add(new Edge(fromIdx, toIdx, fromField, toField,
						junctionIndexName(relation),
						dslFromIsOntoFrom ? relation.linkTableFromField() : relation.linkTableToField(),
						dslFromIsOntoFrom ? relation.linkTableToField() : relation.linkTableFromField()));
			}
		}

		// Early termination: with no sort, no aggregation and no distinct, only the first `limit` rows matter.
		long stopAfter = earlyStopCount(output);

		// Connected components over the edge endpoints.
		List<Set<Integer>> components = components(byIdx.keySet(), edges);
		if (isAggregated(output) && components.size() == 1) {
			// Stream joined rows straight into the accumulators: memory stays proportional to the number
			// of groups, not to the number of joined rows.
			AggregatingSink sink = new AggregatingSink(output, rowLimit);
			joinComponent(components.get(0), byIdx, edges, filters, counts, generatedMqls, stopAfter, sink, rowLimit);
			List<JSONObject> grouped = sink.finish(output);
			sort(grouped, output.getJSONObject("sort"));
			return limit(grouped, output.getJSONObject("limit"), rowLimit, terminal);
		}
		List<Map<String, JSONObject>> rows = null;
		for (Set<Integer> component : components) {
			List<Map<String, JSONObject>> componentRows = joinComponent(component, byIdx, edges, filters, counts,
					generatedMqls, stopAfter, null, rowLimit);
			rows = rows == null ? componentRows : cross(rows, componentRows, rowLimit);
		}
		if (rows == null) {
			rows = new ArrayList<>();
		}
		return project(rows, output, rowLimit, terminal);
	}

	private boolean hasDistinct(JSONArray fields) {
		return fields.stream().anyMatch(field -> Boolean.TRUE.equals(((JSONObject) field).getBoolean("distinct")));
	}

	/** Exact DISTINCT is supported through composite keys; mixed distinct measures retain the bounded calculation. */
	private boolean nativeOutputSupported(JSONObject output, String index) {
		List<JSONObject> fields = new ArrayList<>(output.getJSONArray("fields").toJavaList(JSONObject.class));
		JSONObject group = output.getJSONObject("group_by");
		if (group != null && group.getJSONArray("having") != null) {
			fields.addAll(group.getJSONArray("having").toJavaList(JSONObject.class));
		}
		for (JSONObject field : fields) {
			String fn = field.getString("function");
			if (fn == null || fn.isBlank()) continue;
			if (!Set.of("count", "sum", "avg", "min", "max").contains(fn.toLowerCase(Locale.ROOT))) return false;
			if ("text".equals(fieldCaps(index).get(exactField(index, field.getString("field"))))) return false;
			if (Boolean.TRUE.equals(field.getBoolean("distinct"))
					&& !field.getString("field").equals(DslUtil.getPrimaryKey(classDefOfIndex(index)))
					&& distinctMeasure(output) == null && !Set.of("min", "max").contains(fn.toLowerCase(Locale.ROOT))) return false;
		}
		JSONArray keys = group == null ? new JSONArray() : group.getJSONArray("fields");
		if (!isAggregated(output) && hasDistinct(output.getJSONArray("fields"))) keys = output.getJSONArray("fields");
		if (keys != null) {
			for (Object item : keys) {
				if ("text".equals(fieldCaps(index).get(exactField(index, ((JSONObject) item).getString("field"))))) return false;
			}
		}
		JSONObject sort = output.getJSONObject("sort");
		if (!isAggregated(output) && sort != null && sort.getJSONArray("fields") != null) {
			for (Object item : sort.getJSONArray("fields")) {
				String field = sourceSortField(((JSONObject) item).getString("field"), output.getJSONArray("fields"));
				if ("text".equals(fieldCaps(index).get(exactField(index, field)))) return false;
			}
		}
		return true;
	}

	private String sourceSortField(String name, JSONArray fields) {
		for (Object item : fields) {
			JSONObject field = (JSONObject) item;
			if (name.equals(field.getString("as"))) return field.getString("field");
		}
		return name;
	}

	/** A shared DISTINCT input can be represented exactly by (group keys, measure) composite buckets. */
	private JSONObject distinctMeasure(JSONObject output) {
		List<JSONObject> fields = new ArrayList<>(output.getJSONArray("fields").toJavaList(JSONObject.class));
		JSONObject group = output.getJSONObject("group_by");
		if (group != null && group.getJSONArray("having") != null) fields.addAll(group.getJSONArray("having").toJavaList(JSONObject.class));
		JSONObject measure = null;
		for (JSONObject field : fields) {
			String fn = field.getString("function");
			if (fn == null || fn.isBlank()) continue;
			if (!Boolean.TRUE.equals(field.getBoolean("distinct"))) return null;
			if (measure != null && !measure.getString("field").equals(field.getString("field"))) return null;
			measure = field;
		}
		if (measure != null) {
			Set<String> groupKeys = new HashSet<>();
			if (group != null && group.getJSONArray("fields") != null) {
				for (Object item : group.getJSONArray("fields")) groupKeys.add(((JSONObject) item).getString("field"));
			}
			for (Object item : output.getJSONArray("fields")) {
				JSONObject field = (JSONObject) item;
				if ((field.getString("function") == null || field.getString("function").isBlank())
						&& !groupKeys.contains(field.getString("field"))) return null;
			}
		}
		return measure;
	}

	/** Push projection, ordering and page size down; only retained output rows consume the working set. */
	private List<JSONObject> readSingleIndex(String index, JSONObject query, JSONObject output,
			List<String> generatedMqls, DslRowLimit.Tracker rowLimit, boolean terminal) throws Exception {
		JSONArray fields = output.getJSONArray("fields");
		JSONObject limit = output.getJSONObject("limit");
		boolean defaulted = limit == null || limit.getInteger("count") == null;
		int offset = defaulted ? 0 : limit.getIntValue("offset");
		long wanted = defaulted ? (terminal ? DslRowLimit.defaultRowLimit() : Long.MAX_VALUE) : limit.getIntValue("count");
		if (terminal) rowLimit.terminalLimit((int) wanted, defaulted);
		long readLimit = Math.min(wanted + (defaulted && terminal ? 1 : 0), maxMaterialize + 1);
		if (wanted == Long.MAX_VALUE) readLimit = maxMaterialize + 1;
		JSONArray source = new JSONArray();
		for (Object item : fields) source.add(((JSONObject) item).getString("field"));
		JSONArray order = new JSONArray();
		JSONObject sort = output.getJSONObject("sort");
		if (sort != null && sort.getJSONArray("fields") != null) {
			for (Object item : sort.getJSONArray("fields")) {
				JSONObject field = (JSONObject) item;
				String name = sourceSortField(field.getString("field"), fields);
				order.add(JSONObject.of(exactField(index, name), field.getString("order")));
			}
		}
		List<JSONObject> rows = new ArrayList<>();
		if (readLimit == 0) return rows;
		generatedMqls.add("SEARCH /" + index + " " + JSONObject.of("query", query, "sort", order, "_source", source,
				"offset", offset, "count", wanted));
		String pit = openPit(index);
		try {
			JSONArray after = null;
			long skipped = 0;
			while (rows.size() < readLimit) {
				int size = (int) Math.min(PAGE, (long) offset - skipped + readLimit - rows.size());
				PageResult page = searchPage(index, pit, query, after,
						JSONObject.of("size", size, "_source", source, "sort", order));
				pit = page.pitId();
				for (Object item : page.hits()) {
					JSONObject hit = (JSONObject) item;
					after = hit.getJSONArray("sort");
					if (skipped < offset) { skipped++; continue; }
					JSONObject doc = hit.getJSONObject("_source");
					JSONObject row = new JSONObject();
					for (Object selected : fields) {
						JSONObject field = (JSONObject) selected;
						row.put(field.getString("as"), doc.get(field.getString("field")));
					}
					rows.add(row);
					if (rows.size() >= readLimit) break;
				}
				if (page.hits().size() < size || after == null) break;
			}
		} finally {
			closePit(pit);
		}
		if (defaulted && terminal && wanted <= maxMaterialize && rows.size() > wanted) {
			rows.subList((int) wanted, rows.size()).clear();
			rowLimit.markTruncated();
		}
		trimWorkingSet(rows, "returned detail records", rowLimit);
		return rows;
	}

	/** Native metrics and paged composite buckets avoid materializing the documents being aggregated. */
	private List<JSONObject> aggregateSingleIndex(String index, JSONObject query, JSONObject output,
			List<String> generatedMqls, DslRowLimit.Tracker rowLimit, boolean terminal) throws Exception {
		JSONArray fields = output.getJSONArray("fields");
		JSONObject group = output.getJSONObject("group_by");
		JSONObject distinct = distinctMeasure(output);
		if (distinct != null && !distinct.getString("field").equals(DslUtil.getPrimaryKey(classDefOfIndex(index)))) {
			Map<String, JSONObject> unique = new LinkedHashMap<>();
			if (group != null && group.getJSONArray("fields") != null) {
				for (Object item : group.getJSONArray("fields")) {
					JSONObject field = (JSONObject) item;
					unique.put(field.getString("field"), field);
				}
			}
			unique.put(distinct.getString("field"), distinct);
			JSONArray keys = new JSONArray();
			for (JSONObject field : unique.values()) {
				keys.add(JSONObject.of("variable", field.getString("variable"), "field", field.getString("field"),
						"as", field.getString("field"), "distinct", true));
			}
			List<JSONObject> values = aggregateSingleIndex(index, query, JSONObject.of("fields", keys), generatedMqls, rowLimit, false);
			List<Map<String, JSONObject>> rows = new ArrayList<>();
			for (JSONObject value : values) rows.add(Map.of(distinct.getString("variable"), value));
			return project(rows, output, rowLimit, terminal);
		}
		JSONArray groupFields = group == null ? new JSONArray() : group.getJSONArray("fields");
		if (groupFields == null) groupFields = new JSONArray();
		if (!isAggregated(output)) groupFields = fields;
		JSONObject aggs = new JSONObject();
		Map<String, String> metricNames = new LinkedHashMap<>();
		List<JSONObject> metrics = new ArrayList<>(fields.toJavaList(JSONObject.class));
		JSONArray having = group == null ? null : group.getJSONArray("having");
		if (having != null) metrics.addAll(having.toJavaList(JSONObject.class));
		for (JSONObject field : metrics) {
			String fn = field.getString("function");
			if (fn == null || fn.isBlank() || metricNames.containsKey(sig(field))) continue;
			String name = "m" + metricNames.size();
			metricNames.put(sig(field), name);
			String sourceField = field.getString("field");
			String exact = exactField(index, sourceField);
			fn = fn.toLowerCase(Locale.ROOT);
			JSONObject agg = switch (fn) {
				case "min", "max" -> JSONObject.of("top_hits", JSONObject.of("size", 1, "_source", JSONArray.of(sourceField),
						"sort", JSONArray.of(JSONObject.of(exact, JSONObject.of("order", fn.equals("min") ? "asc" : "desc", "missing", "_last")))));
				case "count" -> "*".equals(sourceField) ? JSONObject.of("filter", matchAll())
						: JSONObject.of("value_count", JSONObject.of("field", exact));
				default -> JSONObject.of(fn, JSONObject.of("field", exact));
			};
			aggs.put(name, agg);
		}
		JSONArray source = new JSONArray();
		for (Object item : fields) {
			JSONObject field = (JSONObject) item;
			if (field.getString("function") == null || field.getString("function").isBlank()) source.add(field.getString("field"));
		}
		if (!source.isEmpty()) aggs.put("first", JSONObject.of("top_hits", JSONObject.of("size", 1, "_source", source)));
		JSONObject body = JSONObject.of("size", 0, "query", query);
		JSONArray sources = new JSONArray();
		for (int i = 0; i < groupFields.size(); i++) {
			JSONObject field = groupFields.getJSONObject(i);
			sources.add(JSONObject.of("g" + i, JSONObject.of("terms", JSONObject.of("field", exactField(index, field.getString("field")), "missing_bucket", true))));
		}
		JSONObject composite = JSONObject.of("size", PAGE, "sources", sources);
		body.put("aggs", sources.isEmpty() ? aggs : JSONObject.of("groups", JSONObject.of("composite", composite, "aggs", aggs)));
		generatedMqls.add("AGGREGATE /" + index + " " + body);
		List<JSONObject> rows = new ArrayList<>();
		String pit = sources.isEmpty() ? null : openPit(index);
		try {
		while (true) {
			if (pit != null) body.put("pit", JSONObject.of("id", pit, "keep_alive", "2m"));
			JSONObject response = http().post(pit == null ? "/" + index + "/_search" : "/_search", body);
			JSONObject values = response.getJSONObject("aggregations");
			if (values == null) throw new IOException(dialect.label() + " aggregation response has no aggregations");
			if (pit != null && response.getString("pit_id") != null) pit = response.getString("pit_id");
			JSONObject groups = sources.isEmpty() ? null : values.getJSONObject("groups");
			JSONArray buckets = sources.isEmpty() ? JSONArray.of(values) : groups == null ? null : groups.getJSONArray("buckets");
			if (buckets == null) throw new IOException(dialect.label() + " aggregation response has no buckets");
			for (Object item : buckets) {
				JSONObject bucket = (JSONObject) item;
				boolean include = true;
				if (having != null) {
					for (Object entry : having) {
						JSONObject cond = (JSONObject) entry;
						int c = compare(nativeMetric(bucket.getJSONObject(metricNames.get(sig(cond))), cond), cond.get("value"));
						include &= switch (cond.getString("operator")) {
							case ">" -> c > 0; case ">=" -> c >= 0; case "<" -> c < 0; case "<=" -> c <= 0; case "!=" -> c != 0; default -> c == 0;
						};
					}
				}
				if (!include) continue;
				if (rows.size() >= maxMaterialize) {
					markWorkingSetTruncated("aggregation groups", rowLimit);
					sort(rows, output.getJSONObject("sort"));
					return limit(rows, output.getJSONObject("limit"), rowLimit, terminal);
				}
				JSONObject row = new JSONObject();
				JSONObject first = source.isEmpty() ? null : firstHitSource(bucket.getJSONObject("first"));
				for (Object entry : fields) {
					JSONObject field = (JSONObject) entry;
					String name = metricNames.get(sig(field));
					row.put(field.getString("as"), name == null ? (first == null ? null : first.get(field.getString("field")))
							: nativeMetric(bucket.getJSONObject(name), field));
				}
				rows.add(row);
			}
			if (groups == null || buckets.isEmpty() || groups.getJSONObject("after_key") == null) break;
			composite.put("after", groups.getJSONObject("after_key"));
		}
		} finally {
			if (pit != null) closePit(pit);
		}
		sort(rows, output.getJSONObject("sort"));
		return limit(rows, output.getJSONObject("limit"), rowLimit, terminal);
	}

	private JSONObject firstHitSource(JSONObject topHits) throws IOException {
		JSONObject hits = topHits == null ? null : topHits.getJSONObject("hits");
		if (hits == null || hits.getJSONArray("hits") == null) throw new IOException("Invalid top_hits aggregation response");
		JSONArray rows = hits.getJSONArray("hits");
		return rows.isEmpty() ? null : rows.getJSONObject(0).getJSONObject("_source");
	}

	private Object nativeMetric(JSONObject aggregation, JSONObject field) throws IOException {
		if (aggregation == null) throw new IOException("Missing aggregation result for " + field.getString("field"));
		String fn = field.getString("function").toLowerCase(Locale.ROOT);
		if (fn.equals("min") || fn.equals("max")) {
			JSONObject doc = firstHitSource(aggregation);
			return doc == null ? null : doc.get(field.getString("field"));
		}
		return fn.equals("count") ? aggregation.getLong("*".equals(field.getString("field")) ? "doc_count" : "value") : aggregation.get("value");
	}

	private boolean isAggregated(JSONObject output) {
		if (output.getJSONObject("group_by") != null) {
			return true;
		}
		JSONArray fields = output.getJSONArray("fields");
		for (int i = 0; i < fields.size(); i++) {
			String function = fields.getJSONObject(i).getString("function");
			if (function != null && !function.isBlank()) {
				return true;
			}
		}
		return false;
	}

	private List<Map<String, JSONObject>> joinComponent(Set<Integer> component, Map<Integer, JSONObject> byIdx,
			List<Edge> edges, Map<Integer, JSONObject> filters, Map<Integer, Long> counts, List<String> generatedMqls,
			long stopAfter, RowSink sink, DslRowLimit.Tracker rowLimit) throws Exception {
		List<Edge> componentEdges = new ArrayList<>();
		for (Edge edge : edges) {
			if (component.contains(edge.from) && component.contains(edge.to)) {
				componentEdges.add(edge);
			}
		}

		// Greedy order: start at the smallest filtered class, then add the cheapest connected one.
		Set<Integer> inSet = new LinkedHashSet<>();
		List<Integer> order = new ArrayList<>();
		Integer root = component.stream().min((a, b) -> Long.compare(counts.get(a), counts.get(b))).orElseThrow();
		inSet.add(root);
		order.add(root);
		while (inSet.size() < component.size()) {
			Integer best = null;
			long bestCount = Long.MAX_VALUE;
			for (Edge edge : componentEdges) {
				Integer other = null;
				if (inSet.contains(edge.from) && !inSet.contains(edge.to)) {
					other = edge.to;
				} else if (inSet.contains(edge.to) && !inSet.contains(edge.from)) {
					other = edge.from;
				}
				if (other != null && counts.get(other) < bestCount) {
					bestCount = counts.get(other);
					best = other;
				}
			}
			if (best == null) {
				break;
			}
			inSet.add(best);
			order.add(best);
		}

		Integer last = order.get(order.size() - 1);
		List<Map<String, JSONObject>> rows = null;
		for (Integer idx : order) {
			JSONObject obj = byIdx.get(idx);
			String alias = obj.getString("variable");
			String index = EsNaming.sanitize(obj.getString("class"));
			JSONObject query = filters.get(idx);
			long estimate = counts.getOrDefault(idx, 0L);
			boolean emit = sink != null && idx.equals(last);
			if (rows == null) {
				List<JSONObject> docs = searchAll(index, query, generatedMqls, maxMaterialize + 1);
				trimWorkingSet(docs, index, rowLimit);
				if (emit) {
					for (JSONObject doc : docs) {
						Map<String, JSONObject> row = new LinkedHashMap<>();
						row.put(alias, doc);
						if (!sink.accept(row)) break;
					}
					return null;
				}
				rows = new ArrayList<>();
				for (JSONObject doc : docs) {
					Map<String, JSONObject> row = new LinkedHashMap<>();
					row.put(alias, doc);
					rows.add(row);
				}
			} else {
				Edge edge = edgeConnecting(idx, inSet, componentEdges);
				if (edge == null) {
					continue; // disconnected object inside a component: skipped, mirrors the relational FROM
				}
				boolean newIsTo = edge.to.equals(idx);
				String existingAlias = byIdx.get(newIsTo ? edge.from : edge.to).getString("variable");
				String existingKey = newIsTo ? edge.fromField : edge.toField;
				String newKey = newIsTo ? edge.toField : edge.fromField;
				// An n:n edge is one extra hop: the rows first resolve to the far end's keys through the
				// junction index, then probe the far class by those keys. A key-field edge hashes the
				// existing row's own key directly. Either way the second step is the same lookup.
				Map<String, List<Map<String, JSONObject>>> probe;
				if (edge.junctionIndex() == null) {
					probe = indexRows(rows, existingAlias, existingKey);
				} else {
					Map<String, Set<String>> pairs = junctionPairs(edge, newIsTo, rows, existingAlias, existingKey,
							generatedMqls, rowLimit);
					probe = junctionProbe(pairs, rows, existingAlias, existingKey);
				}
				JSONArray probeKeys = edge.junctionIndex() == null ? null : keysOf(probe);
				if (estimate <= maxMaterialize) {
					// A junction hop already knows which far-end keys can match, so the search is narrowed
					// before any document is read; a key-field edge reads the far class as its query asks.
					JSONObject effectiveQuery = withKeyFilter(query, index, newKey, probeKeys, generatedMqls);
					List<JSONObject> docs = searchAll(index, effectiveQuery, generatedMqls, maxMaterialize);
					if (emit) {
						probeJoinTo(probe, docs, alias, newKey, sink);
						return null;
					}
					rows = probeJoin(probe, docs, alias, newKey, idx.equals(last) ? stopAfter : -1, rowLimit);
				} else {
					// Too large to materialize: stream it, probing the bounded build side. When the build keys
					// fit one terms clause, push them down so the engine returns only the matching documents.
					JSONArray buildKeys = edge.junctionIndex() == null
							? distinctKeys(rows, existingAlias, existingKey) : probeKeys;
					if (emit) {
						streamProbeJoinTo(probe, index, query, alias, newKey, generatedMqls, buildKeys, sink);
						return null;
					}
					// Only the last join may stop at the requested output count; earlier rows can still be filtered.
					long stop = idx.equals(last) ? stopAfter : -1;
					rows = streamProbeJoin(probe, index, query, alias, newKey, generatedMqls, stop, buildKeys, rowLimit);
				}
			}
		}
		return rows == null ? new ArrayList<>() : rows;
	}

	/** The number of rows the first `limit` needs when neither ordering, aggregation nor distinct applies. */
	private long earlyStopCount(JSONObject output) {
		JSONObject sort = output.getJSONObject("sort");
		JSONObject groupBy = output.getJSONObject("group_by");
		JSONArray fields = output.getJSONArray("fields");
		JSONObject limit = output.getJSONObject("limit");
		if (sort != null || groupBy != null || limit == null || limit.getInteger("count") == null) {
			return -1;
		}
		for (int i = 0; i < fields.size(); i++) {
			JSONObject field = fields.getJSONObject(i);
			if ((field.getString("function") != null && !field.getString("function").isBlank())
					|| Boolean.TRUE.equals(field.getBoolean("distinct"))) {
				return -1;
			}
		}
		return (long) limit.getIntValue("offset") + limit.getIntValue("count");
	}

	private void streamJoinTo(List<Map<String, JSONObject>> rows, String existingAlias, String existingKey,
			String index, JSONObject query, String newAlias, String newKey, List<String> generatedMqls,
			JSONArray buildKeys, RowSink sink) throws Exception {
		Map<String, List<Map<String, JSONObject>>> build = new HashMap<>();
		for (Map<String, JSONObject> row : rows) {
			JSONObject existing = row.get(existingAlias);
			if (existing != null) {
				build.computeIfAbsent(keyOf(existing.get(existingKey)), k -> new ArrayList<>()).add(row);
			}
		}
		JSONObject effectiveQuery = query;
		if (buildKeys != null && !buildKeys.isEmpty()) {
			JSONObject terms = new JSONObject();
			terms.put(exactField(index, newKey), buildKeys);
			JSONObject bool = new JSONObject();
			bool.put("must", JSONArray.of(query, new JSONObject(Map.of("terms", terms))));
			effectiveQuery = new JSONObject(Map.of("bool", bool));
			if (generatedMqls != null) {
				generatedMqls.add("TERMS pushdown /" + index + " keys=" + buildKeys.size());
			}
		}
		String pit = openPit(index);
		try {
			JSONArray searchAfter = null;
			while (true) {
				PageResult page = searchPage(index, pit, effectiveQuery, searchAfter);
				pit = page.pitId();
				JSONArray hits = page.hits();
				if (hits.isEmpty()) {
					break;
				}
				for (int i = 0; i < hits.size(); i++) {
					JSONObject hit = hits.getJSONObject(i);
					JSONObject doc = hit.getJSONObject("_source");
					List<Map<String, JSONObject>> matches = build.get(keyOf(doc.get(newKey)));
					if (matches != null) {
						for (Map<String, JSONObject> match : matches) {
							Map<String, JSONObject> joined = new LinkedHashMap<>(match);
							joined.put(newAlias, doc);
							if (!sink.accept(joined)) return;
						}
					}
					searchAfter = hit.getJSONArray("sort");
				}
				if (hits.size() < PAGE || searchAfter == null) {
					break;
				}
			}
		} finally {
			closePit(pit);
		}
	}

	/** Distinct keys of the build side, in encounter order; the input to a terms pushdown. */
	private JSONArray distinctKeys(List<Map<String, JSONObject>> rows, String alias, String keyField) {
		Set<String> keys = new LinkedHashSet<>();
		for (Map<String, JSONObject> row : rows) {
			JSONObject object = row.get(alias);
			if (object != null && object.get(keyField) != null) {
				keys.add(keyOf(object.get(keyField)));
			}
		}
		JSONArray array = new JSONArray();
		keys.forEach(array::add);
		return array;
	}

	private void markWorkingSetTruncated(String stage, DslRowLimit.Tracker rowLimit) {
		rowLimit.markTruncated((int) maxMaterialize, "The working-set limit of " + maxMaterialize
				+ " was reached in " + stage + ". The result is incomplete; subsequent statistics, rankings and empty results"
				+ " describe only the processed portion, not all matching data.");
	}

	private <T> void trimWorkingSet(List<T> rows, String stage, DslRowLimit.Tracker rowLimit) {
		if (rows.size() > maxMaterialize) {
			rows.subList((int) maxMaterialize, rows.size()).clear();
			markWorkingSetTruncated(stage, rowLimit);
		}
	}

	/** Index the build side by one key: the probe side's lookup table. */
	private Map<String, List<Map<String, JSONObject>>> indexRows(List<Map<String, JSONObject>> rows,
			String alias, String keyField) {
		Map<String, List<Map<String, JSONObject>>> probe = new HashMap<>();
		for (Map<String, JSONObject> row : rows) {
			JSONObject existing = row.get(alias);
			if (existing != null) {
				probe.computeIfAbsent(keyOf(existing.get(keyField)), k -> new ArrayList<>()).add(row);
			}
		}
		return probe;
	}

	private JSONArray keysOf(Map<String, List<Map<String, JSONObject>>> probe) {
		JSONArray keys = new JSONArray();
		probe.keySet().forEach(keys::add);
		return keys;
	}

	/**
	 * Resolve the pairs an {@code n:n} hop actually joins: for every near-end key in hand, the far-end
	 * keys the junction records. This is the hop a search engine cannot do in one query — the pairing
	 * lives in its own index, so the two ends are matched here instead of by the engine.
	 *
	 * <p>A junction index that does not exist yet holds no pairing, which is the empty answer rather
	 * than a failure: a domain may declare a many-to-many relationship before anything is linked.</p>
	 */
	private Map<String, Set<String>> junctionPairs(Edge edge, boolean newIsTo, List<Map<String, JSONObject>> rows,
			String existingAlias, String existingKey, List<String> generatedMqls, DslRowLimit.Tracker rowLimit)
			throws Exception {
		Map<String, Set<String>> pairs = new HashMap<>();
		String nearColumn = newIsTo ? edge.junctionFromColumn() : edge.junctionToColumn();
		String farColumn = newIsTo ? edge.junctionToColumn() : edge.junctionFromColumn();
		JSONArray nearKeys = distinctKeys(rows, existingAlias, existingKey);
		if (nearKeys.isEmpty()) {
			return pairs;
		}
		String index = edge.junctionIndex();
		JSONObject terms = new JSONObject();
		terms.put(exactField(index, nearColumn), nearKeys);
		JSONObject query = new JSONObject(Map.of("bool", new JSONObject(Map.of("must",
				JSONArray.of(new JSONObject(Map.of("terms", terms)))))));
		if (generatedMqls != null) {
			generatedMqls.add("LINK /" + index + " keys=" + nearKeys.size());
		}
		List<JSONObject> links;
		try {
			links = searchAll(index, query, null, maxMaterialize);
		} catch (IOException e) {
			if (String.valueOf(e.getMessage()).contains("index_not_found_exception")) {
				return pairs;
			}
			throw e;
		}
		for (JSONObject link : links) {
			String near = keyOf(link.get(nearColumn));
			String far = keyOf(link.get(farColumn));
			if (near != null && far != null) {
				pairs.computeIfAbsent(near, k -> new LinkedHashSet<>()).add(far);
			}
		}
		return pairs;
	}

	/** The probe table of a junction hop: each far-end key maps to the rows that reach it. */
	private Map<String, List<Map<String, JSONObject>>> junctionProbe(Map<String, Set<String>> pairs,
			List<Map<String, JSONObject>> rows, String existingAlias, String existingKey) {
		Map<String, List<Map<String, JSONObject>>> probe = new HashMap<>();
		for (Map<String, JSONObject> row : rows) {
			JSONObject existing = row.get(existingAlias);
			if (existing == null) {
				continue;
			}
			Set<String> farIds = pairs.get(keyOf(existing.get(existingKey)));
			if (farIds == null) {
				continue;
			}
			for (String farId : farIds) {
				probe.computeIfAbsent(farId, k -> new ArrayList<>()).add(row);
			}
		}
		return probe;
	}

	/**
	 * Restrict the far-end search to the keys the junction resolved. Returns the query unchanged when
	 * there is nothing to narrow it with, or when the keys exceed one terms clause — the lookup stays
	 * correct either way, only the amount of work differs.
	 */
	private JSONObject withKeyFilter(JSONObject query, String index, String keyField, JSONArray keys,
			List<String> generatedMqls) throws Exception {
		if (keys == null || keys.isEmpty() || keys.size() > maxTerms) {
			return query;
		}
		JSONObject terms = new JSONObject();
		terms.put(exactField(index, keyField), keys);
		JSONObject bool = new JSONObject();
		bool.put("must", JSONArray.of(query, new JSONObject(Map.of("terms", terms))));
		if (generatedMqls != null) {
			generatedMqls.add("TERMS pushdown /" + index + " keys=" + keys.size());
		}
		return new JSONObject(Map.of("bool", bool));
	}

	/** Probe the far side's materialized documents against the build side's key table. */
	private List<Map<String, JSONObject>> probeJoin(Map<String, List<Map<String, JSONObject>>> probe,
			List<JSONObject> newDocs, String newAlias, String newKey, long stopAfter, DslRowLimit.Tracker rowLimit) {
		List<Map<String, JSONObject>> out = new ArrayList<>();
		for (JSONObject doc : newDocs) {
			List<Map<String, JSONObject>> matches = probe.get(keyOf(doc.get(newKey)));
			if (matches == null) {
				continue;
			}
			for (Map<String, JSONObject> match : matches) {
				if (out.size() >= maxMaterialize) {
					markWorkingSetTruncated("joined intermediate", rowLimit);
					return out;
				}
				Map<String, JSONObject> joined = new LinkedHashMap<>(match);
				joined.put(newAlias, doc);
				out.add(joined);
				if (stopAfter > 0 && out.size() >= stopAfter) {
					return out;
				}
			}
		}
		return out;
	}

	private void probeJoinTo(Map<String, List<Map<String, JSONObject>>> probe, List<JSONObject> newDocs,
			String newAlias, String newKey, RowSink sink) {
		for (JSONObject doc : newDocs) {
			List<Map<String, JSONObject>> matches = probe.get(keyOf(doc.get(newKey)));
			if (matches == null) {
				continue;
			}
			for (Map<String, JSONObject> match : matches) {
				Map<String, JSONObject> joined = new LinkedHashMap<>(match);
				joined.put(newAlias, doc);
				if (!sink.accept(joined)) {
					return;
				}
			}
		}
	}

	/**
	 * Probe a bounded build side while streaming the far index page by page (PIT + search_after):
	 * the large side is never materialized, so the join stays memory-bounded.
	 */
	private List<Map<String, JSONObject>> streamProbeJoin(Map<String, List<Map<String, JSONObject>>> probe,
			String index, JSONObject query, String newAlias, String newKey, List<String> generatedMqls,
			long stopAfter, JSONArray buildKeys, DslRowLimit.Tracker rowLimit) throws Exception {
		JSONObject effectiveQuery = withKeyFilter(query, index, newKey, buildKeys, generatedMqls);
		List<Map<String, JSONObject>> out = new ArrayList<>();
		if (generatedMqls != null) {
			generatedMqls.add("STREAM /" + index + " (PIT) probing build=" + probe.size());
		}
		String pit = openPit(index);
		try {
			JSONArray searchAfter = null;
			while (true) {
				PageResult page = searchPage(index, pit, effectiveQuery, searchAfter);
				pit = page.pitId();
				JSONArray hits = page.hits();
				if (hits.isEmpty()) {
					break;
				}
				for (int i = 0; i < hits.size(); i++) {
					JSONObject hit = hits.getJSONObject(i);
					JSONObject doc = hit.getJSONObject("_source");
					List<Map<String, JSONObject>> matches = probe.get(keyOf(doc.get(newKey)));
					if (matches != null) {
						for (Map<String, JSONObject> match : matches) {
							if (out.size() >= maxMaterialize) {
								markWorkingSetTruncated("joined intermediate", rowLimit);
								return out;
							}
							Map<String, JSONObject> joined = new LinkedHashMap<>(match);
							joined.put(newAlias, doc);
							out.add(joined);
							if (stopAfter > 0 && out.size() >= stopAfter) {
								return out;
							}
						}
					}
					searchAfter = hit.getJSONArray("sort");
				}
				if (hits.size() < PAGE || searchAfter == null) {
					break;
				}
			}
		} finally {
			closePit(pit);
		}
		return out;
	}

	private void streamProbeJoinTo(Map<String, List<Map<String, JSONObject>>> probe, String index,
			JSONObject query, String newAlias, String newKey, List<String> generatedMqls, JSONArray buildKeys,
			RowSink sink) throws Exception {
		JSONObject effectiveQuery = withKeyFilter(query, index, newKey, buildKeys, generatedMqls);
		String pit = openPit(index);
		try {
			JSONArray searchAfter = null;
			while (true) {
				PageResult page = searchPage(index, pit, effectiveQuery, searchAfter);
				pit = page.pitId();
				JSONArray hits = page.hits();
				if (hits.isEmpty()) {
					break;
				}
				for (int i = 0; i < hits.size(); i++) {
					JSONObject hit = hits.getJSONObject(i);
					JSONObject doc = hit.getJSONObject("_source");
					List<Map<String, JSONObject>> matches = probe.get(keyOf(doc.get(newKey)));
					if (matches != null) {
						for (Map<String, JSONObject> match : matches) {
							Map<String, JSONObject> joined = new LinkedHashMap<>(match);
							joined.put(newAlias, doc);
							if (!sink.accept(joined)) {
								return;
							}
						}
					}
					searchAfter = hit.getJSONArray("sort");
				}
				if (hits.size() < PAGE || searchAfter == null) {
					break;
				}
			}
		} finally {
			closePit(pit);
		}
	}

	/**
	 * Whether a class name as the DSL carries it names the given ontomap class. The DSL's names are
	 * already namespace-prefixed and physically spelled, so the comparison cannot be plain equality.
	 */
	private boolean classMatches(String dslClassName, String ontoClassName) {
		if (sandboxTarget != null) return dslClassName.equals(sandboxTarget.classTable(ontoClassName));
		if (ontoClassName == null) {
			return false;
		}
		String onto = EsNaming.sanitize(ontoClassName);
		return onto.equals(dslClassName) || (dslClassName != null && dslClassName.endsWith(onto));
	}

	/** The junction index's physical name on the write path: it follows the same namespace rule as a class. */
	private String junctionIndex(String namespace, OntologyRelation rel) {
		if (sandboxTarget != null) return sandboxTarget.edgeTable(rel.name());
		return EsNaming.indexName(namespace, rel.linkTable());
	}

	/**
	 * The junction index as the read path must spell it. A sandbox run prefixes every class name with
	 * the namespace before the DSL reaches this adapter, and the junction index has to follow the same
	 * rule or the query would read the production junction. The prefix is recovered from a class
	 * definition, because the read path receives the already-rewritten names and nothing else.
	 */
	private String junctionIndexName(OntologyRelation rel) {
		if (sandboxTarget != null) return sandboxTarget.edgeTable(rel.name());
		String prefix = "";
		for (Map<String, Object> classDef : classDefs()) {
			String className = (String) classDef.get("className");
			if (className != null && rel.fromClass() != null && className.endsWith(rel.fromClass())
					&& !className.equals(rel.fromClass())) {
				prefix = className.substring(0, className.length() - rel.fromClass().length());
				break;
			}
		}
		return EsNaming.indexName(prefix, rel.linkTable());
	}

	private Edge edgeConnecting(Integer idx, Set<Integer> inSet, List<Edge> edges) {
		for (Edge edge : edges) {
			if (edge.from.equals(idx) && inSet.contains(edge.to) && !edge.to.equals(idx)) {
				return edge;
			}
			if (edge.to.equals(idx) && inSet.contains(edge.from) && !edge.from.equals(idx)) {
				return edge;
			}
		}
		return null;
	}

	private List<Map<String, JSONObject>> cross(List<Map<String, JSONObject>> left, List<Map<String, JSONObject>> right,
			DslRowLimit.Tracker rowLimit) {
		List<Map<String, JSONObject>> out = new ArrayList<>();
		for (Map<String, JSONObject> l : left) {
			for (Map<String, JSONObject> r : right) {
				if (out.size() >= maxMaterialize) {
					markWorkingSetTruncated("cross join intermediate", rowLimit);
					return out;
				}
				Map<String, JSONObject> row = new LinkedHashMap<>(l);
				row.putAll(r);
				out.add(row);
			}
		}
		return out;
	}

	private List<Set<Integer>> components(Set<Integer> ids, List<Edge> edges) {
		Map<Integer, Integer> parent = new HashMap<>();
		for (Integer id : ids) {
			parent.put(id, id);
		}
		for (Edge edge : edges) {
			union(parent, edge.from, edge.to);
		}
		Map<Integer, Set<Integer>> groups = new LinkedHashMap<>();
		for (Integer id : ids) {
			groups.computeIfAbsent(find(parent, id), k -> new LinkedHashSet<>()).add(id);
		}
		return new ArrayList<>(groups.values());
	}

	private int find(Map<Integer, Integer> parent, int x) {
		while (parent.get(x) != x) {
			parent.put(x, parent.get(parent.get(x)));
			x = parent.get(x);
		}
		return x;
	}

	private void union(Map<Integer, Integer> parent, int a, int b) {
		parent.put(find(parent, a), find(parent, b));
	}

	// ----------------------------------------------------------------------------------
	// Projection / aggregation / sort / limit
	// ----------------------------------------------------------------------------------

	/** Consumes joined rows one at a time; the aggregation path never materializes them. */
	private interface RowSink {
		boolean accept(Map<String, JSONObject> row);
	}

	/** A single running accumulator for one aggregate output column. */
	private final class Acc {
		private final String fn;
		private final boolean distinct;
		private final Set<String> seen = new HashSet<>();
		private long count;
		private double sum;
		private Object min;
		private Object max;

		Acc(String fn, boolean distinct) {
			this.fn = fn.toLowerCase(Locale.ROOT);
			this.distinct = distinct;
		}

		void add(Object value) {
			if (value == null) {
				return;
			}
			if (distinct && !seen.add(String.valueOf(value))) {
				return;
			}
			count++;
			if (value instanceof Number number) {
				sum += number.doubleValue();
			}
			if (min == null || compare(value, min) < 0) {
				min = value;
			}
			if (max == null || compare(value, max) > 0) {
				max = value;
			}
		}

		Object value() {
			return switch (fn) {
				case "count" -> count;
				case "sum" -> sum;
				case "avg" -> count == 0 ? null : sum / count;
				case "min" -> min;
				case "max" -> max;
				default -> null;
			};
		}
	}

	/** One group's state: a representative value per plain column and an accumulator per aggregate. */
	private final class Group {
		private final Map<String, Object> plain = new LinkedHashMap<>();
		private final Map<String, Acc> accs = new LinkedHashMap<>();

		long additionalDistinctValues(Map<String, JSONObject> row, JSONArray fields) {
			Set<String> additional = new HashSet<>();
			for (Object item : fields) {
				JSONObject field = (JSONObject) item;
				if (field.getString("function") == null || !Boolean.TRUE.equals(field.getBoolean("distinct"))) continue;
				Object value = value(row, field);
				Acc acc = accs.get(sig(field));
				if (value != null && (acc == null || !acc.seen.contains(String.valueOf(value)))) additional.add(sig(field));
			}
			return additional.size();
		}

		void accept(Map<String, JSONObject> row, JSONArray fields) {
			for (int i = 0; i < fields.size(); i++) {
				JSONObject field = fields.getJSONObject(i);
				String function = field.getString("function");
				if (function != null && !function.isBlank()) {
					accs.computeIfAbsent(sig(field),
							k -> new Acc(function, Boolean.TRUE.equals(field.getBoolean("distinct")))).add(value(row, field));
				} else {
					plain.putIfAbsent(field.getString("as"), value(row, field));
				}
			}
		}

		JSONObject project(JSONArray fields) {
			JSONObject out = new JSONObject();
			for (int i = 0; i < fields.size(); i++) {
				JSONObject field = fields.getJSONObject(i);
				String function = field.getString("function");
				if (function != null && !function.isBlank()) {
					Acc acc = accs.get(sig(field));
					out.put(field.getString("as"), acc == null ? new Acc(function, false).value() : acc.value());
				} else {
					out.put(field.getString("as"), plain.get(field.getString("as")));
				}
			}
			return out;
		}

		boolean havingMatches(JSONArray having) {
			for (int i = 0; i < having.size(); i++) {
				JSONObject cond = having.getJSONObject(i);
				Acc acc = accs.get(sig(cond));
				int c = compare(acc == null ? null : acc.value(), cond.get("value"));
				String operator = cond.getString("operator");
				boolean ok = switch (operator) {
					case ">" -> c > 0;
					case ">=" -> c >= 0;
					case "<" -> c < 0;
					case "<=" -> c <= 0;
					case "!=" -> c != 0;
					default -> c == 0;
				};
				if (!ok) {
					return false;
				}
			}
			return true;
		}
	}

	/** Accumulates groups as joined rows stream in; finish() yields one row per group. */
	private final class AggregatingSink implements RowSink {
		private final JSONArray fields;
		private final JSONArray groupFields;
		private final Map<String, Group> groups = new LinkedHashMap<>();
		private final DslRowLimit.Tracker rowLimit;
		private long distinctValues;

		AggregatingSink(JSONObject output, DslRowLimit.Tracker rowLimit) {
			this.fields = output.getJSONArray("fields");
			JSONObject groupBy = output.getJSONObject("group_by");
			this.groupFields = groupBy == null ? null : groupBy.getJSONArray("fields");
			this.rowLimit = rowLimit;
			if (groupFields == null || groupFields.isEmpty()) groups.put("", new Group());
		}

		@Override
		public boolean accept(Map<String, JSONObject> row) {
			StringBuilder key = new StringBuilder();
			if (groupFields != null) {
				for (int i = 0; i < groupFields.size(); i++) {
					key.append(String.valueOf(value(row, groupFields.getJSONObject(i)))).append('\u0001');
				}
			}
			Group group = groups.get(key.toString());
			if (group == null && groups.size() >= maxMaterialize) {
				markWorkingSetTruncated("aggregation groups", rowLimit);
				return false;
			}
			if (group == null) group = new Group();
			long additional = group.additionalDistinctValues(row, fields);
			if (distinctValues + additional > maxMaterialize) {
				markWorkingSetTruncated("distinct aggregation values", rowLimit);
				return false;
			}
			distinctValues += additional;
			groups.put(key.toString(), group);
			group.accept(row, fields);
			return true;
		}

		List<JSONObject> finish(JSONObject output) {
			JSONArray having = output.getJSONObject("group_by") == null ? null
					: output.getJSONObject("group_by").getJSONArray("having");
			List<JSONObject> result = new ArrayList<>();
			for (Group group : groups.values()) {
				if (having != null && !group.havingMatches(having)) {
					continue;
				}
				result.add(group.project(fields));
			}
			return result;
		}
	}

	/** Stable key of an aggregate column, so projection and having share one accumulator. */
	private String sig(JSONObject field) {
		return String.valueOf(field.getString("variable")) + '\u0002' + field.getString("field") + '\u0002'
				+ field.getString("function") + '\u0002' + Boolean.TRUE.equals(field.getBoolean("distinct"));
	}

	private List<JSONObject> project(List<Map<String, JSONObject>> rows, JSONObject output,
			DslRowLimit.Tracker rowLimit, boolean terminal) {
		JSONArray fields = output.getJSONArray("fields");
		JSONObject groupBy = output.getJSONObject("group_by");
		boolean aggregate = groupBy != null;
		for (int i = 0; i < fields.size(); i++) {
			if (fields.getJSONObject(i).getString("function") != null && !fields.getJSONObject(i).getString("function").isBlank()) {
				aggregate = true;
			}
		}

		List<JSONObject> result = new ArrayList<>();
		if (!aggregate) {
			boolean distinct = false;
			for (int i = 0; i < fields.size(); i++) {
				if (Boolean.TRUE.equals(fields.getJSONObject(i).getBoolean("distinct"))) {
					distinct = true;
				}
			}
			Set<String> seen = new LinkedHashSet<>();
			for (Map<String, JSONObject> row : rows) {
				JSONObject projected = new JSONObject();
				for (int i = 0; i < fields.size(); i++) {
					JSONObject field = fields.getJSONObject(i);
					projected.put(field.getString("as"), value(row, field));
				}
				if (distinct && !seen.add(projected.toJSONString())) {
					continue;
				}
				result.add(projected);
			}
		} else {
			JSONArray groupFields = groupBy == null ? null : groupBy.getJSONArray("fields");
			Map<String, List<Map<String, JSONObject>>> groups = new LinkedHashMap<>();
			if (groupFields != null && !groupFields.isEmpty()) {
				for (Map<String, JSONObject> row : rows) {
					StringBuilder key = new StringBuilder();
					for (int i = 0; i < groupFields.size(); i++) {
						JSONObject groupField = groupFields.getJSONObject(i);
						key.append(String.valueOf(value(row, groupField))).append('\u0001');
					}
					groups.computeIfAbsent(key.toString(), k -> new ArrayList<>()).add(row);
				}
			} else {
				groups.put("", rows);
			}
			JSONArray having = groupBy == null ? null : groupBy.getJSONArray("having");
			for (List<Map<String, JSONObject>> group : groups.values()) {
				if (having != null && !havingMatches(having, group)) {
					continue;
				}
				JSONObject projected = new JSONObject();
				for (int i = 0; i < fields.size(); i++) {
					JSONObject field = fields.getJSONObject(i);
					if (field.getString("function") != null && !field.getString("function").isBlank()) {
						projected.put(field.getString("as"), aggregate(field, group));
					} else {
						projected.put(field.getString("as"), value(group.get(0), field));
					}
				}
				result.add(projected);
			}
		}

		sort(result, output.getJSONObject("sort"));
		return limit(result, output.getJSONObject("limit"), rowLimit, terminal);
	}

	private Object value(Map<String, JSONObject> row, JSONObject field) {
		JSONObject object = row.get(field.getString("variable"));
		return object == null ? null : object.get(field.getString("field"));
	}

	private Object aggregate(JSONObject field, List<Map<String, JSONObject>> group) {
		String function = field.getString("function").toLowerCase(Locale.ROOT);
		List<Object> values = new ArrayList<>();
		Set<String> distinct = new LinkedHashSet<>();
		for (Map<String, JSONObject> row : group) {
			Object value = value(row, field);
			if (value == null) {
				continue;
			}
			if (Boolean.TRUE.equals(field.getBoolean("distinct"))) {
				if (distinct.add(String.valueOf(value))) {
					values.add(value);
				}
			} else {
				values.add(value);
			}
		}
		switch (function) {
			case "count":
				return (long) values.size();
			case "sum": {
				double sum = 0;
				for (Object value : values) {
					sum += ((Number) value).doubleValue();
				}
				return sum;
			}
			case "avg": {
				if (values.isEmpty()) {
					return null;
				}
				double sum = 0;
				for (Object value : values) {
					sum += ((Number) value).doubleValue();
				}
				return sum / values.size();
			}
			case "min": {
				Object min = null;
				for (Object value : values) {
					if (min == null || compare(value, min) < 0) {
						min = value;
					}
				}
				return min;
			}
			case "max": {
				Object max = null;
				for (Object value : values) {
					if (max == null || compare(value, max) > 0) {
						max = value;
					}
				}
				return max;
			}
			default:
				return null;
		}
	}

	private boolean havingMatches(JSONArray having, List<Map<String, JSONObject>> group) {
		for (int i = 0; i < having.size(); i++) {
			JSONObject cond = having.getJSONObject(i);
			Object actual = aggregate(cond, group);
			Object expected = cond.get("value");
			int c = compare(actual, expected);
			String operator = cond.getString("operator");
			boolean ok = switch (operator) {
				case ">" -> c > 0;
				case ">=" -> c >= 0;
				case "<" -> c < 0;
				case "<=" -> c <= 0;
				case "!=" -> c != 0;
				default -> c == 0;
			};
			if (!ok) {
				return false;
			}
		}
		return true;
	}

	@SuppressWarnings("unchecked")
	private int compare(Object a, Object b) {
		if (a instanceof Number na && b instanceof Number nb) {
			return Double.compare(na.doubleValue(), nb.doubleValue());
		}
		return String.valueOf(a).compareTo(String.valueOf(b));
	}

	private void sort(List<JSONObject> rows, JSONObject sort) {
		if (sort == null || sort.getJSONArray("fields") == null || sort.getJSONArray("fields").isEmpty()) {
			return;
		}
		JSONArray fields = sort.getJSONArray("fields");
		rows.sort((a, b) -> {
			for (int i = 0; i < fields.size(); i++) {
				JSONObject order = fields.getJSONObject(i);
				int c = compare(a.get(order.getString("field")), b.get(order.getString("field")));
				if (c != 0) {
					return "desc".equalsIgnoreCase(order.getString("order")) ? -c : c;
				}
			}
			return 0;
		});
	}

	private List<JSONObject> limit(List<JSONObject> rows, JSONObject limit, DslRowLimit.Tracker rowLimit,
			boolean terminal) {
		boolean defaulted = limit == null || limit.getInteger("count") == null;
		if (defaulted && !terminal) {
			// A non-terminal step's rows are an internal working set, bounded by maxMaterialize rather
			// than by the caller-facing cap; capping it here would silently truncate what the next step
			// aggregates over.
			return rows;
		}
		int count = defaulted ? DslRowLimit.defaultRowLimit() : limit.getInteger("count");
		int offset = defaulted || limit.getInteger("offset") == null ? 0 : limit.getInteger("offset");
		if (terminal) {
			rowLimit.terminalLimit(count, defaulted);
		}
		if (offset >= rows.size()) {
			return new ArrayList<>();
		}
		int end = Math.min(rows.size(), offset + count);
		if (terminal && defaulted && rows.size() > end) {
			rowLimit.markTruncated();
		}
		return new ArrayList<>(rows.subList(offset, end));
	}

	// ----------------------------------------------------------------------------------
	// Query building
	// ----------------------------------------------------------------------------------

	private JSONObject objectQuery(JSONObject object, Map<String, Map<String, String>> attrTypesByClass,
			Map<String, Set<String>> enabledAttrsByClass) {
		String index = EsNaming.sanitize(object.getString("class"));
		Map<String, String> attrTypes = attrTypesByClass.getOrDefault(index, new HashMap<>());
		Set<String> enabled = enabledAttrsByClass.getOrDefault(index, new HashSet<>());
		JSONObject conditions = object.getJSONObject("conditions");
		List<JSONObject> clauses = new ArrayList<>();
		if (conditions != null) {
			if (conditions.getJSONObject("timeseries") != null) {
				throw new DslContractViolationException(
						DslContractViolationException.Code.UNSUPPORTED_CONSTRUCT,
						"conditions.timeseries",
						"the timeseries condition is not implemented by " + getClass().getSimpleName());
			}
			JSONObject properties = conditions.getJSONObject("properties");
			if (properties != null) {
				JSONObject clause = propertyQuery(properties, attrTypes, true, index);
				if (clause != null) {
					clauses.add(clause);
				}
			}
			JSONObject text = conditions.getJSONObject("text");
			if (text != null && text.getString("query") != null && !text.getString("query").trim().isEmpty()) {
				JSONArray should = new JSONArray();
				String query = text.getString("query").trim();
				for (String attr : enabled) {
					String type = attrTypes.get(attr);
					if ("text".equals(type)) {
						JSONObject match = new JSONObject();
						match.put(attr, query);
						should.add(new JSONObject(Map.of("match", match)));
					} else if ("varchar".equals(type)) {
						JSONObject wildcard = new JSONObject();
						JSONObject inner = new JSONObject();
						inner.put("value", "*" + query + "*");
						inner.put("case_insensitive", true);
						wildcard.put(exactField(index, attr), inner);
						should.add(new JSONObject(Map.of("wildcard", wildcard)));
					}
				}
				if (!should.isEmpty()) {
					JSONObject bool = new JSONObject();
					bool.put("should", should);
					bool.put("minimum_should_match", 1);
					clauses.add(new JSONObject(Map.of("bool", bool)));
				}
			}
		}
		if (clauses.isEmpty()) {
			return matchAll();
		}
		if (clauses.size() == 1) {
			return clauses.get(0);
		}
		JSONObject bool = new JSONObject();
		bool.put("must", JSONArray.of(clauses.toArray()));
		return new JSONObject(Map.of("bool", bool));
	}

	private JSONObject propertyQuery(JSONObject cond, Map<String, String> attrTypes, boolean readPath, String index) {
		if (cond.getJSONArray("and") != null && !cond.getJSONArray("and").isEmpty()) {
			JSONArray must = new JSONArray();
			for (int i = 0; i < cond.getJSONArray("and").size(); i++) {
				JSONObject part = propertyQuery(cond.getJSONArray("and").getJSONObject(i), attrTypes, readPath, index);
				if (part != null) {
					must.add(part);
				}
			}
			return new JSONObject(Map.of("bool", new JSONObject(Map.of("must", must))));
		}
		if (cond.getJSONArray("or") != null && !cond.getJSONArray("or").isEmpty()) {
			JSONArray should = new JSONArray();
			for (int i = 0; i < cond.getJSONArray("or").size(); i++) {
				JSONObject part = propertyQuery(cond.getJSONArray("or").getJSONObject(i), attrTypes, readPath, index);
				if (part != null) {
					should.add(part);
				}
			}
			JSONObject bool = new JSONObject();
			bool.put("should", should);
			bool.put("minimum_should_match", 1);
			return new JSONObject(Map.of("bool", bool));
		}
		if (cond.getJSONArray("not") != null && !cond.getJSONArray("not").isEmpty()) {
			JSONObject negated = propertyQuery(DslGrammarValidator.negated(cond), attrTypes, readPath, index);
			return new JSONObject(Map.of("bool", new JSONObject(Map.of("must_not", JSONArray.of(negated)))));
		}
		return conditionQuery(cond, attrTypes, readPath, index);
	}

	private JSONObject conditionQuery(JSONObject cond, Map<String, String> attrTypes, boolean readPath, String index) {
		String field = cond.getString("field");
		if (field == null) {
			throw new DslContractViolationException(
					DslContractViolationException.Code.INVALID_GRAMMAR,
					"conditions.properties",
					"a condition has no 'field' property");
		}
		String type = attrTypes.get(field);
		String exact = exactField(index, field);
		String operator = cond.getString("operator");
		if (operator == null) {
			operator = "";
		}
		switch (operator) {
			case "=", "!=": {
				Object value = cond.get("value");
				JSONObject query = termLikeQuery(exact, type, value);
				if (query == null) {
					throw new DslContractViolationException(
							DslContractViolationException.Code.UNSUPPORTED_OPERATOR_FOR_TYPE,
							"conditions.properties",
							"operator '" + operator + "' on field '" + field + "' is not supported by "
									+ getClass().getSimpleName());
				}
				if ("!=".equals(operator)) {
					return new JSONObject(Map.of("bool", new JSONObject(Map.of("must_not", JSONArray.of(query)))));
				}
				return query;
			}
			case ">", ">=", "<", "<=": {
				Object value = cond.get("value");
				String op = switch (operator) {
					case ">" -> "gt";
					case ">=" -> "gte";
					case "<" -> "lt";
					default -> "lte";
				};
				JSONObject range = new JSONObject();
				range.put(op, value);
				return new JSONObject(Map.of("range", new JSONObject(Map.of(exact, range))));
			}
			case "between": {
				JSONArray value = cond.getJSONArray("value");
				JSONObject range = new JSONObject();
				range.put("gte", value.get(0));
				range.put("lte", value.get(1));
				return new JSONObject(Map.of("range", new JSONObject(Map.of(exact, range))));
			}
			case "in": {
				JSONArray value = cond.getJSONArray("value");
				JSONArray values = new JSONArray();
				for (int i = 0; i < value.size(); i++) {
					values.add(value.get(i));
				}
				return new JSONObject(Map.of("terms", new JSONObject(Map.of(exact, values))));
			}
			case "like", "not like": {
				// A pattern with an escape character keeps its escaped characters literal, including * and ?.
				String pattern = LikePattern.escaped(cond)
						? LikePattern.of(cond, readPath).render("*", "?", c -> "*?\\".indexOf(c) >= 0 ? "\\" + c : String.valueOf(c))
						: wildcardPattern(String.valueOf(cond.get("value")), readPath);
				JSONObject wildcard = new JSONObject();
				JSONObject inner = new JSONObject();
				inner.put("value", pattern);
				inner.put("case_insensitive", true);
				wildcard.put(exact, inner);
				JSONObject query = new JSONObject(Map.of("wildcard", wildcard));
				if ("not like".equals(operator)) {
					return new JSONObject(Map.of("bool", new JSONObject(Map.of("must_not", JSONArray.of(query)))));
				}
				return query;
			}
			case "is", "is not": {
				JSONObject exists = new JSONObject(Map.of("field", field));
				JSONObject query = new JSONObject(Map.of("exists", exists));
				// "is" means IS NULL, "is not" means IS NOT NULL (mirrors the relational buildWhere).
				if ("is".equals(operator)) {
					return new JSONObject(Map.of("bool", new JSONObject(Map.of("must_not", JSONArray.of(query)))));
				}
				return query;
			}
			default:
				throw new DslContractViolationException(
						DslContractViolationException.Code.UNSUPPORTED_OPERATOR_FOR_TYPE,
						"conditions.properties",
						"operator '" + operator + "' on field '" + field + "' is not supported by "
								+ getClass().getSimpleName());
		}
	}

	private JSONObject termLikeQuery(String field, String type, Object value) {
		if ("text".equals(type)) {
			JSONObject match = new JSONObject();
			match.put(field, value);
			return new JSONObject(Map.of("match_phrase", match));
		}
		JSONObject term = new JSONObject();
		term.put(field, value);
		return new JSONObject(Map.of("term", term));
	}

	private String wildcardPattern(String raw, boolean readPath) {
		String pattern = raw == null ? "" : raw;
		if (readPath && !pattern.startsWith("%") && !pattern.endsWith("%")) {
			pattern = "%" + pattern + "%";
		}
		return pattern.replace("%", "*").replace("_", "?");
	}

	// ----------------------------------------------------------------------------------
	// Write-path where (mirrors the relational buildWhere)
	// ----------------------------------------------------------------------------------

	private JSONObject buildWhereQuery(JSONObject condition, Map<String, String> attrTypes, String index) {
		if (condition == null) {
			return matchAll();
		}
		io.ontomato.dataengine.util.WriteWhereValidator.validate(condition, attrTypes::containsKey);
		return propertyQuery(condition, attrTypes, false, index);
	}

	// ----------------------------------------------------------------------------------
	// Engine helpers
	// ----------------------------------------------------------------------------------

	/** Field name -> engine type from _field_caps (including .keyword subfields); empty when the probe fails. */
	private Map<String, String> fieldCaps(String index) {
		return fieldCaps.computeIfAbsent(index, idx -> {
			Map<String, String> types = new HashMap<>();
			try {
				JSONObject response = http().get("/" + idx + "/_field_caps", Map.of("fields", "*"));
				JSONObject fields = response.getJSONObject("fields");
				if (fields != null) {
					for (String name : fields.keySet()) {
						JSONObject byType = fields.getJSONObject(name);
						for (String type : byType.keySet()) {
							types.put(name, type);
							break;
						}
					}
				}
			} catch (Exception e) {
				log.warn("_field_caps failed for {}: {}", idx, e.getMessage());
			}
			return types;
		});
	}

	/**
	 * The physical field for exact match / terms / range: the field itself when it is a keyword,
	 * otherwise its .keyword subfield when the index exposes one (typical dynamic mapping).
	 */
	private String exactField(String index, String field) {
		Map<String, String> types = fieldCaps(index);
		if (types.isEmpty() || "keyword".equals(types.get(field))) {
			return field;
		}
		if ("keyword".equals(types.get(field + ".keyword"))) {
			return field + ".keyword";
		}
		return field;
	}

	private JSONObject matchAll() {
		JSONObject matchAll = new JSONObject();
		matchAll.put("match_all", new JSONObject());
		return matchAll;
	}

	private long count(String index, JSONObject query) throws Exception {
		JSONObject body = new JSONObject();
		body.put("query", query);
		JSONObject response = http().post("/" + index + "/_count", body);
		return response.getLongValue("count");
	}

	private record PageResult(String pitId, JSONArray hits) {}

	/** Every matching document's _source, capped and streamed through PIT + search_after so deep reads never use from/size. */
	private List<JSONObject> searchAll(String index, JSONObject query, List<String> generatedMqls, long cap) throws Exception {
		List<JSONObject> rows = new ArrayList<>();
		if (generatedMqls != null) {
			generatedMqls.add("PIT /" + index + " cap=" + cap);
		}
		String pit = openPit(index);
		try {
			JSONArray searchAfter = null;
			while (rows.size() < cap) {
				PageResult page = searchPage(index, pit, query, searchAfter);
				pit = page.pitId();
				JSONArray hits = page.hits();
				if (hits.isEmpty()) {
					break;
				}
				for (int i = 0; i < hits.size() && rows.size() < cap; i++) {
					JSONObject hit = hits.getJSONObject(i);
					rows.add(hit.getJSONObject("_source"));
					searchAfter = hit.getJSONArray("sort");
				}
				if (hits.size() < PAGE || searchAfter == null) {
					break;
				}
			}
		} finally {
			closePit(pit);
		}
		return rows;
	}

	private String openPit(String index) throws Exception {
		JSONObject response = http().post(dialect.openPitPath(index), null, Map.of("keep_alive", "2m"));
		String id = dialect.parsePitId(response);
		if (id == null || id.isBlank()) {
			throw new IOException("Failed to obtain point-in-time ID from " + dialect.label());
		}
		return id;
	}

	/** Best-effort cleanup; a PIT that cannot be closed must not fail an already successful query. */
	private void closePit(String id) {
		try {
			http().request("DELETE", dialect.closePitPath(), dialect.closePitBody(id), null);
		} catch (Exception e) {
			log.debug("closing PIT failed: {}", e.getMessage());
		}
	}

	private PageResult searchPage(String index, String pit, JSONObject query, JSONArray searchAfter) throws Exception {
		return searchPage(index, pit, query, searchAfter, new JSONObject());
	}

	private PageResult searchPage(String index, String pit, JSONObject query, JSONArray searchAfter, JSONObject options) throws Exception {
		JSONObject response;
		Boolean supported = shardDocSupported();
		try {
			response = http().post("/_search", pageBody(index, pit, query, searchAfter, options));
			if (supported == null) {
				rememberShardDoc(true);
			}
		} catch (java.io.IOException e) {
			if (!shardDocUnsupported(e, supported)) {
				throw e;
			}
			// Elasticsearch before 7.12 has PIT but no _shard_doc tiebreaker. Fall back to the class
			// primary key once, then remember it for this cluster; a later page must not probe again.
			rememberShardDoc(false);
			response = http().post("/_search", pageBody(index, pit, query, searchAfter, options));
		}
		// Elasticsearch may return a new pit_id per page; OpenSearch answers without one, so the
		// current ID stays valid for the next page and for the final close.
		String nextPit = response.getString("pit_id");
		if (nextPit == null || nextPit.isBlank()) {
			nextPit = pit;
		}
		JSONObject hitsObj = response.getJSONObject("hits");
		if (hitsObj == null) {
			throw new IOException(dialect.label() + " search response has no hits object: " + response);
		}
		JSONArray hits = hitsObj.getJSONArray("hits");
		if (hits == null) {
			throw new IOException(dialect.label() + " search response has no hits array: " + response);
		}
		return new PageResult(nextPit, hits);
	}

	private JSONObject pageBody(String index, String pit, JSONObject query, JSONArray searchAfter, JSONObject options) throws Exception {
		JSONObject body = new JSONObject(options);
		body.putIfAbsent("size", PAGE);
		body.put("query", query);
		JSONArray order = new JSONArray();
		if (options.getJSONArray("sort") != null) order.addAll(options.getJSONArray("sort"));
		order.addAll(dialect.pitSort(pitSortField(index)));
		body.put("sort", order);
		if (searchAfter != null) {
			body.put("search_after", searchAfter);
		}
		body.put("pit", new JSONObject(Map.of("id", pit, "keep_alive", "2m")));
		return body;
	}

	/** True only for the exact "this cluster has no _shard_doc" failure, never for a generic 400. */
	private boolean shardDocUnsupported(java.io.IOException failure, Boolean supported) {
		if (dialect != EsDialect.ELASTICSEARCH || supported != null) {
			return false;
		}
		String message = failure.getMessage();
		return message != null && message.contains("No mapping found for [_shard_doc]");
	}

	private Boolean shardDocSupported() {
		return SHARD_DOC_SUPPORT.get(clusterKey());
	}

	private void rememberShardDoc(boolean supported) {
		SHARD_DOC_SUPPORT.put(clusterKey(), supported);
	}

	private String clusterKey() {
		String url = connection == null || connection.get("url") == null ? "" : connection.get("url").trim();
		return url + "\u0000" + dialect.type();
	}

	/**
	 * The PIT cursor field. Elasticsearch normally uses {@code _shard_doc}; clusters before 7.12 and
	 * OpenSearch before 3.3 have no shard-document tiebreaker, so they sort by the class primary key,
	 * which must be a sortable keyword field. The class is resolved through the physical index,
	 * because EsNaming may change the class name's case and characters.
	 */
	private String pitSortField(String index) throws Exception {
		if (dialect == EsDialect.ELASTICSEARCH && !Boolean.FALSE.equals(shardDocSupported())) {
			return null;
		}
		return primaryKeySortField(index);
	}

	private String primaryKeySortField(String index) throws Exception {
		Map<String, Object> classDef = classDefOfIndex(index);
		if (classDef == null) {
			// A junction index is not a class: it has no primary key, but every pairing document carries
			// the pair digest, which is its document id and a keyword — a stable cursor of its own.
			if ("keyword".equals(fieldCaps(index).get(PAIR_ID))) {
				return PAIR_ID;
			}
			throw new IOException("No object class maps to index [" + index
					+ "], so " + dialect.label() + " cannot page it without _shard_doc");
		}
		String primaryKey = DslUtil.getPrimaryKey(classDef);
		if (primaryKey == null || primaryKey.isBlank()) {
			throw new IOException("The object class for index [" + index
					+ "] has no primary key, so " + dialect.label() + " cannot page it without _shard_doc");
		}
		String field = exactField(index, primaryKey);
		if (!"keyword".equals(fieldCaps(index).get(field))) {
			throw new IOException("The primary key field [" + field + "] of index [" + index
					+ "] is not a sortable keyword field, so " + dialect.label()
					+ " cannot page it without _shard_doc");
		}
		return field;
	}

	// ----------------------------------------------------------------------------------
	// Metadata / value helpers
	// ----------------------------------------------------------------------------------

	@SuppressWarnings("unchecked")
	private List<Map<String, Object>> classDefs() {
		Object classDefs = jsonRule.get("classDef");
		return classDefs instanceof List<?> list ? (List<Map<String, Object>>) list : new ArrayList<>();
	}

	@SuppressWarnings("unchecked")
	private Map<String, Object> relationshipRule() {
		Object rule = jsonRule.get("relationship_rule");
		return rule instanceof Map<?, ?> map ? (Map<String, Object>) map : new HashMap<>();
	}

	private Map<String, Object> classDefOf(String className) {
		for (Map<String, Object> classDef : classDefs()) {
			if (className.equals(classDef.get("className"))) {
				return classDef;
			}
		}
		return null;
	}

	/** The class whose physical index is `index`; compared after EsNaming normalization, not by raw class name. */
	private Map<String, Object> classDefOfIndex(String index) {
		for (Map<String, Object> classDef : classDefs()) {
			if (index.equals(EsNaming.sanitize((String) classDef.get("className")))) {
				return classDef;
			}
		}
		return null;
	}

	private Map<String, String> attrTypes(Map<String, Object> classDef) {
		Map<String, String> types = new LinkedHashMap<>();
		@SuppressWarnings("unchecked")
		List<Map<String, Object>> attrs = (List<Map<String, Object>>) classDef.get("attrs");
		if (attrs != null) {
			for (Map<String, Object> attr : attrs) {
				if (attr.get("enable") == null || (Boolean) attr.get("enable")) {
					types.put((String) attr.get("name"), (String) attr.get("type"));
				}
			}
		}
		return types;
	}

	/** A vector value is serialized; everything else (dates/timestamps included) is written verbatim. */
	private Object normalizeForWrite(String type, Object value) {
		if (value == null) {
			return null;
		}
		if ("vector".equals(type) && !(value instanceof String)) {
			return JSON.toJSONString(value);
		}
		return value;
	}


	private static String keyOf(Object value) {
		return value == null ? null : String.valueOf(value);
	}

	// ----------------------------------------------------------------------------------
	// Sandbox naming
	// ----------------------------------------------------------------------------------

	@Override
	public String sandboxClassName(String sandboxId, String className) {
		if (sandboxTarget != null) return sandboxTarget.classTable(className);
		return EsNaming.indexName(sandboxId, className);
	}

	@Override
	public String sandboxObjectId(String sandboxId, String objectId) {
		return objectId;
	}

	/** One relationship, resolved to its two ends, their key fields, and its junction when it is n:n. */
	private record Edge(Integer from, Integer to, String fromField, String toField, String junctionIndex,
			String junctionFromColumn, String junctionToColumn) {
	}
}
