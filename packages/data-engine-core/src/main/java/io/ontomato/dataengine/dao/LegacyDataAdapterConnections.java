package io.ontomato.dataengine.dao;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.dataAdapter.ConnectionSecretCodec;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.TreeSet;

/**
 * One-time migration of a saved business config from the per-database property objects
 * (mysqlDataAdapterProperties{mysqlUrl,...} and so on) to dataAdapterConnections keyed by adapter type.
 * Runs on the raw JSON because binding drops unknown legacy fields; BusinessConfigDao writes the result back.
 * Remove once every deployment has been upgraded to this version.
 */
final class LegacyDataAdapterConnections {

	// legacy key, adapter type, legacy field prefix
	private static final String[][] LEGACY = {
			{ "mysqlDataAdapterProperties", "mysql", "mysql" },
			{ "pgsqlDataAdapterProperties", "postgresql", "pgsql" },
			{ "oracleDataAdapterProperties", "oracle", "oracle" },
			{ "sqlServerDataAdapterProperties", "sqlserver", "sqlServer" },
			{ "db2DataAdapterProperties", "db2", "db2" },
			{ "gaussDBDataAdapterProperties", "gaussdb", "gaussDB" },
			{ "duckDBDataAdapterProperties", "duckdb", "duckdb" },
			{ "dmDataAdapterProperties", "dm", "dm" },
	};

	private LegacyDataAdapterConnections() {
	}

	/** Moves legacy properties into dataAdapterConnections and reports differences without overwriting them. */
	static Result migrate(JSONObject stored, ConnectionSecretCodec secrets) {
		boolean changed = false;
		List<String> converted = new ArrayList<>();
		List<BusinessConfigConnectionUpgrade.Conflict> conflicts = new ArrayList<>();
		JSONObject connections = stored.getJSONObject("dataAdapterConnections");
		var preserved = new TreeSet<String>();
		if (connections != null) {
			preserved.addAll(connections.keySet());
		}
		for (String[] legacy : LEGACY) {
			if (!stored.containsKey(legacy[0])) {
				continue;
			}
			JSONObject properties = stored.getJSONObject(legacy[0]);
			stored.remove(legacy[0]);
			changed = true;
			if (properties == null) {
				continue;
			}
			if (connections == null) {
				connections = new JSONObject();
				stored.put("dataAdapterConnections", connections);
			}
			String prefix = legacy[2];
			JSONObject connection = new JSONObject();
			connection.put("url", properties.getString(prefix + "Url"));
			connection.put("user", properties.getString(prefix + "User"));
			connection.put("password", properties.getString(prefix + "Password"));
			String adapter = legacy[1];
			JSONObject current = connections.getJSONObject(adapter);
			if (current == null) {
				connections.put(adapter, connection);
				preserved.remove(adapter);
				converted.add(adapter);
			} else {
				var keys = new TreeSet<>(current.keySet());
				keys.addAll(connection.keySet());
				var differences = keys.stream().filter(key -> !Objects.equals(
						secrets.migrationValue(connection.getString(key)),
						secrets.migrationValue(current.getString(key)))).toList();
				if (!differences.isEmpty()) {
					conflicts.add(new BusinessConfigConnectionUpgrade.Conflict(adapter, differences));
				}
			}
		}
		return new Result(changed, List.copyOf(converted), List.copyOf(preserved), List.copyOf(conflicts));
	}

	record Result(boolean changed, List<String> converted, List<String> preserved,
	              List<BusinessConfigConnectionUpgrade.Conflict> conflicts) {}
}
