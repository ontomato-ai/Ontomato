package io.ontomato.dataengine.service.impl;

import io.ontomato.dataengine.service.MetricViewService;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Stream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONWriter.Feature;
import io.ontomato.dataengine.bean.VectorResource;
import io.ontomato.dataengine.bean.action.Action;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.metricView.MetricView;
import io.ontomato.dataengine.config.BusinessConfig;
import io.ontomato.dataengine.config.DataRagConfig;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.core.exception.ServiceException;
import io.ontomato.dataengine.core.utils.ProductionLoginCipher;
import io.ontomato.dataengine.dao.ActionDao;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.util.SystemUtils;
import io.ontomato.dataengine.dao.VectorResourceDao;
import io.ontomato.dataengine.dataAdapter.DataAdapter;
import io.ontomato.dataengine.dataAdapter.DataAdapterRegistry;
import io.ontomato.dataengine.service.AdminService;
import io.ontomato.dataengine.service.BusinessConfigService;
import io.ontomato.dataengine.service.EnvService;
import io.ontomato.dataengine.service.ProductionEnvironmentLoginPolicy;
import io.ontomato.dataengine.service.VectorResourceService;
import io.ontomato.dataengine.util.CodeHashUtil;
import io.ontomato.dataengine.util.DslUtil;
import io.ontomato.dataengine.util.HttpRequestUtil;
import io.ontomato.dataengine.util.ZipBundleUtil;

import lombok.extern.slf4j.Slf4j;
import io.ontomato.dataengine.service.SchemaImportAuthorization;
import io.ontomato.dataengine.service.SchemaPermissionService;

@Slf4j
@Service
public class EnvServiceImpl implements EnvService {
	
	@Autowired
    private DataRagConfig dataRagConfig;

	@Autowired
	private DataAdapterRegistry dataAdapterRegistry;
	
	@Autowired
	private BusinessConfigService businessConfigService;
	
	@Autowired
	private AdminService adminService;
	
	@Autowired
	private SchemaPermissionService schemaPermissionService;

	@Autowired
	private ProductionEnvironmentLoginPolicy productionEnvironmentLoginPolicy;

	@Autowired
	private VectorResourceDao vectorResourceDao;
	
	@Autowired
	private VectorResourceService vectorResourceService;

	@Autowired
	private ActionDao actionDao;

	@Autowired
	private MetricViewService metricViewService;

	@Autowired
	private FunctionDao functionDao;

	@Override
	public void importSchema(User user) throws Exception {
		if (!isProductionEnvConfigured()) {
			throw new Exception("Production environment is not configured (PRODUCTION_ENV_URL is empty)");
		}
		String domainId = user.getDomainId();
		
		String tk = null;
		try {
			tk = getProductionEnvTk();
		} catch (Exception e) {
			log.error(e.getMessage(), e);
			throw new Exception("Login to the production environment failed");
		}
		Map<String, String> headers = new HashMap<String, String>();
		headers.put("tk", tk);
		String result = HttpRequestUtil.getProductionEnv(dataRagConfig.getProductionEnvUrl() + "/admin/getSchema", headers);
		JSONObject ret = JSONObject.parseObject(result);
		if (ret.getBoolean("success")) {
			SchemaImportAuthorization authorization = schemaPermissionService.prepareImport(user);
			
			// Write jsonRule and supplement primaryKey at the same time
			JSONObject prettyJsonRule = ret.getJSONObject("data");
			JSONArray prettyClassDefs = prettyJsonRule.getJSONArray("classDefs");
			for (int i = 0; i < prettyClassDefs.size(); i++) {
				JSONObject prettyClassDef = prettyClassDefs.getJSONObject(i);
				JSONArray attrDefs = prettyClassDef.getJSONArray("attrs");
				boolean hasPk = false;
				JSONObject firstAttrDef = null;
				for (int j = 0; j < attrDefs.size(); j++) {
					JSONObject attrDef = attrDefs.getJSONObject(j);
					if (attrDef.getBoolean("enable") == null || attrDef.getBoolean("enable")) {
						if (attrDef.getBoolean("primaryKey") != null && attrDef.getBoolean("primaryKey")) {
							hasPk = true;
						}
						if (firstAttrDef == null) {
							firstAttrDef = attrDef;
						}
					}
				}
				if (!hasPk) {
					if (firstAttrDef != null) {
						firstAttrDef.put("primaryKey", true);
					}
				}
			}
			adminService.setPrettyJSONRule(prettyJsonRule, domainId);
			
			// Create namespace
			Map<String, Object> jsonRule = adminService.getJSONRule(domainId);
			List<Map<String, Object>> classDefs = (List<Map<String, Object>>)jsonRule.get("classDef");
			String namespace = ((String)classDefs.get(0).get("className")).trim();
			if (namespace.startsWith("/")) {
				namespace = namespace.substring(1);
				namespace = namespace.substring(0, namespace.indexOf("/"));
			} else {
				namespace = null;
			}
			BusinessConfig businessConfig = businessConfigService.get(domainId);
			DataAdapter adapter = dataAdapterRegistry.create(businessConfig, jsonRule);
			adapter.truncateNamespace(namespace);
			adapter.dropNamespace(namespace);
			adapter.createNamespace(namespace);
			vectorResourceDao.clearByDomain(domainId);
			// Create class
			for (Map<String, Object> classDef : classDefs) {
				adapter.createClass(namespace == null ? "" : namespace, classDef);
			}
			// Create relationship
			Map<String, Object> relationship_rule = (Map<String, Object>)jsonRule.get("relationship_rule");
			for (String key : relationship_rule.keySet()) {
				adapter.createEdgeType(namespace, key.trim());
			}
			
			schemaPermissionService.grantImport(authorization, classDefs);
		} else {
			throw new Exception("Failed to get class and relationship definitions of the production environment");
		}
	}
	
