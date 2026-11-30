package io.ontomato.dataengine.dataAdapter;

import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.Date;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Timestamp;
import java.sql.Types;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.LocalTime;
import java.time.OffsetDateTime;
import java.time.format.DateTimeFormatter;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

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

@Slf4j
public class DuckDBAdapter extends SandboxDataAdapter {

	private DataAdapterConnection connection;
	private Map<String, Object> jsonRule;

	public DuckDBAdapter(DataAdapterConnection connection, Map<String, Object> jsonRule) {
		this.connection = connection;
		this.jsonRule = jsonRule;
	}

	@Override
	public Connection openConnection() throws SQLException {
		String url = connection.get("url");
		// DuckDB keeps one instance per database file in the JVM. Two threads opening the same
		// file at the same time race in the driver: the loser treats the file as a second,
		// separately attachable database and fails with
		// "Unique file handle conflict: Cannot attach \"<db>\" ...".
		// Serializing the connect step (open only — queries stay parallel) removes the race;
		// once an instance exists, later opens reuse it.
		Object lock = isFileDatabase(url) ? CONNECT_LOCKS.computeIfAbsent(filePath(url), key -> new Object()) : null;
		if (lock == null) {
			return DriverManager.getConnection(url);
		}
		synchronized (lock) {
			return DriverManager.getConnection(url);
		}
	}

	/** One connect lock per database file; a JVM-wide lock would serialize unrelated databases too. */
	private static final Map<String, Object> CONNECT_LOCKS = new ConcurrentHashMap<>();

	/**
	 * A missing database file fails the test without creating anything; the DuckDB
	 * driver would otherwise create an empty database on connect. Queries and writes
	 * keep that behavior and are untouched.
	 */
	@Override
	public JSONObject testConnection() throws Exception {
		String url = connection.get("url");
		if (url == null || url.isBlank()) {
			throw new IllegalStateException("DuckDB database URL is missing");
		}
		if (isFileDatabase(url) && !Files.exists(Path.of(filePath(url)))) {
			throw new IllegalStateException("DuckDB database file does not exist: " + filePath(url));
		}
		return super.testConnection();
	}

	private static final String URL_PREFIX = "jdbc:duckdb:";

	/** In-memory URLs never touch the file system; anything without the prefix is left to the driver. */
	static boolean isFileDatabase(String url) {
		if (!url.startsWith(URL_PREFIX)) {
			return false;
		}
		String rest = url.substring(URL_PREFIX.length());
		return !rest.isEmpty() && !rest.equals(":memory:");
	}

	static String filePath(String url) {
		return url.substring(URL_PREFIX.length());
	}

	@Override
	public String executeDsl(String queryJson, String sessionId, DslExecutionMode mode, List<String> generatedMqls) throws Exception {
		JSONObject dsl = JSONArray.parseArray(queryJson).getJSONObject(0);
		SqlDslChecks.requireSupported(dsl, DuckDBAdapter.class);
		DslRowLimit.Tracker rowLimit = new DslRowLimit.Tracker();
		String sql = toSql(dsl, jsonRule, rowLimit);
		generatedMqls.add(sql);
		JSONArray data = querySql(sql);
		boolean truncated = rowLimit.defaulted() && data.size() > rowLimit.effectiveLimit();
		if (truncated) {
			data.remove(rowLimit.effectiveLimit()); // drop the truncation probe row
		}
		JSONArray answers = new JSONArray();
		JSONObject answer = new JSONObject();
		answer.put("answer", data);
		answer.put("mqls", generatedMqls);
		if (truncated) {
			answer.put(DslRowLimit.TRUNCATED, true);
			answer.put(DslRowLimit.ROW_LIMIT, rowLimit.effectiveLimit());
			answer.put(DslRowLimit.TRUNCATION_HINT, DslRowLimit.truncationHint(rowLimit.effectiveLimit()));
			log.warn("[" + sessionId + "] DSL result truncated at the default row limit of "
					+ rowLimit.effectiveLimit());
		}
		answers.add(answer);
		return JSON.toJSONString(answers, Feature.WriteMapNullValue);
	}

