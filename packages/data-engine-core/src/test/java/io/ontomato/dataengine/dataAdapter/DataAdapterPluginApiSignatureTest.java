package io.ontomato.dataengine.dataAdapter;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.InputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.lang.reflect.Type;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.stream.Collectors;

import org.junit.jupiter.api.Test;

import io.ontomato.dataengine.config.BusinessConfig;
import io.ontomato.dataengine.config.DataRagConfig;
import io.ontomato.dataengine.dao.VectorResourceDao;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import io.ontomato.dataengine.util.DslUtil;

/**
 * Pins the public Java API surface promised to external data adapter plugins for
 * {@link DataAdapterPluginApi#VERSION}. Any signature drift fails this test so breaking
 * contract changes cannot ship without incrementing {@link DataAdapterPluginApi#VERSION}.
 */
class DataAdapterPluginApiSignatureTest {

	/** Public adapter contract types whose complete public/protected surface is pinned verbatim. */
	private static final List<Class<?>> PINNED_CONTRACT_TYPES = List.of(
			DataAdapterPluginApi.class,
			DataAdapterProvider.class,
			DataAdapter.class,
			DataAdapterConnection.class,
			DataAdapterConnectionField.class,
			DslRowLimit.class,
			DslExecutionMode.class,
			DslGrammarValidator.class,
			SqlDslChecks.class,
			LikePattern.class,
			DslContractViolationException.class,
			UnsupportedDataAdapterOperationException.class,
			SandboxDataAdapter.class,
			SandboxTarget.class,
			SandboxCapability.class,
			JdbcSandboxArtifacts.class,
			KeyFieldGraphContract.class,
			OntologyRelation.class,
			ConfigurationProblem.class);

	/**
	 * Specific methods on shared core classes promised to adapters (allows unrelated core additions
	 * while catching any removal or signature change that would break external adapter plugins).
	 */
	private static final List<String> REQUIRED_CORE_SIGNATURES = List.of(
			"io.ontomato.dataengine.config.BusinessConfig | METHOD | public java.lang.String getDataAdapter()",
			"io.ontomato.dataengine.config.BusinessConfig | METHOD | public java.util.Map<java.lang.String, io.ontomato.dataengine.dataAdapter.DataAdapterConnection> getDataAdapterConnections()",
			"io.ontomato.dataengine.config.DataRagConfig | METHOD | public java.lang.String[] getDslMightTimeFormats()",
			"io.ontomato.dataengine.config.DataRagConfig | METHOD | public java.lang.String getM3TimeConditionZone()",
			"io.ontomato.dataengine.config.DataRagConfig | METHOD | public java.lang.Long getDslCookerTimeout()",
			"io.ontomato.dataengine.util.DslUtil | METHOD | public static java.lang.String getPrimaryKey(java.util.Map<java.lang.String, java.lang.Object>)",
			"io.ontomato.dataengine.util.DslUtil | METHOD | public static com.alibaba.fastjson2.JSONArray parseVectorAttr(java.lang.Object)",
			"io.ontomato.dataengine.util.DslUtil | METHOD | public static java.lang.String setConditionTimeColumnToCorrectFormat(java.lang.String, java.lang.String[], java.util.List<java.util.Map<java.lang.String, java.lang.Object>>, boolean, java.util.TimeZone)");