	private String getProductionEnvTk() throws Exception {
		if (!productionEnvironmentLoginPolicy.shouldLogin(dataRagConfig.getProductionEnvUser())) {
			return "";
		}
		String user = dataRagConfig.getProductionEnvUser();
		String pwd = dataRagConfig.getProductionEnvPwd();
		if (user == null || pwd == null) {
			throw new ServiceException("Invalid username or password!");
		}
		String baseUrl = dataRagConfig.getProductionEnvUrl().trim();
		if (baseUrl.endsWith("/")) {
			baseUrl = baseUrl.substring(0, baseUrl.length() - 1);
		}
		Map<String, String> headers = new HashMap<String, String>();
		headers.put("Content-Type", "application/json;charset=utf-8");
		for (int attempt = 0; attempt < 2; attempt++) {
			String publicKey = fetchProductionPublicKey(baseUrl);
			JSONObject param = new JSONObject();
			param.put("loginCode", ProductionLoginCipher.encrypt(user, publicKey));
			param.put("password", ProductionLoginCipher.encrypt(pwd, publicKey));
			String result = HttpRequestUtil.postProductionEnv(baseUrl + "/sso/doLogin", headers, param);
			JSONObject ret = JSONObject.parseObject(result);
			if (ret != null && Boolean.FALSE.equals(ret.getBoolean("success"))
					&& "AUTH_KEY_EXPIRED".equals(ret.getString("data")) && attempt == 0) {
				continue;
			}
			JSONObject data = ret == null ? null : ret.getJSONObject("data");
			String token = data == null ? null : data.getString("tk");
			if (token == null || token.isBlank()) {
				String message = ret == null ? null : ret.getString("message");
				throw new Exception(message != null && !message.isBlank()
						? "Production environment login failed: " + message
						: "Production environment login failed");
			}
			return token;
		}
		throw new Exception("Production environment login failed after refreshing public key");
	}

	private String fetchProductionPublicKey(String baseUrl) throws Exception {
		String result = HttpRequestUtil.getProductionEnv(baseUrl + "/sso/publicKey", Map.of());
		JSONObject ret = JSONObject.parseObject(result);
		JSONObject data = ret == null ? null : ret.getJSONObject("data");
		String publicKey = data == null ? null : data.getString("publicKey");
		if (publicKey == null || publicKey.isBlank()) {
			throw new Exception("Failed to fetch login public key from production environment");
		}
		return publicKey;
	}
	

	@Override
	public boolean isProductionEnvConfigured() {
		String url = dataRagConfig.getProductionEnvUrl();
		return url != null && !url.trim().isEmpty();
	}