	private String toSql(JSONObject dsl, Map<String, Object> jsonRule, DslRowLimit.Tracker rowLimit) throws Exception {
		try {
			@SuppressWarnings("unchecked")
			List<Map<String, Object>> classDefs = (List<Map<String, Object>>) jsonRule.get("classDef");
			Map<String, Map<String, String>> classAttrTypeMap = new HashMap<>();
			Map<String, Set<String>> classEnableAttrsMap = new HashMap<String, Set<String>>();
			for (Map<String, Object> classDef : classDefs) {
				Map<String, String> attrTypeMap = new HashMap<>();
				Set<String> enableAttrs = new HashSet<String>();
				@SuppressWarnings("unchecked")
				List<Map<String, Object>> attrDefs = (List<Map<String, Object>>) classDef.get("attrs");
				for (Map<String, Object> attrDef : attrDefs) {
					attrTypeMap.put((String) attrDef.get("name"), (String) attrDef.get("type"));
					if (attrDef.get("enable") == null || (Boolean)attrDef.get("enable")) {
						enableAttrs.add((String) attrDef.get("name"));
					}
				}
				classAttrTypeMap.put((String) classDef.get("className"), attrTypeMap);
				classEnableAttrsMap.put((String) classDef.get("className"), enableAttrs);
			}
			@SuppressWarnings("unchecked")
			Map<String, Object> relationship_rule = (Map<String, Object>) jsonRule.get("relationship_rule");

			JSONArray steps = dsl.getJSONObject("answer").getJSONArray("steps");
			JSONObject firstStep = steps.getJSONObject(0);

			JSONArray objects = firstStep.getJSONObject("graph").getJSONArray("patterns").getJSONObject(0)
					.getJSONArray("objects");
			String subSelectWhere = "";
			Map<Integer, String[]> idxMap = new HashMap<>();
			for (int i = 0; i < objects.size(); i++) {
				JSONObject object = objects.getJSONObject(i);
				String className = object.getString("class");
				String alias = object.getString("variable");
				idxMap.put(object.getInteger("idx"), new String[] { className, alias });
				Map<String, String> attrTypeMap = classAttrTypeMap.get(className);
				String objWhere = "";
				if (object.getJSONObject("conditions") != null) {
					JSONObject conditions = object.getJSONObject("conditions");
						if (conditions.getJSONObject("timeseries") != null) {
							throw new DslContractViolationException(
									DslContractViolationException.Code.UNSUPPORTED_CONSTRUCT,
									"conditions.timeseries",
									"the timeseries condition is not implemented by " + getClass().getSimpleName());
						}
					if (conditions.getJSONObject("properties") != null) {
						JSONObject properties = conditions.getJSONObject("properties");
						List<Object[]> queue = new ArrayList<>();
						queue.add(new Object[] { properties, null });
						while (!queue.isEmpty()) {
							Object[] objs = queue.removeFirst();
							JSONObject cond = objs[0] == null ? null : (JSONObject) objs[0];
							String and_or_end = objs[1] == null ? null : (String) objs[1];
							if (cond == null && and_or_end != null) {
								objWhere += and_or_end;
							} else if (cond.getJSONArray("and") != null && cond.getJSONArray("and").size() > 0) {
								objWhere += "(";
								List<Object[]> newQueue = new ArrayList<>();
								JSONArray ands = cond.getJSONArray("and");
								for (int j = 0; j < ands.size(); j++) {
									JSONObject and = ands.getJSONObject(j);
									newQueue.add(new Object[] { and, null });
									if (j < ands.size() - 1) {
										newQueue.add(new Object[] { null, " and " });
									}
								}
								newQueue.add(new Object[] { null, ")" });
								newQueue.addAll(queue);
								queue = newQueue;
							} else if (cond.getJSONArray("or") != null && cond.getJSONArray("or").size() > 0) {
								objWhere += "(";
								List<Object[]> newQueue = new ArrayList<>();
								JSONArray ors = cond.getJSONArray("or");
								for (int j = 0; j < ors.size(); j++) {
									JSONObject or = ors.getJSONObject(j);
									newQueue.add(new Object[] { or, null });
									if (j < ors.size() - 1) {
										newQueue.add(new Object[] { null, " or " });
									}
								}
								newQueue.add(new Object[] { null, ")" });
								newQueue.addAll(queue);
								queue = newQueue;
							} else if (cond.getJSONArray("not") != null && cond.getJSONArray("not").size() > 0) {
								objWhere += "(not (";
								List<Object[]> newQueue = new ArrayList<>();
								newQueue.add(new Object[] { DslGrammarValidator.negated(cond), null });
								newQueue.add(new Object[] { null, "))" });
								newQueue.addAll(queue);
								queue = newQueue;
							} else {
								String attr = cond.getString("field");
								String type = attrTypeMap.get(attr);
								String sqlCond = null;
								if ("=".equals(cond.getString("operator"))
										|| "!=".equals(cond.getString("operator"))) {
									if ("varchar".equals(type) || "text".equals(type)) {
										sqlCond = "\"" + alias + "\"." + attr + " " + cond.getString("operator")
												+ " '" + cond.getString("value").replace("'", "''") + "'";
									} else if ("int".equals(type) || "long".equals(type) || "float".equals(type) || "double".equals(type)) {
										sqlCond = "\"" + alias + "\"." + attr + " " + cond.getString("operator")
												+ " " + cond.get("value");
									} else if ("boolean".equals(type)) {
										sqlCond = "\"" + alias + "\"." + attr + " " + cond.getString("operator")
												+ " " + booleanLiteral(cond.get("value"));
									} else if ("date".equals(type) || "timestamp".equals(type) || "datetime".equals(type)) {
										sqlCond = "\"" + alias + "\"." + attr + " " + cond.getString("operator")
												+ " " + timeLiteral(cond.get("value"));
									}
								} else if ("like".equals(cond.getString("operator")) && LikePattern.escaped(cond)) {
									if ("varchar".equals(type) || "text".equals(type)) {
										String pattern = LikePattern.of(cond, true).sql("").replace("'", "''");
										sqlCond = "\"" + alias + "\"." + attr + " like '" + pattern + "' escape '!'";
									}
								} else if ("like".equals(cond.getString("operator"))
										|| "not like".equals(cond.getString("operator"))) {
									if ("varchar".equals(type) || "text".equals(type)) {
										String value = cond.getString("value").replace("'", "''").trim();
										if (!value.startsWith("%") && !value.endsWith("%")) {
											value = "%" + value + "%";
										}
										sqlCond = "\"" + alias + "\"." + attr + " " + cond.getString("operator")
												+ " '" + value + "'";
									}
								} else if (">".equals(cond.getString("operator"))
										|| ">=".equals(cond.getString("operator"))
										|| "<=".equals(cond.getString("operator"))
										|| "<".equals(cond.getString("operator"))) {
									if ("int".equals(type) || "long".equals(type) || "float".equals(type) || "double".equals(type)) {
										sqlCond = "\"" + alias + "\"." + attr + " " + cond.getString("operator")
												+ " " + cond.get("value");
									} else if ("date".equals(type) || "timestamp".equals(type) || "datetime".equals(type)) {
										sqlCond = "\"" + alias + "\"." + attr + " " + cond.getString("operator")
												+ " " + timeLiteral(cond.get("value"));
									} else if ("varchar".equals(type)) {
										sqlCond = "\"" + alias + "\"." + attr + " " + cond.getString("operator")
												+ " '" + cond.get("value").toString().replace("'", "''") + "'";
									}
								} else if ("between".equals(cond.getString("operator"))) {
									JSONArray value = cond.getJSONArray("value");
									if ("int".equals(type) || "long".equals(type) || "float".equals(type) || "double".equals(type)) {
										sqlCond = "(\"" + alias + "\"." + attr + " >= " + value.get(0)
												+ " and \"" + alias + "\"." + attr + " <= " + value.get(1) + ")";
									} else if ("date".equals(type) || "timestamp".equals(type) || "datetime".equals(type)) {
										sqlCond = "(\"" + alias + "\"." + attr + " >= " + timeLiteral(value.get(0))
												+ " and \"" + alias + "\"." + attr
												+ " <= " + timeLiteral(value.get(1)) + ")";
									} else if ("varchar".equals(type)) {
										sqlCond = "(\"" + alias + "\"." + attr + " >= '" + value.get(0).toString().replace("'", "''")
												+ "' and \"" + alias + "\"." + attr + " <= '" + value.get(1).toString().replace("'", "''") + "')";
									}
								} else if ("in".equals(cond.getString("operator"))) {
									JSONArray value = cond.getJSONArray("value");
									if ("varchar".equals(type) || "text".equals(type)) {
										String in = "";
										for (int j = 0; j < value.size(); j++) {
											in += "'" + value.getString(j).replace("'", "''") + "',";
										}
										in = "(" + in.substring(0, in.length() - 1) + ")";
										sqlCond = "\"" + alias + "\"." + attr + " in " + in;
									} else if ("int".equals(type) || "long".equals(type) || "float".equals(type) || "double".equals(type)) {
										String in = "";
										for (int j = 0; j < value.size(); j++) {
											in += value.get(j) + ",";
										}
										in = "(" + in.substring(0, in.length() - 1) + ")";
										sqlCond = "\"" + alias + "\"." + attr + " in " + in;
									} else if ("boolean".equals(type)) {
										String in = "";
										for (int j = 0; j < value.size(); j++) {
											in += booleanLiteral(value.get(j)) + ",";
										}
										in = "(" + in.substring(0, in.length() - 1) + ")";
										sqlCond = "\"" + alias + "\"." + attr + " in " + in;
									} else if ("date".equals(type) || "timestamp".equals(type) || "datetime".equals(type)) {
										String in = "";
										for (int j = 0; j < value.size(); j++) {
											in += timeLiteral(value.get(j)) + ",";
										}
										in = "(" + in.substring(0, in.length() - 1) + ")";
										sqlCond = "\"" + alias + "\"." + attr + " in " + in;
									}
								} else if ("is".equals(cond.getString("operator"))
										|| "is not".equals(cond.getString("operator"))) {
									sqlCond = "\"" + alias + "\"." + attr + " " + cond.getString("operator") + " null";
								}
								if (sqlCond == null) {
									throw new DslContractViolationException(
											DslContractViolationException.Code.UNSUPPORTED_OPERATOR_FOR_TYPE,
											"conditions.properties",
											"operator '" + cond.getString("operator") + "' on field '" + attr
													+ "' of type '" + type + "' is not supported by "
													+ getClass().getSimpleName());
								}
								objWhere += sqlCond;
							}
						}
					}
					if (conditions.getJSONObject("text") != null) {
						JSONObject text = conditions.getJSONObject("text");
						if (text.getString("query") != null && !"".equals(text.getString("query").trim())) {
							String textWhere = "";
							String query = text.getString("query").trim().replace("'", "''");
							if (!query.startsWith("%") && !query.endsWith("%")) {
								query = "%" + query + "%";
							}
							boolean first = true;
							for (String enableAttr : classEnableAttrsMap.get(className)) {
								String type = attrTypeMap.get(enableAttr);
								if ("varchar".equals(type) || "text".equals(type)) {
									if (!first) {
										textWhere += " or ";
									}
									textWhere += "\"" + alias + "\"." + enableAttr + " like '" + query + "'";
									first = false;
								}
							}
							if (!"".equals(textWhere)) {
								if (!"".equals(objWhere)) {
									objWhere = "(" + objWhere + " and (" + textWhere + "))";
								} else {
									objWhere = "(" + textWhere + ")";
								}
							}
						}
					}
				}
				if (!"".equals(objWhere)) {
					subSelectWhere += objWhere + " and ";
				}
			}
			if (!"".equals(subSelectWhere)) {
				subSelectWhere = subSelectWhere.substring(0, subSelectWhere.length() - 5);
			}

			String subSelectFrom = "";
			JSONArray relationships = firstStep.getJSONObject("graph").getJSONArray("patterns").getJSONObject(0)
					.getJSONArray("relationship");
			// This source joins key columns directly, so exactly one hop is all it can render. A wider range
			// must fail loudly: returning the one-hop answer would look like the requested result.
			KeyFieldGraphContract.requireSupported(relationships, "relationship");
			if (relationships != null && relationships.size() > 0) {
				Set<Integer> inJoinIdxs = new HashSet<>();
				Set<Integer> inJoinRelIndexes = new HashSet<>();
				List<String> innerJoinSqls = new ArrayList<>();
				List<Set<Integer>> innerJoinClassesList = new ArrayList<>();
				while (true) {
					int inJoinRelCount = inJoinRelIndexes.size();
					for (int i = 0; i < relationships.size(); i++) {
						if (!inJoinRelIndexes.contains(i)) {
							JSONObject relationship = relationships.getJSONObject(i);
							Integer fromIdx = relationship.getInteger("from");
							Integer toIdx = relationship.getInteger("to");
							String[] fromClassAlias = idxMap.get(fromIdx);
							String[] toClassAlias = idxMap.get(toIdx);
							String relationshipName = relationship.getJSONArray("type").getString(0).trim();
							OntologyRelation rel = OntologyRelation.of(relationshipName,
									relationship_rule.get(relationshipName),
									"relationship_rule[" + relationshipName + "]");
							if (!rel.usesKeyFields()) {
								throw new DslContractViolationException(
										DslContractViolationException.Code.UNSUPPORTED_CONSTRUCT,
										"relationship[" + relationshipName + "]",
										"relationship [" + relationshipName + "] declares type '" + rel.kind()
												+ "', which this source cannot traverse; it stores edges as key columns");
							}
							if (rel.junction()) {
								String linkTable = junctionTableName(rel);
								String linkAlias = "__l" + i;
								// The DSL may traverse the relationship either way; the junction columns belong to
								// the ontomap's ends, so resolve which alias is which before placing them.
								boolean fromIsOntoFrom = classMatches(fromClassAlias[0], rel.fromClass());
								String ontoFromAlias = fromIsOntoFrom ? fromClassAlias[1] : toClassAlias[1];
								String ontoToAlias = fromIsOntoFrom ? toClassAlias[1] : fromClassAlias[1];
								String ontoFromClassName = fromIsOntoFrom ? fromClassAlias[0] : toClassAlias[0];
								String ontoToClassName = fromIsOntoFrom ? toClassAlias[0] : fromClassAlias[0];
								// Which end the DSL wrote first does not change what the columns mean: fromField
								// is always the column on the ontomap's from-class, linkTableFromField always the
								// junction column holding that class's key.
								String ontoFromField = rel.fromField();
								String ontoToField = rel.toField();
								String ontoFromLink = rel.linkTableFromField();
								String ontoToLink = rel.linkTableToField();
								// Junction attached to the end that is already in the FROM clause.
								String fromJunction = " inner join " + linkTable + " as \"" + linkAlias + "\" on \""
										+ ontoFromAlias + "\"." + ontoFromField + " = \"" + linkAlias + "\"." + ontoFromLink;
								String toJunction = " inner join " + linkTable + " as \"" + linkAlias + "\" on \""
										+ ontoToAlias + "\"." + ontoToField + " = \"" + linkAlias + "\"." + ontoToLink;
								// The other class, joined through the junction.
								String joinTarget = " inner join " + ontoToClassName + " as \"" + ontoToAlias + "\" on \""
										+ linkAlias + "\"." + ontoToLink + " = \"" + ontoToAlias + "\"." + ontoToField;
								String joinSource = " inner join " + ontoFromClassName + " as \"" + ontoFromAlias + "\" on \""
										+ linkAlias + "\"." + ontoFromLink + " = \"" + ontoFromAlias + "\"." + ontoFromField;

								boolean ontoFromInSet = inJoinIdxs.contains(fromIsOntoFrom ? fromIdx : toIdx);
								boolean ontoToInSet = inJoinIdxs.contains(fromIsOntoFrom ? toIdx : fromIdx);

								if (inJoinIdxs.isEmpty()) {
									// A logical one-hop edge is two joins here; the hop count the DSL wrote stays 1.
									innerJoinSqls.add(ontoFromClassName + " as \"" + ontoFromAlias + "\""
											+ fromJunction + joinTarget);
									inJoinIdxs.add(fromIdx);
									inJoinIdxs.add(toIdx);
									innerJoinClassesList.add(new HashSet<>(inJoinIdxs));
									inJoinRelIndexes.add(i);
								} else if (ontoFromInSet && !ontoToInSet) {
									innerJoinSqls.add(fromJunction + joinTarget);
									inJoinIdxs.add(fromIsOntoFrom ? toIdx : fromIdx);
									innerJoinClassesList.add(new HashSet<>(inJoinIdxs));
									inJoinRelIndexes.add(i);
								} else if (!ontoFromInSet && ontoToInSet) {
									innerJoinSqls.add(toJunction + joinSource);
									inJoinIdxs.add(fromIsOntoFrom ? fromIdx : toIdx);
									innerJoinClassesList.add(new HashSet<>(inJoinIdxs));
									inJoinRelIndexes.add(i);
								} else if (ontoFromInSet && ontoToInSet) {
									// Both ends are already joined: require a junction row between them without
									// introducing either class a second time.
									Integer groupIndex = null;
									for (int j = 0; j < innerJoinClassesList.size(); j++) {
										Set<Integer> group = innerJoinClassesList.get(j);
										if (group.contains(fromIdx) && group.contains(toIdx)) {
											groupIndex = j;
											break;
										}
									}
									if (groupIndex == null) {
										groupIndex = 0;
									}
									innerJoinSqls.set(groupIndex, innerJoinSqls.get(groupIndex)
											+ " inner join " + linkTable + " as \"" + linkAlias + "\" on \""
											+ ontoFromAlias + "\"." + ontoFromField + " = \"" + linkAlias + "\"." + ontoFromLink
											+ " and \"" + linkAlias + "\"." + ontoToLink + " = \""
											+ ontoToAlias + "\"." + ontoToField);
									inJoinRelIndexes.add(i);
								}
								continue;
							}
							String fromField = rel.fromField();
							String toField = rel.toField();
							if (inJoinIdxs.isEmpty()) {
								innerJoinSqls.add(fromClassAlias[0] + " as \"" + fromClassAlias[1] + "\""
										+ " inner join " + toClassAlias[0] + " as \"" + toClassAlias[1] + "\""
										+ " on \"" + fromClassAlias[1] + "\"." + fromField
										+ " = \"" + toClassAlias[1] + "\"." + toField);
								inJoinIdxs.add(fromIdx);
								inJoinIdxs.add(toIdx);
								Set<Integer> innerJoinClasses = new HashSet<>(inJoinIdxs);
								innerJoinClassesList.add(innerJoinClasses);
								inJoinRelIndexes.add(i);
							} else if (inJoinIdxs.contains(fromIdx) && !inJoinIdxs.contains(toIdx)) {
								innerJoinSqls.add("inner join " + toClassAlias[0] + " as \"" + toClassAlias[1] + "\""
										+ " on \"" + fromClassAlias[1] + "\"." + fromField
										+ " = \"" + toClassAlias[1] + "\"." + toField);
								inJoinIdxs.add(toIdx);
								Set<Integer> innerJoinClasses = new HashSet<>(inJoinIdxs);
								innerJoinClassesList.add(innerJoinClasses);
								inJoinRelIndexes.add(i);
							} else if (!inJoinIdxs.contains(fromIdx) && inJoinIdxs.contains(toIdx)) {
								innerJoinSqls.add("inner join " + fromClassAlias[0] + " as \"" + fromClassAlias[1] + "\""
										+ " on \"" + fromClassAlias[1] + "\"." + fromField
										+ " = \"" + toClassAlias[1] + "\"." + toField);
								inJoinIdxs.add(fromIdx);
								Set<Integer> innerJoinClasses = new HashSet<>(inJoinIdxs);
								innerJoinClassesList.add(innerJoinClasses);
								inJoinRelIndexes.add(i);
							} else if (inJoinIdxs.contains(fromIdx) && inJoinIdxs.contains(toIdx)) {
								Integer innerJoinSqlIndex = null;
								for (int j = 0; j < innerJoinClassesList.size(); j++) {
									Set<Integer> innerJoinClasses = innerJoinClassesList.get(j);
									if (innerJoinClasses.contains(fromIdx) && innerJoinClasses.contains(toIdx)) {
										innerJoinSqlIndex = j;
										break;
									}
								}
								innerJoinSqls.set(innerJoinSqlIndex,
										innerJoinSqls.get(innerJoinSqlIndex) + " and \""
												+ fromClassAlias[1] + "\"." + fromField
												+ " = \"" + toClassAlias[1] + "\"." + toField);
								inJoinRelIndexes.add(i);
							}
						}
					}
					if (inJoinRelIndexes.size() == relationships.size()
							|| inJoinRelIndexes.size() == inJoinRelCount) {
						break;
					}
				}
				for (String innerJoinSql : innerJoinSqls) {
					subSelectFrom += innerJoinSql + "\n";
				}
			} else {
				subSelectFrom = objects.getJSONObject(0).getString("class") + " as \""
						+ objects.getJSONObject(0).getString("variable") + "\"";
			}

			String subSelectSelect = "";
			JSONArray outputFields = firstStep.getJSONObject("output").getJSONArray("fields");
			boolean hadDistinct = false;
			for (int i = 0; i < outputFields.size(); i++) {
				JSONObject field = outputFields.getJSONObject(i);
				String colSql = "";
				if (field.getString("function") != null && !"".equals(field.getString("function").trim())) {
					colSql = field.getString("function") + "(" + (field.getBoolean("distinct") != null && field.getBoolean("distinct") ? "distinct " : "") + "\"" + field.getString("variable") + "\"." + field.getString("field") + ")";
				} else {
					if (hadDistinct) {
						colSql = "\"" + field.getString("variable") + "\"." + field.getString("field");
					} else {
						if (field.getBoolean("distinct") != null && field.getBoolean("distinct")) {
							colSql = "distinct \"" + field.getString("variable") + "\"." + field.getString("field");
							hadDistinct = true;
						} else {
							colSql = "\"" + field.getString("variable") + "\"." + field.getString("field");
						}
					}
				}
				colSql += " as \"" + field.getString("as") + "\"";
				subSelectSelect += colSql + (i == outputFields.size() - 1 ? "" : ",");
			}

			String subSelectSql = "select \n"
					+ "    " + subSelectSelect + "\n"
					+ "from \n"
					+ "    " + subSelectFrom + "\n"
					+ ("".equals(subSelectWhere) ? "" : "where\n    " + subSelectWhere);

			if (steps.size() == 1) {
				subSelectSql = appendGroupByHaving(firstStep, subSelectSql, null);
				subSelectSql = appendOrderBy(firstStep, subSelectSql);
				subSelectSql = appendLimit(firstStep, subSelectSql, rowLimit);
				return subSelectSql;
			} else {
				JSONObject secondStep = steps.getJSONObject(1);
				String tmpClassAs = secondStep.getJSONObject("graph").getJSONArray("patterns").getJSONObject(0)
						.getJSONArray("objects").getJSONObject(0).getString("variable");
				JSONArray secondOutputFields = secondStep.getJSONObject("output").getJSONArray("fields");
				String select = "";
				hadDistinct = false;
				for (int i = 0; i < secondOutputFields.size(); i++) {
					JSONObject field = secondOutputFields.getJSONObject(i);
					String colSql = "";
					if (field.getString("variable") != null) {
						if (field.getString("function") != null && !"".equals(field.getString("function").trim())) {
							colSql = field.getString("function") + "(" + (field.getBoolean("distinct") != null && field.getBoolean("distinct") ? "distinct " : "") + "\"" + tmpClassAs + "\".\"" + field.getString("field") + "\"" + ")";
						} else {
							if (hadDistinct) {
								colSql = "\"" + tmpClassAs + "\".\"" + field.getString("field") + "\"";
							} else {
								if (field.getBoolean("distinct") != null && field.getBoolean("distinct")) {
									colSql = "distinct \"" + tmpClassAs + "\".\"" + field.getString("field") + "\"";
									hadDistinct = true;
								} else {
									colSql = "\"" + tmpClassAs + "\".\"" + field.getString("field") + "\"";
								}
							}
						}
					} else {
						if (field.getString("function") != null && !"".equals(field.getString("function").trim())) {
							colSql = field.getString("function") + "(" + field.getString("field") + ")";
						} else {
							if (hadDistinct) {
								if (field.getString("field").trim().startsWith("distinct ")) {
									colSql = field.getString("field").substring(field.getString("field").indexOf("distinct ") + 9);
								} else {
									colSql = field.getString("field");
								}
							} else {
								if (field.getBoolean("distinct") != null && field.getBoolean("distinct")) {
									colSql = "distinct " + field.getString("field");
									hadDistinct = true;
								} else {
									colSql = field.getString("field");
									if (field.getString("field").trim().startsWith("distinct ")) {
										hadDistinct = true;
									}
								}
							}
						}
					}
					colSql += " as \"" + field.getString("as") + "\"";
					select += colSql + (i == secondOutputFields.size() - 1 ? "" : ",");
				}
				String sql = "select\n"
						+ "    " + select + "\n"
						+ "from (\n"
						+ subSelectSql + "\n"
						+ ") as \"" + tmpClassAs + "\"";

				sql = appendGroupByHaving(secondStep, sql, tmpClassAs);
				sql = appendOrderBy(secondStep, sql);
				sql = appendLimit(secondStep, sql, rowLimit);
				return sql;
			}
		} catch (DslContractViolationException e) {
			// located + actionable: let it through unchanged
			log.warn(e.getMessage());
			throw e;
		} catch (Exception e) {
			log.error(e.getMessage(), e);
			throw new Exception("Failed to convert DSL to SQL");
		}
	}