	@Test
	void adapterContractSurfaceMatchesPinnedBaselineForCurrentApiVersion() throws Exception {
		String resourceName = "adapter-plugin-api-v" + DataAdapterPluginApi.VERSION + ".signatures.txt";
		List<String> expected;
		try (InputStream in = getClass().getResourceAsStream(resourceName)) {
			assertNotNull(in, "Missing signature baseline resource " + resourceName
					+ " for DataAdapterPluginApi.VERSION=" + DataAdapterPluginApi.VERSION);
			expected = new String(in.readAllBytes(), StandardCharsets.UTF_8).lines()
					.map(String::trim)
					.filter(line -> !line.isEmpty() && !line.startsWith("#"))
					.toList();
		}

		List<String> actual = collectSignatures(PINNED_CONTRACT_TYPES);
		if (!expected.equals(actual)) {
			Set<String> expectedSet = new LinkedHashSet<>(expected);
			Set<String> actualSet = new LinkedHashSet<>(actual);
			List<String> removed = expected.stream().filter(s -> !actualSet.contains(s)).toList();
			List<String> added = actual.stream().filter(s -> !expectedSet.contains(s)).toList();
			StringBuilder diff = new StringBuilder();
			diff.append("Public data adapter plugin contract changed for API v")
					.append(DataAdapterPluginApi.VERSION)
					.append(". Increment DataAdapterPluginApi.VERSION if breaking, then update ")
					.append(resourceName).append(":\n");
			if (!removed.isEmpty()) {
				diff.append("Removed or modified signatures (").append(removed.size()).append("):\n");
				removed.forEach(line -> diff.append("  - ").append(line).append('\n'));
			}
			if (!added.isEmpty()) {
				diff.append("Added signatures (").append(added.size()).append("):\n");
				added.forEach(line -> diff.append("  + ").append(line).append('\n'));
			}
			assertEquals(expected, actual, diff.toString());
		}
	}

	@Test
	void coreReferencedClassesRetainPromisedAdapterSignatures() {
		List<Class<?>> coreClasses = List.of(
				BusinessConfig.class,
				DataRagConfig.class,
				VectorResourceDao.class,
				UserDataPermission.class,
				DslUtil.class);
		Set<String> actual = new LinkedHashSet<>(collectSignatures(coreClasses));
		for (String required : REQUIRED_CORE_SIGNATURES) {
			assertTrue(actual.contains(required),
					"Promised core method used by data adapter plugins is missing or changed; "
							+ "increment DataAdapterPluginApi.VERSION if breaking: " + required);
		}
	}

	static List<String> collectSignatures(List<Class<?>> classes) {
		List<String> out = new ArrayList<>();
		for (Class<?> cls : classes) {
			dumpClass(cls, out);
		}
		Collections.sort(out);
		return out;
	}

	private static void dumpClass(Class<?> cls, List<String> out) {
		for (Field field : cls.getDeclaredFields()) {
			if (field.isSynthetic()) {
				continue;
			}
			int mods = field.getModifiers();
			if (Modifier.isPublic(mods) || Modifier.isProtected(mods)) {
				out.add(cls.getName() + " | FIELD | " + Modifier.toString(mods) + " "
						+ field.getGenericType().getTypeName() + " " + field.getName());
			}
		}
		for (Constructor<?> ctor : cls.getDeclaredConstructors()) {
			if (ctor.isSynthetic()) {
				continue;
			}
			int mods = ctor.getModifiers();
			if (Modifier.isPublic(mods) || Modifier.isProtected(mods)) {
				String params = Arrays.stream(ctor.getGenericParameterTypes())
						.map(Type::getTypeName)
						.collect(Collectors.joining(", "));
				String throwsClause = formatThrows(ctor.getGenericExceptionTypes());
				out.add(cls.getName() + " | CTOR | " + Modifier.toString(mods) + " (" + params + ")" + throwsClause);
			}
		}
		for (Method method : cls.getDeclaredMethods()) {
			if (method.isSynthetic() || method.isBridge()) {
				continue;
			}
			int mods = method.getModifiers();
			if (Modifier.isPublic(mods) || Modifier.isProtected(mods)) {
				String params = Arrays.stream(method.getGenericParameterTypes())
						.map(Type::getTypeName)
						.collect(Collectors.joining(", "));
				String throwsClause = formatThrows(method.getGenericExceptionTypes());
				out.add(cls.getName() + " | METHOD | " + Modifier.toString(mods) + " "
						+ method.getGenericReturnType().getTypeName() + " " + method.getName()
						+ "(" + params + ")" + throwsClause);
			}
		}
		for (Class<?> nested : cls.getDeclaredClasses()) {
			if (nested.isSynthetic()) {
				continue;
			}
			int mods = nested.getModifiers();
			if (Modifier.isPublic(mods) || Modifier.isProtected(mods)) {
				dumpClass(nested, out);
			}
		}
	}

	private static String formatThrows(Type[] exceptions) {
		if (exceptions.length == 0) {
			return "";
		}
		return " throws " + Arrays.stream(exceptions)
				.map(Type::getTypeName)
				.sorted()
				.collect(Collectors.joining(", "));
	}
}