	@Override
	public JSONObject syncAssetsToProduction(List<String> actionIds, List<String> metricViewIds, boolean dryRun) throws Exception {
		if (!isProductionEnvConfigured()) {
			throw new Exception("Production environment is not configured (PRODUCTION_ENV_URL is empty)");
		}
		JSONArray actions = new JSONArray();
		JSONArray missingExplanations = new JSONArray();
		for (String id : actionIds) {
			Object[] row = actionDao.queryById(id);
			if (row == null) {
				throw new Exception("Action not found: " + id);
			}
			Action action = (Action) row[0];
			action.setFunction(functionDao.queryById((String) row[1]));
			boolean ready = ActionCodeExplanationValidator.ready(action);
			if (!ready) {
				missingExplanations.add(id);
			}
			actions.add(action);
		}
		JSONArray metricViews = new JSONArray();
		for (String id : metricViewIds) {
            MetricView metricView = metricViewService.queryById(id, SystemUtils.getCurUser().getDomainId());
            if (metricView == null) throw new IllegalArgumentException("MetricView not found: " + id);
			metricViews.add(metricView);
		}
		JSONObject ret = new JSONObject();
		ret.put("success", true);
		if (dryRun) {
			ret.put("dryRun", true);
			ret.put("actions", summarizeAssets(actions));
			ret.put("metricViews", summarizeAssets(metricViews));
			ret.put("missingExplanations", missingExplanations);
			return ret;
		}
		if (!missingExplanations.isEmpty()) {
			throw new Exception("Actions missing a current code explanation: " + missingExplanations.toJSONString() + "; run action re-explain before syncing");
		}
		String baseUrl = dataRagConfig.getProductionEnvUrl().trim();
		if (baseUrl.endsWith("/")) {
			baseUrl = baseUrl.substring(0, baseUrl.length() - 1);
		}
		Map<String, String> headers = new HashMap<String, String>();
		headers.put("tk", getProductionEnvTk());
		if (!actions.isEmpty()) {
			byte[] zip = ZipBundleUtil.zip("actions.json", JSON.toJSONString(actions, Feature.WriteMapNullValue).getBytes(StandardCharsets.UTF_8));
			String response = HttpRequestUtil.postProductionEnvMultipart(baseUrl + "/action/import", headers, "file", "actions.zip", zip);
			ret.put("actionsResult", JSON.parseObject(response));
		}
		if (!metricViews.isEmpty()) {
			byte[] zip = ZipBundleUtil.zip("metricViews.json", JSON.toJSONString(metricViews, Feature.WriteMapNullValue).getBytes(StandardCharsets.UTF_8));
			String response = HttpRequestUtil.postProductionEnvMultipart(baseUrl + "/metricView/import", headers, "file", "metricViews.zip", zip);
			ret.put("metricViewsResult", JSON.parseObject(response));
		}
		return ret;
	}

	private JSONArray summarizeAssets(JSONArray assets) {
		JSONArray list = new JSONArray();
		for (int i = 0; i < assets.size(); i++) {
			JSONObject asset = assets.getJSONObject(i);
			JSONObject item = new JSONObject();
			item.put("id", asset.getString("id"));
			item.put("name", asset.getString("name"));
			list.add(item);
		}
		return list;
	}