	private String appendGroupByHaving(JSONObject step, String sql, String tmpClassAs) {
		if (step.getJSONObject("output").getJSONObject("group_by") == null) {
			return sql;
		}
		JSONObject groupBy = step.getJSONObject("output").getJSONObject("group_by");
		if (groupBy.getJSONArray("fields") != null && groupBy.getJSONArray("fields").size() > 0) {
			sql += "\ngroup by\n    ";
			for (int i = 0; i < groupBy.getJSONArray("fields").size(); i++) {
				JSONObject field = groupBy.getJSONArray("fields").getJSONObject(i);
				if (tmpClassAs != null) {
					sql += "\"" + tmpClassAs + "\".\"" + field.getString("field") + "\"";
				} else {
					sql += "\"" + field.getString("variable") + "\"." + field.getString("field");
				}
				sql += (i == groupBy.getJSONArray("fields").size() - 1 ? "" : ",");
			}
			if (groupBy.getJSONArray("having") != null && groupBy.getJSONArray("having").size() > 0) {
				sql += "\nhaving\n    ";
				for (int i = 0; i < groupBy.getJSONArray("having").size(); i++) {
					JSONObject havingCond = groupBy.getJSONArray("having").getJSONObject(i);
					String ref = tmpClassAs != null
							? "\"" + tmpClassAs + "\".\"" + havingCond.getString("field") + "\""
							: (havingCond.getBoolean("distinct") != null && havingCond.getBoolean("distinct")
									? "distinct "
									: "")
									+ " \"" + havingCond.getString("variable") + "\"."
									+ havingCond.getString("field");
					sql += havingCond.getString("function") + "(" + ref
							+ ") " + havingCond.getString("operator") + " " + havingCond.get("value")
							+ (i == groupBy.getJSONArray("having").size() - 1 ? "" : " and ");
				}
			}
		}
		return sql;
	}

	private String appendOrderBy(JSONObject step, String sql) {
		JSONObject output = step.getJSONObject("output");
		JSONObject orderBy = output.getJSONObject("sort");
		if (orderBy == null) {
			return sql;
		}
		JSONArray fields = output.getJSONArray("fields");
		if (orderBy.getJSONArray("fields") != null && orderBy.getJSONArray("fields").size() > 0) {
			sql += "\norder by\n    ";
			for (int i = 0; i < orderBy.getJSONArray("fields").size(); i++) {
				JSONObject order = orderBy.getJSONArray("fields").getJSONObject(i);
				String variable = order.getString("variable");
				String field = order.getString("field");
				boolean outputAlias = fields.stream().anyMatch(projection -> field.equals(((JSONObject) projection).getString("as")));
				sql += (variable == null || outputAlias ? "" : quoteIdentifier(variable) + ".")
						+ quoteIdentifier(field) + " "
						+ ("desc".equals(order.getString("order")) ? "desc" : "")
						+ (i == orderBy.getJSONArray("fields").size() - 1 ? "" : ",");
			}
		}
		return sql;
	}

	private String appendLimit(JSONObject step, String sql, DslRowLimit.Tracker rowLimit) {
		JSONObject limit = step.getJSONObject("output").getJSONObject("limit");
		if (limit == null) {
			// An omitted limit means "apply the engine default", never an unbounded read. Fetch one
			// extra row so a real truncation is detected without a count(*) pass.
			int cap = DslRowLimit.defaultRowLimit();
			rowLimit.terminalLimit(cap, true);
			return sql + "\nlimit " + (cap + 1);
		}
		Integer offset = limit.getInteger("offset");
		if (offset == null) {
			offset = 0;
		}
		sql += "\nlimit " + limit.getInteger("count") + " offset " + offset;
		rowLimit.terminalLimit(limit.getInteger("count"), false);
		return sql;
	}

	/** A time condition value is passed through verbatim: the source's own time convention is never re-interpreted. */
	private static String timeLiteral(Object value) {
		return "'" + String.valueOf(value).replace("'", "''") + "'";
	}


	@Override
	public String getSampleDataFileName(String sampleDataDirName, String className) {
		return "conf/" + sampleDataDirName + "/" + className + ".json";
	}

	@Override
	public String querySampleDataByClassName(String className, List<String> attrs) {
		try {
			String select = "";
			for (int i = 0; i < attrs.size(); i++) {
				select += attrs.get(i);
				if (i < attrs.size() - 1) {
					select += ", ";
				}
			}
			String sql = "select " + select + " from " + className + " limit 1";
			JSONArray data = querySql(sql);
			if (data.size() > 0) {
				JSONObject datum = data.getJSONObject(0);
				Set<String> keys = datum.keySet();
				for (String key : keys) {
					Object value = datum.get(key);
					if (value != null && value instanceof String) {
						String str = (String) value;
						if (str.length() > 100) {
							datum.put(key, str.substring(0, 100) + "...");
						}
					}
				}
				return datum.toString();
			} else {
				return className + " class has no data";
			}
		} catch (Exception e) {
			log.error(e.getMessage(), e);
			return "Failed to get sample data for class [" + className + "]";
		}
	}