	@Override
	public void importTestData(InputStream is, String domainId) throws Exception {
		Path tempDir = Files.createTempDirectory("ontomato-testdata-");
		try {
			unzipToDir(is, tempDir);

			Path dataJsonPath = tempDir.resolve("data.json");
			if (!Files.exists(dataJsonPath)) {
				throw new Exception("data.json is not found in the uploaded zip");
			}
			JSONObject data = JSONObject.parseObject(new String(Files.readAllBytes(dataJsonPath), StandardCharsets.UTF_8));
			JSONArray objDatas = data.getJSONArray("objDatas");
			JSONArray relDatas = data.getJSONArray("relDatas");

			// Check object data
			Map<String, Object> jsonRule = adminService.getJSONRule(domainId);
			List<Map<String, Object>> classDefs = (List<Map<String, Object>>)jsonRule.get("classDef");
			Map<String, Map<String, Object>> classDefMap = new HashMap<String, Map<String, Object>>();
			for (Map<String, Object> classDef : classDefs) {
				classDefMap.put((String)classDef.get("className"), classDef);
			}
			Map<String, Set<String>> classIdsMap = new HashMap<String, Set<String>>();
			for (int i = 0; i < objDatas.size(); i++) {
				JSONObject objData = objDatas.getJSONObject(i);
				String className = objData.getString("className");
				Map<String, Object> classDef = classDefMap.get(className);
				if (classDef != null) {
					Set<String> attrNameSet = new HashSet<String>();
					Set<String> vectorAttrs = new HashSet<String>();
					String pk = "id";
					List<Map<String, Object>> attrDefs = (List<Map<String, Object>>)classDef.get("attrs");
					for (Map<String, Object> attrDef : attrDefs) {
						if (attrDef.get("enable") == null || (Boolean)attrDef.get("enable")) {
							String attrName = (String)attrDef.get("name");
							attrNameSet.add(attrName);
							if ("vector".equals(attrDef.get("type"))) {
								vectorAttrs.add(attrName);
							}
							if (attrDef.get("primaryKey") != null && (Boolean)attrDef.get("primaryKey")) {
								pk = attrName;
							}
						}
					}
					Set<String> ids = new HashSet<String>();
					JSONArray rows = objData.getJSONArray("rows");
					for (int j = 0; j < rows.size(); j++) {
						JSONObject row = rows.getJSONObject(j);
						for (String key : row.keySet()) {
							if (!attrNameSet.contains(key)) {
								throw new Exception("The row of Class[" + className + "] has a property[" + key + "], but that property does not belong to Class[" + className + "].");
							}
							if (vectorAttrs.contains(key)) {
								Object val = row.get(key);
								if (val != null && !(val instanceof String s && s.trim().isEmpty())) {
									validateVectorValue(val, tempDir, className, key);
								}
							}
						}
						if (row.get(pk) != null && !"".equals(row.getString(pk).trim())) {
							String id = row.getString(pk);
							for (String cn : classIdsMap.keySet()) {
								if (classIdsMap.get(cn).contains(id)) {
									throw new Exception("Property[" + pk + "]: " + id + ", is duplicated.");
								}
							}
							if (ids.contains(id)) {
								throw new Exception("Property[" + pk + "]: " + id + ", is duplicated.");
							}
							ids.add(id);
						} else {
							throw new Exception("The row of Class[" + className + "] has not primary key property[" + pk + "], or the value of primary key property[" + pk + "] is null or empty string.");
						}
					}
					classIdsMap.put(className, ids);
				} else {
					throw new Exception("Class[" + className + "] is not exist.");
				}
			}

			// Check relationship data
			JSONArray newRelDatas = new JSONArray();
			Map<String, Object> relationship_rule = (Map<String, Object>)jsonRule.get("relationship_rule");
			for (int i = 0; i < relDatas.size(); i++) {
				JSONObject relData = relDatas.getJSONObject(i);
				String relationName = relData.getString("relationName");
				String sourceObjId = relData.getString("sourceObjId");
				String targetObjId = relData.getString("targetObjId");

				if (relationship_rule.get(relationName) != null) {
					Map<String, String> relationDef = (Map<String, String>)relationship_rule.get(relationName);
					String fromClass = relationDef.get("fromclass");
					String toClass = relationDef.get("toclass");
					Set<String> fromIds = classIdsMap.get(fromClass);
					if (fromIds == null || !fromIds.contains(sourceObjId)) {
						throw new Exception("The relation data: {relationName:" + relationName + ", sourceObjId: " + sourceObjId + ", targetObjId: " + targetObjId + "}, sourceObjId[" + sourceObjId + "] is not in Class[" + fromClass + "].");
					}
					Set<String> toIds = classIdsMap.get(toClass);
					if (toIds == null || !toIds.contains(targetObjId)) {
						throw new Exception("The relation data: {relationName:" + relationName + ", sourceObjId: " + sourceObjId + ", targetObjId: " + targetObjId + "}, targetObjId[" + targetObjId + "] is not in Class[" + toClass + "].");
					}
					JSONObject newRelData = new JSONObject();
					newRelData.put("relationName", relationName);
					newRelData.put("sourceClassName", fromClass);
					newRelData.put("sourceObjId", sourceObjId);
					newRelData.put("targetClassName", toClass);
					newRelData.put("targetObjId", targetObjId);
					newRelDatas.add(newRelData);
				} else {
					throw new Exception("Relation[" + relationName + "] is not exist.");
				}
			}
			
			// Import data
			BusinessConfig businessConfig = businessConfigService.get(domainId);
			DataAdapter adapter = dataAdapterRegistry.create(businessConfig, jsonRule);
			for (int i = 0; i < objDatas.size(); i++) {
				JSONObject objData = objDatas.getJSONObject(i);
				String className = objData.getString("className").trim();
				JSONArray objs = objData.getJSONArray("rows");
				Map<String, Object> classDef = classDefMap.get(className);

				// Clear old data
				adapter.deleteObjects(null, classDef, null);
				Set<String> vectorAttrs = new HashSet<String>();
				List<Map<String, Object>> attrDefs = (List<Map<String, Object>>) classDef.get("attrs");
				for (Map<String, Object> attrDef : attrDefs) {
					if ("vector".equals(attrDef.get("type"))) {
						vectorAttrs.add((String) attrDef.get("name"));
						vectorResourceDao.clear(className, (String) attrDef.get("name"), domainId);
					}
				}

				// Strip vector attributes and collect them for later attach
				String pk = DslUtil.getPrimaryKey(classDef);
				List<Map<String, Object>> vectorItems = new ArrayList<Map<String, Object>>();
				if (!vectorAttrs.isEmpty()) {
					for (int j = 0; j < objs.size(); j++) {
						JSONObject row = objs.getJSONObject(j);
						String objectId = row.getString(pk);
						for (String attrName : vectorAttrs) {
							Object val = row.get(attrName);
							if (val != null && !(val instanceof String s && s.trim().isEmpty())) {
								JSONArray arr = (val instanceof JSONArray) ? (JSONArray) val : JSON.parseArray(String.valueOf(val));
								for (int k = 0; k < arr.size(); k++) {
									JSONObject item = arr.getJSONObject(k);
									Map<String, Object> vi = new HashMap<String, Object>();
									vi.put("objectId", objectId);
									vi.put("attrName", attrName);
									vi.put("path", item.getString("path"));
									vi.put("text", item.getString("text"));
									vi.put("name", item.getString("name"));
									vectorItems.add(vi);
								}
							}
							row.remove(attrName);
						}
					}
				}

				// Insert data
				adapter.insertObjects(null, classDef, objs);

				// Attach vector resources
				for (Map<String, Object> vi : vectorItems) {
					String objectId = (String) vi.get("objectId");
					String attrName = (String) vi.get("attrName");
					String path = (String) vi.get("path");
					String text = (String) vi.get("text");
					String name = (String) vi.get("name");
					VectorResource vr = new VectorResource();
					vr.setClassName(className);
					vr.setAttrName(attrName);
					vr.setObjectId(objectId);
					vr.setContent(text);
					vr.setName(VectorResource.normalizeName(name != null ? name : path));
					try (InputStream fis = Files.newInputStream(tempDir.resolve(path))) {
						vectorResourceService.saveAndAttach(vr, fis, extractSuffix(path), domainId);
					}
				}
			}

			for (int i = 0; i < newRelDatas.size(); i++) {
				JSONObject rel = newRelDatas.getJSONObject(i);
				String relationName = rel.getString("relationName");
				String sourceClassName = rel.getString("sourceClassName");
				String sourceObjId = rel.getString("sourceObjId");
				String targetClassName = rel.getString("targetClassName");
				String targetObjId = rel.getString("targetObjId");
				adapter.createEdge(null, relationName, sourceClassName, sourceObjId, targetClassName, targetObjId);
			}
		} finally {
			deleteRecursively(tempDir);
		}
	}