	private JSONArray querySql(String sql) throws Exception {
		Connection conn = null;
		PreparedStatement pst = null;
		ResultSet rs = null;
		try {
			JSONArray rows = new JSONArray();
			conn = openConnection();
			pst = conn.prepareStatement(sql);
			rs = pst.executeQuery();
			ResultSetMetaData meta = rs.getMetaData();
			while (rs.next()) {
				JSONObject row = new JSONObject();
				for (int i = 1; i <= meta.getColumnCount(); i++) {
					String label = meta.getColumnLabel(i);
					if (isTemporalColumn(meta.getColumnType(i))) {
						// Return the source's own text: a tz-aware column keeps its offset and a naive one keeps its wall clock.
						row.put(label, temporalValue(rs, i, meta.getColumnType(i)));
					} else {
						row.put(label, rs.getObject(i));
					}
				}
				rows.add(row);
			}
			return rows;
		} catch (Exception e) {
			throw e;
		} finally {
			if (rs != null) {
				try { rs.close(); } catch (Exception e) { log.error(e.getMessage(), e); }
			}
			if (pst != null) {
				try { pst.close(); } catch (Exception e) { log.error(e.getMessage(), e); }
			}
			if (conn != null) {
				try { conn.close(); } catch (Exception e) { log.error(e.getMessage(), e); }
			}
		}
	}

	@Override
	public void validatePrimaryKeyName(String attrName) throws Exception {
	}

	@Override
	public String sandboxClassName(String sandboxId, String className) {
		if (sandboxTarget != null) return sandboxTarget.classTable(className);
		return sandboxId + className;
	}

	@Override
	public String sandboxObjectId(String sandboxId, String objectId) {
		return objectId;
	}

	@Override
	public void validateClassNameFormat(String className) throws Exception {
	}

    @Override
    public boolean supportsSandbox() { return true; }

	@Override
	public void createNamespace(String namespace) {

	}

	@Override
	public void truncateNamespace(String namespace) {
		try {
			JSONArray current_schemas = querySql("SELECT current_schema() AS current_schema;");
			String current_schema = current_schemas.getJSONObject(0).getString("current_schema");
			JSONArray tableNames = querySql("SELECT table_name FROM information_schema.tables WHERE table_schema = '" + current_schema + "' AND table_type = 'BASE TABLE';");
			for (int i = 0; i < tableNames.size(); i++) {
				String tableName = tableNames.getJSONObject(i).getString("table_name");
				if (namespace == null || tableName.toLowerCase().startsWith(namespace.toLowerCase())) {
					executeSql("delete from " + tableName);
				}
			}
		} catch (Exception e) {
			throw new IllegalStateException("Sandbox structure operation failed", e);
		}
	}

	@Override
	public void dropNamespace(String namespace) {
		try {
			JSONArray current_schemas = querySql("SELECT current_schema() AS current_schema;");
			String current_schema = current_schemas.getJSONObject(0).getString("current_schema");
			JSONArray tableNames = querySql("SELECT table_name FROM information_schema.tables WHERE table_schema = '" + current_schema + "' AND table_type = 'BASE TABLE';");
			for (int i = 0; i < tableNames.size(); i++) {
				String tableName = tableNames.getJSONObject(i).getString("table_name");
				if (namespace == null || tableName.toLowerCase().startsWith(namespace.toLowerCase())) {
					executeSql("drop table " + tableName);
				}
			}
		} catch (Exception e) {
			throw new IllegalStateException("Sandbox structure operation failed", e);
		}
	}

	static String columnType(String type) {
		return switch (type) {
			case "varchar" -> "varchar";
			case "text" -> "varchar";
			case "int" -> "integer";
			case "long" -> "bigint";
			case "float" -> "float";
			case "double" -> "double";
			case "boolean" -> "boolean";
			case "date" -> "date";
			case "timestamp", "datetime" -> "timestamp";
			case "vector" -> "varchar";
			default -> throw new IllegalArgumentException("Unsupported attribute type: " + type);
		};
	}

	@Override
	public void createClass(String namespace, Map<String, Object> classDef) {
		try {
			String fullClassName = (inSandbox(namespace) ? sandboxClassName(namespace, (String) classDef.get("className")) : ((String) classDef.get("className")).trim());
			List<Map<String, Object>> attrs = (List<Map<String, Object>>) classDef.get("attrs");
			List<String> fields = new ArrayList<String>();
			if (attrs != null) {
				for (Map<String, Object> attr : attrs) {
					if (attr.get("enable") == null || (Boolean)attr.get("enable")) {
						String name = (String) attr.get("name");
						fields.add(quoteIdentifier(name) + " " + columnType((String) attr.get("type")));
					}
				}
			}

			StringBuilder sql = new StringBuilder();
			sql.append("create table ").append(writeTable(fullClassName)).append(" ( \n");
			for (int i = 0; i < fields.size(); i++) {
				String field = fields.get(i);
				sql.append(" ").append(field).append(" " + (i == fields.size() - 1 ? "" : ",") + "\n");
			}
			sql.append(" );");
			executeSql(sql.toString());
		} catch (Exception e) {
			throw new IllegalStateException("Cannot create class [" + classDef.get("className") + "]: " + e.getMessage(), e);
		}
	}


	@Override
	public void createEdgeType(String namespace, String edgeName) {
		try {
			Map<String, Object> relationship_rule = (Map<String, Object>) jsonRule.get("relationship_rule");
			OntologyRelation rel = OntologyRelation.of(edgeName, relationship_rule.get(edgeName),
					"relationship_rule[" + edgeName + "]");
			if (!rel.junction()) {
				return;
			}
			String table = writeTable(junctionTable(namespace, rel));
			executeSql("create table if not exists " + table + " (\n"
					+ " " + quoteIdentifier(rel.linkTableFromField()) + " " + joinColumnType(rel.fromClass(), rel.fromField()) + ",\n"
					+ " " + quoteIdentifier(rel.linkTableToField()) + " " + joinColumnType(rel.toClass(), rel.toField()) + "\n"
					+ ");");
		} catch (Exception e) {
			throw new IllegalStateException("Cannot create relationship [" + edgeName + "]: " + e.getMessage(), e);
		}
	}

	/** The SQL type of a class's join column, so a junction column holds the same values its end does. */
	private String joinColumnType(String className, String fieldName) {
		List<Map<String, Object>> classDefs = (List<Map<String, Object>>) jsonRule.get("classDef");
		for (Map<String, Object> classDef : classDefs) {
			if (!className.equals(classDef.get("className"))) {
				continue;
			}
			List<Map<String, Object>> attrs = (List<Map<String, Object>>) classDef.get("attrs");
			if (attrs == null) {
				break;
			}
			for (Map<String, Object> attr : attrs) {
				if (!fieldName.equals(attr.get("name"))) {
					continue;
				}
				return columnType((String) attr.get("type"));
			}
		}
		return "varchar";
	}

	/**
	 * The junction table name as the read path must spell it.
	 *
	 * <p>A sandbox run prefixes every class table with the namespace before the DSL reaches this
	 * adapter, and the junction table has to follow the same rule or the query would read the
	 * production junction. The prefix is recovered from a class definition rather than passed in,
	 * because the read path receives the already-rewritten names and nothing else.</p>
	 */
	private String junctionTableName(OntologyRelation rel) {
		if (sandboxTarget != null) return sandboxTarget.edgeTable(rel.name());
		String prefix = "";
		List<Map<String, Object>> classDefs = (List<Map<String, Object>>) jsonRule.get("classDef");
		if (classDefs != null) {
			for (Map<String, Object> classDef : classDefs) {
				String className = (String) classDef.get("className");
				if (className != null && rel.fromClass() != null && className.endsWith(rel.fromClass())
						&& !className.equals(rel.fromClass())) {
					prefix = className.substring(0, className.length() - rel.fromClass().length());
					break;
				}
			}
		}
		return prefix + rel.linkTable();
	}

	/**
	 * Whether a class name as the DSL carries it names the given ontomap class. A sandbox run rewrites
	 * every class name with the namespace prefix before the DSL reaches this adapter, so the
	 * comparison cannot be plain equality.
	 */
	private boolean classMatches(String dslClassName, String ontoClassName) {
		if (sandboxTarget != null) return dslClassName.equals(sandboxTarget.classTable(ontoClassName));
		if (ontoClassName == null) {
			return false;
		}
		if (ontoClassName.equals(dslClassName)) {
			return true;
		}
		return dslClassName != null && dslClassName.endsWith(ontoClassName);
	}

	/** The junction table's physical name: it follows the same namespace rule as a class's table. */
	private String junctionTable(String namespace, OntologyRelation rel) {
		if (sandboxTarget != null) return sandboxTarget.edgeTable(rel.name());
		return inSandbox(namespace) ? sandboxClassName(namespace, rel.linkTable()) : rel.linkTable();
	}


	@Override
	public void insertObjects(String namespace, Map<String, Object> classDef, JSONArray objs) throws Exception {
		SimpleDateFormat ymd = new SimpleDateFormat("yyyy-MM-dd");
		SimpleDateFormat ymdhms = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss");

		boolean inSandbox = inSandbox(namespace);
		String fullClassName = null;
		if (inSandbox) {
			String className = (String) classDef.get("className");
			fullClassName = sandboxClassName(namespace, className);
		} else {
			fullClassName = (String) classDef.get("className");
		}

		// Field list
		int idIndex = -1;
		List<String> fields = new ArrayList<String>();
		Map<String, String> attrTypeMap = new HashMap<String, String>();
		if (classDef.get("attrs") != null) {
			List<Map<String, Object>> attrDefs = (List<Map<String, Object>>)classDef.get("attrs");
			for (Map<String, Object> attrDef : attrDefs) {
				if (attrDef.get("enable") == null || (Boolean)attrDef.get("enable")) {
					if (attrDef.get("primaryKey") != null && (Boolean)attrDef.get("primaryKey")) {
						idIndex = fields.size();
					}
					fields.add((String)attrDef.get("name"));
					attrTypeMap.put((String)attrDef.get("name"), (String)attrDef.get("type"));
				}
			}
		}

		if (idIndex >= 0) {
			String pk = fields.get(idIndex);

			List<String> sqls = new ArrayList<String>();
			for (int i = 0; i < objs.size(); i++) {
				JSONObject obj = objs.getJSONObject(i);
				if (obj.get(pk) == null || "".equals(obj.getString(pk).trim())) {
					throw new Exception("The insert statement must contain the primary key [" + pk + "] field");
				}

				// Build mql: insert into /aaa/bbb(f1,f2,...) values(?,?,...)
				StringBuilder sql = new StringBuilder();
				sql.append("insert into ").append(writeTable(fullClassName)).append("(");
				sql.append(String.join(",", fields.stream().map(DuckDBAdapter::quoteIdentifier).toList()));
				sql.append(") values(");
				for (int j = 0; j < fields.size(); j++) {
					if (j > 0) {
						sql.append(",");
					}
					String type = attrTypeMap.get(fields.get(j));
					Object value = obj.get(fields.get(j));
					if (value != null) {
						sql.append(toSqlValue(type, value, ymd, ymdhms));
					} else {
						sql.append("null");
					}
				}
				sql.append(")");

				sqls.add(sql.toString());
			}
			try {
				executeSql(sqls);
			} catch (Exception failure) {
				throw new IllegalStateException("Cannot insert class ["
					+ classDef.get("className") + "]: " + failure.getMessage(), failure);
			}
		} else {
			throw new Exception("The insert statement must contain the primary key field");
		}
	}

	private static String quoteIdentifier(String identifier) {
		return "\"" + identifier.replace("\"", "\"\"") + "\"";
	}

	private String writeTable(String identifier) {
		return sandboxTarget == null ? identifier : quoteIdentifier(identifier);
	}

	private boolean inSandbox(String sandboxId) {
		return sandboxId != null && !"".equals(sandboxId.trim());
	}

	@Override
	public void updateObjects(String namespace, Map<String, Object> classDef, JSONObject setValues, JSONObject where)
			throws Exception {
		SimpleDateFormat ymd = new SimpleDateFormat("yyyy-MM-dd");
		SimpleDateFormat ymdhms = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss");

		boolean inSandbox = inSandbox(namespace);
		String fullClassName = null;
		if (inSandbox) {
			String className = (String) classDef.get("className");
			fullClassName = sandboxClassName(namespace, className);
		} else {
			fullClassName = (String) classDef.get("className");
		}

		// Field list
		Map<String, String> attrTypeMap = new HashMap<String, String>();
		String pk = null;
		if (classDef.get("attrs") != null) {
			List<Map<String, Object>> attrDefs = (List<Map<String, Object>>)classDef.get("attrs");
			for (Map<String, Object> attrDef : attrDefs) {
				if (attrDef.get("enable") == null || (Boolean)attrDef.get("enable")) {
					if (attrDef.get("primaryKey") != null && (Boolean)attrDef.get("primaryKey")) {
						pk = (String)attrDef.get("name");
					}
					attrTypeMap.put((String)attrDef.get("name"), (String)attrDef.get("type"));
				}
			}
		}

		String setStr = "";
		for (String key : setValues.keySet()) {
			if (key.equals(pk)) {
				throw new Exception("Updating the primary key [" + pk + "] field is not allowed");
			}
			String type = attrTypeMap.get(key);
			if (type != null) {
				Object value = setValues.get(key);
				setStr += quoteIdentifier(key) + " = ";
				if (value != null) {
					setStr += toSqlValue(type, value, ymd, ymdhms);
				} else {
					setStr += "null";
				}
				setStr += ",";
			} else {
				throw new Exception("Field [" + key + "] does not exist");
			}
		}
		if (setStr.length() > 0) {
			setStr = setStr.substring(0, setStr.length() - 1);
		}
		String sql = "update " + writeTable(fullClassName) + " set " + setStr;
		String whereStr = generateWhere(where, attrTypeMap, ymd, ymdhms);
		if (!"".equals(whereStr.trim())) {
			sql += " where " + whereStr;
		}

		try {
			executeSql(sql);
		} catch (Exception failure) {
			throw new IllegalStateException("Cannot update class ["
				+ classDef.get("className") + "]: " + failure.getMessage(), failure);
		}
	}

	private String generateWhere(JSONObject condition, Map<String, String> attrTypeMap, SimpleDateFormat ymd, SimpleDateFormat ymdhms) throws Exception {
		String whereStr = "";
	    if (condition != null) {
	        whereStr = buildWhere(condition, true, attrTypeMap, ymd, ymdhms);
	    }
	    return whereStr;
	}

	/**
	 * Recursively build the where fragment
	 * @param condition   condition JSON (single-attribute condition or logic condition)
	 * @param topLevel    whether this is the top level (no parentheses at the top level, parentheses for nested logic)
	 */
	private String buildWhere(JSONObject condition, boolean topLevel, Map<String, String> attrTypeMap, SimpleDateFormat ymd, SimpleDateFormat ymdhms) throws Exception {
        if (topLevel) io.ontomato.dataengine.util.WriteWhereValidator.validate(condition, attrTypeMap::containsKey);
	    String operator = condition.getString("operator");
	    if (operator == null) {
	    	operator = "";
	    }

	    // Multi-attribute condition (logic)
	    if (condition.getJSONArray("and") != null && condition.getJSONArray("and").size() > 0 || condition.getJSONArray("or") != null && condition.getJSONArray("or").size() > 0) {
	        String connector;
	        JSONArray list;
	        if (condition.containsKey("and")) {
	            connector = " and ";
	            list = condition.getJSONArray("and");
	        } else if (condition.containsKey("or")) {
	            connector = " or ";
	            list = condition.getJSONArray("or");
	        } else {
	            throw new IllegalArgumentException("Invalid where condition: " + condition);
	        }
	        List<String> parts = new ArrayList<String>();
	        for (int i = 0; i < list.size(); i++) {
	            parts.add(buildWhere(list.getJSONObject(i), false, attrTypeMap, ymd, ymdhms));
	        }
	        String joined = String.join(connector, parts);
	        return topLevel ? joined : "(" + joined + ")";
	    }

	    // Single-attribute condition
	    String field = condition.getString("field");
	    String type = attrTypeMap.get(field);
	    switch (operator) {
	        case "=":
	        case "!=":
	        case ">":
	        case ">=":
	        case "<":
	        case "<=":
	        case "like":
	        	Object value = condition.get("value");
	        	String valueSql = toSqlValue(type, value, ymd, ymdhms);
	            return quoteIdentifier(field) + " " + operator + " " + valueSql;
	        case "between":
	            JSONArray betweenArr = condition.getJSONArray("value");
	            return quoteIdentifier(field) + " between " + toSqlValue(type, betweenArr.get(0), ymd, ymdhms) + " and " + toSqlValue(type, betweenArr.get(1), ymd, ymdhms);
	        case "in":
	        	JSONArray vs = condition.getJSONArray("value");
	        	String inValue = "(";
	        	for (int i = 0; i < vs.size(); i++) {
	        		inValue += toSqlValue(type, vs.get(i), ymd, ymdhms) + (i == vs.size() - 1 ? ")" : ",");
	        	}
	            return quoteIdentifier(field) + " in " + inValue;
	        case "is":
	            return quoteIdentifier(field) + " is null";
	        case "is not":
	            return quoteIdentifier(field) + " is not null";
	        default:
	            throw new IllegalArgumentException("Invalid where condition: " + condition);
	    }
	}