	/** Extract a zip archive into the target directory, guarding against zip-slip paths. */
	private void unzipToDir(InputStream is, Path destDir) throws Exception {
		try (ZipInputStream zis = new ZipInputStream(is)) {
			ZipEntry entry;
			while ((entry = zis.getNextEntry()) != null) {
				if (entry.isDirectory()) {
					zis.closeEntry();
					continue;
				}
				Path target = destDir.resolve(entry.getName()).normalize();
				if (!target.startsWith(destDir)) {
					throw new Exception("Invalid zip entry path: " + entry.getName());
				}
				Files.createDirectories(target.getParent());
				Files.copy(zis, target, StandardCopyOption.REPLACE_EXISTING);
				zis.closeEntry();
			}
		}
	}

	/** Validate a vector attribute value: an array of {path, text}, each path a non-empty file with a valid suffix under the archive's files/ directory and each text non-empty. */
	private void validateVectorValue(Object val, Path tempDir, String className, String attrName) throws Exception {
		JSONArray arr = (val instanceof JSONArray) ? (JSONArray) val : JSON.parseArray(String.valueOf(val));
		if (arr == null) {
			throw new Exception("The row of Class[" + className + "] has a vector property[" + attrName + "] whose value must be an array of {path, text}.");
		}
		for (int k = 0; k < arr.size(); k++) {
			JSONObject item = arr.getJSONObject(k);
			if (item == null) {
				throw new Exception("The vector property[" + attrName + "] of Class[" + className + "] has an invalid entry.");
			}
			String path = item.getString("path");
			if (path == null || path.trim().isEmpty()) {
				throw new Exception("The vector property[" + attrName + "] of Class[" + className + "] has an entry without a path.");
			}
			Path filePath = tempDir.resolve(path).normalize();
			if (!filePath.startsWith(tempDir.resolve("files")) || !Files.isRegularFile(filePath)) {
				throw new Exception("The vector file [" + path + "] of Class[" + className + "] property[" + attrName + "] is not found under files/ in the uploaded zip.");
			}
			if (Files.size(filePath) == 0) {
				throw new Exception("The vector file [" + path + "] of Class[" + className + "] property[" + attrName + "] is empty.");
			}
			if (!VectorResourceDao.isValidSuffix(extractSuffix(path))) {
				throw new Exception("The vector file [" + path + "] of Class[" + className + "] property[" + attrName + "] must have a 1-16 character alphanumeric extension.");
			}
			String text = item.getString("text");
			if (text == null || text.trim().isEmpty()) {
				throw new Exception("The vector file [" + path + "] of Class[" + className + "] property[" + attrName + "] has an empty text.");
			}
		}
	}