	private static final DateTimeFormatter TEMPORAL_TEXT = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");

	/** A temporal column is a date/time type, returned as its own text rather than re-rendered in the process zone. */
	private static boolean isTemporalColumn(int sqlType) {
		return sqlType == Types.DATE || sqlType == Types.TIME || sqlType == Types.TIMESTAMP
				|| sqlType == Types.TIME_WITH_TIMEZONE || sqlType == Types.TIMESTAMP_WITH_TIMEZONE;
	}

	/**
	 * The source's own text for a temporal column: a naive value keeps its wall clock, a tz-aware value
	 * keeps its offset, and the process zone is never applied. A driver without the typed read falls
	 * back to its own string form.
	 */
	private static Object temporalValue(ResultSet rs, int i, int sqlType) throws SQLException {
		try {
			switch (sqlType) {
				case Types.DATE: {
					LocalDate d = rs.getObject(i, LocalDate.class);
					return d == null ? null : d.toString();
				}
				case Types.TIME: {
					LocalTime t = rs.getObject(i, LocalTime.class);
					return t == null ? null : t.toString();
				}
				case Types.TIMESTAMP: {
					LocalDateTime dt = rs.getObject(i, LocalDateTime.class);
					return dt == null ? null : dt.format(TEMPORAL_TEXT);
				}
				default: {
					OffsetDateTime odt = rs.getObject(i, OffsetDateTime.class);
					return odt == null ? null : odt.toString();
				}
			}
		} catch (SQLException e) {
			return rs.getString(i);
		}
	}

	private static String booleanLiteral(Object value) {
		return ((Boolean) value).toString();
	}

	private String toSqlValue(String type, Object value, SimpleDateFormat ymd, SimpleDateFormat ymdhms) throws Exception {
		String valueSql = "";
		if ("varchar".equals(type) || "text".equals(type) || "vector".equals(type)) {
			String strValue = "vector".equals(type) && value != null && !(value instanceof String)
					? JSON.toJSONString(value) : (String)value;
            valueSql = "'" + strValue.replace("'", "''") + "'";
		} else if ("int".equals(type) || "long".equals(type) || "float".equals(type) || "double".equals(type)) {
			valueSql = value + "";
		} else if ("boolean".equals(type)) {
			valueSql = booleanLiteral(value);
		} else if ("date".equals(type)) {
			try {
				valueSql = "'" + ymd.format(ymd.parse((String)value)) + "'";
			} catch (Exception e) {
				log.error(e.getMessage(), e);
				throw new Exception("Invalid format for a date field, expected yyyy-MM-dd");
			}
		} else if ("timestamp".equals(type) || "datetime".equals(type)) {
			try {
				valueSql = "'" + ymdhms.format(ymdhms.parse((String)value)) + "'";
			} catch (Exception e) {
				log.error(e.getMessage(), e);
				throw new Exception("Invalid format for a timestamp field, expected yyyy-MM-dd HH:mm:ss");
			}
		}
		return valueSql;
	}

	@Override
	public void deleteObjects(String namespace, Map<String, Object> classDef, JSONObject where) throws Exception {
		SimpleDateFormat ymd = new SimpleDateFormat("yyyy-MM-dd");
		SimpleDateFormat ymdhms = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss");

		boolean inSandbox = inSandbox(namespace);
		String fullClassName = null;
		if (inSandbox) {
			String className = (String) classDef.get("className");
			fullClassName = sandboxClassName(namespace, className);
		} else {
			fullClassName = (String) classDef.get("className");
		}

		Map<String, String> attrTypeMap = new HashMap<String, String>();
		if (classDef.get("attrs") != null) {
			List<Map<String, Object>> attrDefs = (List<Map<String, Object>>)classDef.get("attrs");
			for (Map<String, Object> attrDef : attrDefs) {
				if (attrDef.get("enable") == null || (Boolean)attrDef.get("enable")) {
					attrTypeMap.put((String)attrDef.get("name"), (String)attrDef.get("type"));
				}
			}
		}

		String sql = "delete from " + writeTable(fullClassName);
		String whereStr = generateWhere(where, attrTypeMap, ymd, ymdhms);
		if (!"".equals(whereStr.trim())) {
			sql += " where " + whereStr;
		}

		try {
			executeSql(sql);
		} catch (Exception failure) {
			throw new IllegalStateException("Cannot delete class ["
				+ classDef.get("className") + "]: " + failure.getMessage(), failure);
		}
	}

	@Override
	public void createEdge(String namespace, String relationName, String sourceClassName, String sourceObjId,
			String targetClassName, String targetObjId) throws Exception {
		boolean inSandbox = inSandbox(namespace);

		List<Map<String, Object>> classDefs = (List<Map<String, Object>>)jsonRule.get("classDef");
		Map<String, Object> relationship_rule = (Map<String, Object>)jsonRule.get("relationship_rule");
		Map<String, Object> sourceClassDef = null;
		Map<String, Object> targetClassDef = null;
		for (Map<String, Object> classDef : classDefs) {
			if (classDef.get("className").equals(sourceClassName)) {
				sourceClassDef = classDef;
			}
			if (classDef.get("className").equals(targetClassName)) {
				targetClassDef = classDef;
			}
		}
		Map<String, Object> relDef = (Map<String, Object>)relationship_rule.get(relationName);
		OntologyRelation rel = OntologyRelation.of(relationName, relDef,
				"relationship_rule[" + relationName + "]");

		if (sourceClassDef == null || targetClassDef == null || !rel.fromEnd(sourceClassName)
				|| !rel.toClass().equals(targetClassName)) {
			throw new Exception("Object class [" + sourceClassName + "] and object class [" + targetClassName + "] have no relationship definition [" + relationName + "]");
		}
		if (rel.junction()) {
			// One semantic edge is one junction row; the two classes themselves are never touched.
			insertJunctionRow(namespace, rel, sourceObjId, targetObjId);
			return;
		}
		if (!rel.usesKeyFields()) {
			throw new UnsupportedDataAdapterOperationException("duckdb",
					"an edge stored as a graph relationship; relationship [" + relationName + "] declares type '"
							+ rel.kind() + "' but this source stores edges as key columns");
		}

		String sourcePk = DslUtil.getPrimaryKey(sourceClassDef);
		String targetPk = DslUtil.getPrimaryKey(targetClassDef);
		String sourceInnerField = rel.fromField();
		String targetInnerField = rel.toField();

		String sql = null;
		if (sourcePk.equals(sourceInnerField)) {
			if (targetPk.equals(targetInnerField)) {
				// Both join fields are the classes' own primary keys: a 1:1 link where the two rows
				// share one key value. Nothing to write — the connection IS the equal key. Not a gap.
				return;
			} else {
				String fullClassName = null;
				if (inSandbox) {
					String className = (String) targetClassDef.get("className");
					fullClassName = sandboxClassName(namespace, className);
				} else {
					fullClassName = (String) targetClassDef.get("className");
				}
				sql = "update " + writeTable(fullClassName) + " set " + quoteIdentifier(targetInnerField) + " = " + toSqlValue("varchar", sourceObjId, null, null) + " where " + quoteIdentifier(targetPk) + " = " + toSqlValue("varchar", targetObjId, null, null);
			}
		} else {
			if (targetPk.equals(targetInnerField)) {
				String fullClassName = null;
				if (inSandbox) {
					String className = (String) sourceClassDef.get("className");
					fullClassName = sandboxClassName(namespace, className);
				} else {
					fullClassName = (String) sourceClassDef.get("className");
				}
				sql = "update " + writeTable(fullClassName) + " set " + quoteIdentifier(sourceInnerField) + " = " + toSqlValue("varchar", targetObjId, null, null) + " where " + quoteIdentifier(sourcePk) + " = " + toSqlValue("varchar", sourceObjId, null, null);
			} else {
				// Neither end is a primary key: no column can carry this connection, so a junction
				// table is the only realization. Saying so beats silently writing nothing.
				throw new DslContractViolationException(DslContractViolationException.Code.UNSUPPORTED_CONSTRUCT,
						"relationship_rule[" + relationName + "]",
						"relationship [" + relationName + "] joins two non-key fields (" + sourceInnerField + ", "
								+ targetInnerField + "), which needs a junction table; declare it as n:n with a linkTable");
			}
		}

		if (sql != null) {
			executeSql(sql);
		}
	}