	/** File-name extension of a zip path, or null when it has none. */
	private String extractSuffix(String path) {
		String fileName = Path.of(path).getFileName().toString();
		int idx = fileName.lastIndexOf(".");
		return idx >= 0 ? fileName.substring(idx + 1) : null;
	}

	private void deleteRecursively(Path dir) {
		try (Stream<Path> walk = Files.walk(dir)) {
			walk.sorted(Comparator.reverseOrder()).forEach(p -> {
				try {
					Files.delete(p);
				} catch (IOException e) {
					log.warn("Failed to delete temp file: {}", p, e);
				}
			});
		} catch (IOException e) {
			log.warn("Failed to clean up temp dir: {}", dir, e);
		}
	}

	@Override
	public JSONObject executeDslInProductionEnv(JSONObject dsl) throws Exception {
		String tk = null;
		try {
			tk = getProductionEnvTk();
		} catch (Exception e) {
			log.error(e.getMessage(), e);
			throw new Exception("Login to the production environment failed");
		}
		Map<String, String> headers = new HashMap<String, String>();
		headers.put("Content-Type", "application/json;charset=utf-8");
		headers.put("tk", tk);
		String result = HttpRequestUtil.postProductionEnv(dataRagConfig.getProductionEnvUrl() + "/dsl/executeV1", headers, dsl);
		return JSONObject.parseObject(result);
	}

	@Override
	public String queryDistinctAttrValueInProductionEnv(String className, String attrName, String like, int limit)
			throws Exception {
		String tk = null;
		try {
			tk = getProductionEnvTk();
		} catch (Exception e) {
			log.error(e.getMessage(), e);
			throw new Exception("Login to the production environment failed");
		}
		Map<String, String> headers = new HashMap<String, String>();
		headers.put("Content-Type", "application/json;charset=utf-8");
		headers.put("tk", tk);
		JSONObject param = new JSONObject();
		param.put("className", className);
		param.put("attrName", attrName);
		param.put("like", like);
		param.put("limit", limit);
		String result = HttpRequestUtil.postProductionEnv(dataRagConfig.getProductionEnvUrl() + "/admin/queryDistinctAttrValue", headers, param);
		JSONObject ret = JSONObject.parseObject(result);
		if (ret.getBoolean("success")) {
			return ret.getString("data");
		} else {
			throw new Exception("Failed to get");
		}
	}

	@Override
	public String queryBusinessKnowledgeInProductionEnv(String question, Integer max_result) throws Exception {
		String tk = null;
		try {
			tk = getProductionEnvTk();
		} catch (Exception e) {
			log.error(e.getMessage(), e);
			throw new Exception("Login to the production environment failed");
		}
		Map<String, String> headers = new HashMap<String, String>();
		headers.put("Content-Type", "application/json;charset=utf-8");
		headers.put("tk", tk);
		JSONObject param = new JSONObject();
		param.put("question", question);
		if (max_result != null) {
			param.put("max_result", max_result);
		}
		String result = HttpRequestUtil.postProductionEnv(dataRagConfig.getProductionEnvUrl() + "/knowledge/findknowledge", headers, param);
		return result;
	}

}