	/** Insert one junction row, or leave it alone when this exact pairing is already recorded. */
	private void insertJunctionRow(String namespace, OntologyRelation rel, String sourceObjId, String targetObjId)
			throws Exception {
		String table = writeTable(junctionTable(namespace, rel));
		String sql = "insert into " + table + " (" + quoteIdentifier(rel.linkTableFromField()) + ", " + quoteIdentifier(rel.linkTableToField()) + ")"
				+ " select " + toSqlValue("varchar", sourceObjId, null, null) + ", "
				+ toSqlValue("varchar", targetObjId, null, null)
				+ " where not exists (select 1 from " + table + " where " + quoteIdentifier(rel.linkTableFromField()) + " = "
				+ toSqlValue("varchar", sourceObjId, null, null) + " and " + quoteIdentifier(rel.linkTableToField()) + " = "
				+ toSqlValue("varchar", targetObjId, null, null) + ")";
		executeSql(sql);
	}

	@Override
	public void deleteEdge(String namespace, String relationName, String sourceClassName, String sourceObjId,
			String targetClassName, String targetObjId) throws Exception {
		boolean inSandbox = inSandbox(namespace);

		List<Map<String, Object>> classDefs = (List<Map<String, Object>>)jsonRule.get("classDef");
		Map<String, Object> relationship_rule = (Map<String, Object>)jsonRule.get("relationship_rule");
		Map<String, Object> sourceClassDef = null;
		Map<String, Object> targetClassDef = null;
		for (Map<String, Object> classDef : classDefs) {
			if (classDef.get("className").equals(sourceClassName)) {
				sourceClassDef = classDef;
			}
			if (classDef.get("className").equals(targetClassName)) {
				targetClassDef = classDef;
			}
		}
		Map<String, Object> relDef = (Map<String, Object>)relationship_rule.get(relationName);
		OntologyRelation rel = OntologyRelation.of(relationName, relDef,
				"relationship_rule[" + relationName + "]");

		if (sourceClassDef == null || targetClassDef == null || !rel.fromEnd(sourceClassName)
				|| !rel.toClass().equals(targetClassName)) {
			throw new Exception("Object class [" + sourceClassName + "] and object class [" + targetClassName + "] have no relationship definition [" + relationName + "]");
		}
		if (rel.junction()) {
			// Removing an edge removes that one pairing; the classes keep their rows.
			String table = writeTable(junctionTable(namespace, rel));
			executeSql("delete from " + table + " where " + quoteIdentifier(rel.linkTableFromField()) + " = "
					+ toSqlValue("varchar", sourceObjId, null, null) + " and " + quoteIdentifier(rel.linkTableToField()) + " = "
					+ toSqlValue("varchar", targetObjId, null, null));
			return;
		}
		if (!rel.usesKeyFields()) {
			throw new UnsupportedDataAdapterOperationException("duckdb",
					"an edge stored as a graph relationship; relationship [" + relationName + "] declares type '"
							+ rel.kind() + "' but this source stores edges as key columns");
		}

		String sourcePk = DslUtil.getPrimaryKey(sourceClassDef);
		String targetPk = DslUtil.getPrimaryKey(targetClassDef);
		String sourceInnerField = rel.fromField();
		String targetInnerField = rel.toField();

		String sql = null;
		if (sourcePk.equals(sourceInnerField)) {
			if (targetPk.equals(targetInnerField)) {
				// A 1:1 shared key: the connection is the equal key value, so there is no column to clear.
				return;
			} else {
				String fullClassName = null;
				if (inSandbox) {
					String className = (String) targetClassDef.get("className");
					fullClassName = sandboxClassName(namespace, className);
				} else {
					fullClassName = (String) targetClassDef.get("className");
				}
				sql = "update " + writeTable(fullClassName) + " set " + quoteIdentifier(targetInnerField) + " = null where " + quoteIdentifier(targetPk) + " = " + toSqlValue("varchar", targetObjId, null, null);
			}
		} else {
			if (targetPk.equals(targetInnerField)) {
				String fullClassName = null;
				if (inSandbox) {
					String className = (String) sourceClassDef.get("className");
					fullClassName = sandboxClassName(namespace, className);
				} else {
					fullClassName = (String) sourceClassDef.get("className");
				}
				sql = "update " + writeTable(fullClassName) + " set " + quoteIdentifier(sourceInnerField) + " = null where " + quoteIdentifier(sourcePk) + " = " + toSqlValue("varchar", sourceObjId, null, null);
			} else {
				throw new DslContractViolationException(DslContractViolationException.Code.UNSUPPORTED_CONSTRUCT,
						"relationship_rule[" + relationName + "]",
						"relationship [" + relationName + "] joins two non-key fields (" + sourceInnerField + ", "
								+ targetInnerField + "), which needs a junction table; declare it as n:n with a linkTable");
			}
		}

		if (sql != null) {
			executeSql(sql);
		}
	}

	private void executeSql(String sql) throws Exception {
		List<String> sqls = new ArrayList<String>();
		sqls.add(sql);
		executeSql(sqls);
	}

	private void executeSql(List<String> sqls) throws Exception {
		Connection conn = null;
		Statement st = null;

		try {
			conn = openConnection();
			conn.setAutoCommit(false);
			st = conn.createStatement();
			for (String sql : sqls) {
				st.addBatch(sql);
			}
			st.executeBatch();
			conn.commit();
		} catch (Exception e) {
			if (conn != null) {
				try {
					conn.rollback();
				} catch (Exception e1) {
					log.error(e1.getMessage(), e1);
				}
			}
			throw e;
		} finally {
			if (st != null) {
				try { st.close(); } catch (Exception e) { log.error(e.getMessage(), e); }
			}
			if (conn != null) {
				try { conn.close(); } catch (Exception e) { log.error(e.getMessage(), e); }
			}
		}
	}

	@Override
	public JSONArray queryVectorAttr(Map<String, Object> classDef, String attrName, String objectId) throws Exception {
		String fullClassName = (String) classDef.get("className");
		String pk = DslUtil.getPrimaryKey(classDef);
		String sql = "select " + quoteIdentifier(attrName) + " from " + writeTable(fullClassName) + " where " + quoteIdentifier(pk) + " = '" + objectId.replace("'", "''") + "'";
		JSONArray rows = querySql(sql);
		if (rows == null || rows.isEmpty()) {
			throw new IllegalArgumentException("Object " + objectId + " of class " + fullClassName + " does not exist");
		}
		Object value = rows.getJSONObject(0).get(attrName);
		return DslUtil.parseVectorAttr(value);
	}

	@Override
	public Map<String, Object> query(JSONObject dsl, String sandboxId, String domainId, VectorResourceDao vectorResourceDao, DataRagConfig dataRagConfig, UserDataPermission permission) throws Exception {
		boolean inSandbox = inSandbox(sandboxId);

		JSONArray dsls = new JSONArray();
    	dsls.add(dsl);
    	List<Map<String, Object>> classDefs = (List<Map<String, Object>>)jsonRule.get("classDef");
		String dslStr = DslUtil.normalizeClassNames(JSONArray.toJSONString(dsls, Feature.WriteMapNullValue), classDefs);
		dslStr = DslUtil.setConditionTimeColumnToCorrectFormat(dslStr, dataRagConfig.getDslMightTimeFormats(), classDefs, timeConditionsAsEpochMillis(), timeConditionZone());

		JSONObject dataMap = new JSONObject();
		DslExecutionResult result = null;
		JSONObject data = null;
		if (inSandbox) { // Handle the logic of appending sandboxId to class names in the DSL
			classDefs = sandboxClasses(classDefs);
			var sandboxPermission = sandboxRows(sandboxId, classDefs, permission);
			jsonRule.put("classDef", classDefs);
			for (Map<String, Object> classDef : classDefs) {
				String className = sandboxClassName(sandboxId, (String) classDef.get("className"));
				classDef.put("className", className);
			}
			String sandboxDslStr = rewriteSandboxDsl(dslStr, sandboxId);
			result = HttpRequestUtil.executeDsl(dataRagConfig, this, sandboxDslStr, null, true, jsonRule, vectorResourceDao, sandboxPermission, DslExecutionMode.OPTIMIZED, domainId)[1];
			data = result.data();
		} else {
			result = HttpRequestUtil.executeDsl(dataRagConfig, this, dslStr, null, true, jsonRule, vectorResourceDao, permission, DslExecutionMode.OPTIMIZED, domainId)[1];
			data = result.data();
		}

		dataMap.putAll(data);
		if (result.failed()) {
			dataMap.put("error", ErrorText.queryError(result.failure().cause()));
		}
		return dataMap;
	}



}
