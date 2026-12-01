package io.ontomato.dataengine.dataAdapter;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.jar.Attributes;
import java.util.jar.JarEntry;
import java.util.jar.JarOutputStream;
import java.util.jar.Manifest;
import javax.tools.JavaCompiler;
import javax.tools.ToolProvider;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.config.DataRagConfig;

/**
 * Verifies per-subdirectory external adapter plugin loading, manifest API version gating,
 * per-plugin ClassLoader and JDBC driver isolation, and safe startup degradation.
 */
class DataAdapterPluginLoaderTest {

	@Test
	void loadsMatchingPluginSubdirectoryWithIsolatedJdbcDriver(@TempDir Path tempDir) throws Exception {
		Path pluginsDir = tempDir.resolve("adapters");
		Path alphaDir = pluginsDir.resolve("alpha");
		Path betaDir = pluginsDir.resolve("beta");
		Files.createDirectories(alphaDir);
		Files.createDirectories(betaDir);

		buildFakeJdbcDriverJar(tempDir, alphaDir.resolve("alpha-driver.jar"),
				"com.example.alpha.jdbc", "AlphaDriver", "jdbc:alpha:");
		buildFakeJdbcDriverJar(tempDir, betaDir.resolve("beta-driver.jar"),
				"com.example.beta.jdbc", "BetaDriver", "jdbc:beta:");

		buildPluginJar(tempDir, alphaDir.resolve("alpha-adapter.jar"),
				"com.example.alpha", "AlphaProvider", "alpha", "Alpha DB",
				String.valueOf(DataAdapterPluginApi.VERSION), "jdbc:alpha:");
		buildPluginJar(tempDir, betaDir.resolve("beta-adapter.jar"),
				"com.example.beta", "BetaProvider", "beta", "Beta DB",
				String.valueOf(DataAdapterPluginApi.VERSION), "jdbc:beta:");

		try (DataAdapterRegistry registry = new DataAdapterRegistry(new DataRagConfig(), pluginsDir)) {
			assertTrue(registry.isInstalled("alpha"));
			assertTrue(registry.isInstalled("beta"));
			assertTrue(registry.isInstalled("multi"));
			assertTrue(registry.skippedPlugins().isEmpty(), registry.skippedPlugins().toString());

			DataAdapterProvider alphaProvider = registry.provider("alpha");
			DataAdapterProvider betaProvider = registry.provider("beta");
			assertNotSame(alphaProvider.getClass().getClassLoader(), betaProvider.getClass().getClassLoader());

			// Each plugin connects through standard DriverManager using its own subdirectory driver.
			DataAdapterConnection alphaConn = new DataAdapterConnection();
			alphaConn.put("url", "jdbc:alpha://host/db1");
			alphaConn.put("user", "alice");
			JSONObject alphaReport = registry.createForTest("alpha", alphaConn).testConnection();
			assertEquals("jdbc:alpha://host/db1", alphaReport.getString("url"));
			assertEquals("alice", alphaReport.getString("user"));

			// Alpha's classloader must not see Beta's JDBC driver.
			DataAdapterConnection crossConn = new DataAdapterConnection();
			crossConn.put("url", "jdbc:beta://host/db2");
			assertThrows(Exception.class, () -> registry.createForTest("alpha", crossConn).testConnection());
		}
	}

	@Test
	void skipsIncompatibleAndMalformedPluginsWithoutFailingStartup(@TempDir Path tempDir) throws Exception {
		Path pluginsDir = tempDir.resolve("adapters");
		Path goodDir = pluginsDir.resolve("good");
		Path mismatchDir = pluginsDir.resolve("future");
		Path missingHeaderDir = pluginsDir.resolve("noheader");
		Path brokenDir = pluginsDir.resolve("broken");
		Files.createDirectories(goodDir);
		Files.createDirectories(mismatchDir);
		Files.createDirectories(missingHeaderDir);
		Files.createDirectories(brokenDir);

		// Valid plugin.
		buildFakeJdbcDriverJar(tempDir, goodDir.resolve("good-driver.jar"),
				"com.example.good.jdbc", "GoodDriver", "jdbc:good:");
		buildPluginJar(tempDir, goodDir.resolve("good-adapter.jar"),
				"com.example.good", "GoodProvider", "gooddb", "Good DB",
				String.valueOf(DataAdapterPluginApi.VERSION), "jdbc:good:");

		// Incompatible API version with intentionally corrupt bytecode: must be rejected before any class load.
		writeCorruptPluginJar(mismatchDir.resolve("future-adapter.jar"),
				"com.example.future.FutureProvider", String.valueOf(DataAdapterPluginApi.VERSION + 1));

		// Missing OntoPlato-Adapter-Api-Version header.
		buildPluginJar(tempDir, missingHeaderDir.resolve("noheader-adapter.jar"),
				"com.example.noheader", "NoHeaderProvider", "noheader", "NoHeader DB",
				null, "jdbc:noheader:");

		// Matching header, but SPI references a nonexistent class.
		writeRawPluginJar(brokenDir.resolve("broken-adapter.jar"),
				"com.example.broken.DoesNotExistProvider", String.valueOf(DataAdapterPluginApi.VERSION));

		// Stray top-level jar directly under adapters/ is ignored.
		buildPluginJar(tempDir, pluginsDir.resolve("stray-top-level.jar"),
				"com.example.stray", "StrayProvider", "stray", "Stray DB",
				String.valueOf(DataAdapterPluginApi.VERSION), "jdbc:stray:");

		try (DataAdapterRegistry registry = new DataAdapterRegistry(new DataRagConfig(), pluginsDir)) {
			assertTrue(registry.isInstalled("gooddb"));
			assertFalse(registry.isInstalled("future"));
			assertFalse(registry.isInstalled("noheader"));
			assertFalse(registry.isInstalled("stray"));

			assertEquals(3, registry.skippedPlugins().size(), registry.skippedPlugins().toString());
			assertTrue(registry.skippedPlugins().stream().anyMatch(
					s -> "future".equals(s.pluginDir())
							&& String.valueOf(DataAdapterPluginApi.VERSION + 1).equals(s.declaredApiVersion())
							&& s.reason().contains("Incompatible adapter API version")),
					registry.skippedPlugins().toString());
			assertTrue(registry.skippedPlugins().stream().anyMatch(
					s -> "noheader".equals(s.pluginDir())
							&& s.reason().contains(DataAdapterPluginApi.MANIFEST_HEADER)),
					registry.skippedPlugins().toString());
			assertTrue(registry.skippedPlugins().stream().anyMatch(
					s -> "broken".equals(s.pluginDir())),
					registry.skippedPlugins().toString());

			IllegalArgumentException missing = assertThrows(IllegalArgumentException.class,
					() -> registry.provider("future"));
			assertTrue(missing.getMessage().contains("not installed"), missing.getMessage());
			assertTrue(missing.getMessage().contains("API version"), missing.getMessage());
			assertTrue(missing.getMessage().contains("future"), missing.getMessage());
		}
	}

	@Test
	void skipsDuplicateTypeInExternalPluginWithoutBreakingExistingAdapter(@TempDir Path tempDir) throws Exception {
		Path pluginsDir = tempDir.resolve("adapters");
		Path dupDir = pluginsDir.resolve("dup-multi");
		Files.createDirectories(dupDir);

		buildPluginJar(tempDir, dupDir.resolve("dup-multi.jar"),
				"com.example.dup", "DupMultiProvider", "multi", "Shadow Multi",
				String.valueOf(DataAdapterPluginApi.VERSION), "jdbc:dup:");

		try (DataAdapterRegistry registry = new DataAdapterRegistry(new DataRagConfig(), pluginsDir)) {
			assertTrue(registry.isInstalled("multi"));
			assertEquals("Multi-Source", registry.provider("multi").label());
			assertEquals(1, registry.skippedPlugins().size());
			assertTrue(registry.skippedPlugins().get(0).reason().contains("Duplicate data adapter type"));
		}
	}

	private static void buildPluginJar(
			Path workDir,
			Path jarPath,
			String pkg,
			String providerSimpleName,
			String adapterType,
			String adapterLabel,
			String apiVersionHeader,
			String urlPrefix) throws Exception {
		Path srcDir = workDir.resolve("src-" + providerSimpleName);
		Path outDir = workDir.resolve("out-" + providerSimpleName);
		Path pkgDir = srcDir.resolve(pkg.replace('.', '/'));
		Files.createDirectories(pkgDir);
		Files.createDirectories(outDir);

		String adapterSimpleName = providerSimpleName + "Adapter";
		String source = """
				package %s;

				import com.alibaba.fastjson2.JSONArray;
				import com.alibaba.fastjson2.JSONObject;
				import io.ontomato.dataengine.config.DataRagConfig;
				import io.ontomato.dataengine.dao.VectorResourceDao;
				import io.ontomato.dataengine.dataAdapter.DataAdapter;
				import io.ontomato.dataengine.dataAdapter.DataAdapterConnection;
				import io.ontomato.dataengine.dataAdapter.DataAdapterProvider;
				import io.ontomato.dataengine.dataAdapter.DslExecutionMode;
				import java.sql.Connection;
				import java.sql.DriverManager;
				import java.util.List;
				import java.util.Map;

				public class %s implements DataAdapterProvider {
				    @Override public String type() { return "%s"; }
				    @Override public String label() { return "%s"; }
				    @Override public boolean requiresJoinFields() { return true; }
				    @Override public List<String> connectionFields() { return List.of("url", "user", "password"); }
				    @Override public Map<String, String> connectionExamples() { return Map.of("url", "%s//host/db"); }
				    @Override
				    public DataAdapter create(DataAdapterConnection connection, DataRagConfig dataRagConfig, Map<String, Object> jsonRule) {
				        return new %s(connection);
				    }

				    static class %s implements DataAdapter {
				        private final DataAdapterConnection connection;
				        %s(DataAdapterConnection connection) { this.connection = connection; }
				        @Override public Connection openConnection() throws java.sql.SQLException {
				            return DriverManager.getConnection(connection.get("url"), connection.get("user"), connection.get("password"));
				        }
				        @Override public JSONObject testConnection() throws Exception {
				            try (Connection c = openConnection()) {
				                return JSONObject.of("url", c.getClientInfo("url"), "user", c.getClientInfo("user"));
				            }
				        }
				        @Override public String executeDsl(String queryJson, String sessionId, DslExecutionMode mode, List<String> generatedMqls) { return "{}"; }
				        @Override public String getSampleDataFileName(String sampleDataDirName, String className) { return ""; }
				        @Override public String querySampleDataByClassName(String className, List<String> attrs) { return "[]"; }
				        @Override public void validateClassNameFormat(String className) {}
				        @Override public void validatePrimaryKeyName(String attrName) {}
				        @Override public void createNamespace(String namespace) {}
				        @Override public void truncateNamespace(String namespace) {}
				        @Override public void dropNamespace(String namespace) {}
				        @Override public void createClass(String namespace, Map<String, Object> classDef) {}
				        @Override public void createEdgeType(String namespace, String edgeName) {}
				        @Override public void insertObjects(String namespace, Map<String, Object> classDef, JSONArray objs) {}
				        @Override public void updateObjects(String namespace, Map<String, Object> classDef, JSONObject setValues, JSONObject where) {}
				        @Override public void deleteObjects(String namespace, Map<String, Object> classDef, JSONObject where) {}
				        @Override public void createEdge(String namespace, String relationName, String sourceClassName, String sourceObjId, String targetClassName, String targetObjId) {}
				        @Override public void deleteEdge(String namespace, String relationName, String sourceClassName, String sourceObjId, String targetClassName, String targetObjId) {}
				        @Override public Map<String, Object> query(JSONObject dsl, String sandboxId, String domainId, VectorResourceDao vectorResourceDao, DataRagConfig dataRagConfig) { return Map.of(); }
				        @Override public JSONArray queryVectorAttr(Map<String, Object> classDef, String attrName, String objectId) { return new JSONArray(); }
				        @Override public String sandboxClassName(String namespace, String className) { return className; }
				        @Override public String sandboxObjectId(String namespace, String objectId) { return objectId; }
				    }
				}
				""".formatted(pkg, providerSimpleName, adapterType, adapterLabel, urlPrefix,
				adapterSimpleName, adapterSimpleName, adapterSimpleName);

		Path javaFile = pkgDir.resolve(providerSimpleName + ".java");
		Files.writeString(javaFile, source, StandardCharsets.UTF_8);

		JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
		int rc = compiler.run(null, null, null,
				"-proc:none",
				"-cp", System.getProperty("java.class.path"),
				"-d", outDir.toString(),
				javaFile.toString());
		assertEquals(0, rc, "Compiling fake adapter plugin must succeed");

		Manifest manifest = new Manifest();
		manifest.getMainAttributes().put(Attributes.Name.MANIFEST_VERSION, "1.0");
		if (apiVersionHeader != null) {
			manifest.getMainAttributes().putValue(DataAdapterPluginApi.MANIFEST_HEADER, apiVersionHeader);
		}
		String fqcn = pkg + "." + providerSimpleName;
		try (JarOutputStream jar = new JarOutputStream(Files.newOutputStream(jarPath), manifest)) {
			try (var files = Files.walk(outDir)) {
				for (Path cls : files.filter(Files::isRegularFile).toList()) {
					String entryName = outDir.relativize(cls).toString().replace('\\', '/');
					jar.putNextEntry(new JarEntry(entryName));
					jar.write(Files.readAllBytes(cls));
					jar.closeEntry();
				}
			}
			jar.putNextEntry(new JarEntry(DataAdapterPluginApi.SERVICE_RESOURCE));
			jar.write((fqcn + "\n").getBytes(StandardCharsets.UTF_8));
			jar.closeEntry();
		}
	}

	private static void writeCorruptPluginJar(Path jarPath, String providerFqcn, String apiVersionHeader) throws IOException {
		Manifest manifest = new Manifest();
		manifest.getMainAttributes().put(Attributes.Name.MANIFEST_VERSION, "1.0");
		manifest.getMainAttributes().putValue(DataAdapterPluginApi.MANIFEST_HEADER, apiVersionHeader);
		try (JarOutputStream jar = new JarOutputStream(Files.newOutputStream(jarPath), manifest)) {
			jar.putNextEntry(new JarEntry(providerFqcn.replace('.', '/') + ".class"));
			jar.write("not-valid-bytecode".getBytes(StandardCharsets.UTF_8));
			jar.closeEntry();
			jar.putNextEntry(new JarEntry(DataAdapterPluginApi.SERVICE_RESOURCE));
			jar.write((providerFqcn + "\n").getBytes(StandardCharsets.UTF_8));
			jar.closeEntry();
		}
	}

	private static void writeRawPluginJar(Path jarPath, String providerFqcn, String apiVersionHeader) throws IOException {
		Manifest manifest = new Manifest();
		manifest.getMainAttributes().put(Attributes.Name.MANIFEST_VERSION, "1.0");
		manifest.getMainAttributes().putValue(DataAdapterPluginApi.MANIFEST_HEADER, apiVersionHeader);
		try (JarOutputStream jar = new JarOutputStream(Files.newOutputStream(jarPath), manifest)) {
			jar.putNextEntry(new JarEntry(DataAdapterPluginApi.SERVICE_RESOURCE));
			jar.write((providerFqcn + "\n").getBytes(StandardCharsets.UTF_8));
			jar.closeEntry();
		}
	}

	private static void buildFakeJdbcDriverJar(
			Path workDir, Path jarPath, String pkg, String simpleName, String urlPrefix) throws Exception {
		Path srcDir = workDir.resolve("drv-src-" + simpleName);
		Path outDir = workDir.resolve("drv-out-" + simpleName);
		Path pkgDir = srcDir.resolve(pkg.replace('.', '/'));
		Files.createDirectories(pkgDir);
		Files.createDirectories(outDir);

		String source = """
				package %s;
				import java.lang.reflect.Proxy;
				import java.sql.*;
				import java.util.Properties;
				import java.util.logging.Logger;

				public class %s implements Driver {
				    static {
				        try {
				            DriverManager.registerDriver(new %s());
				        } catch (SQLException e) {
				            throw new ExceptionInInitializerError(e);
				        }
				    }
				    @Override
				    public Connection connect(String url, Properties info) {
				        if (!acceptsURL(url)) return null;
				        return (Connection) Proxy.newProxyInstance(
				                Connection.class.getClassLoader(),
				                new Class<?>[]{Connection.class},
				                (proxy, method, args) -> {
				                    if ("getClientInfo".equals(method.getName()) && args != null && args.length == 1) {
				                        if ("url".equals(args[0])) return url;
				                        if ("user".equals(args[0])) return info == null ? null : info.getProperty("user");
				                    }
				                    if ("close".equals(method.getName())) return null;
				                    if ("isClosed".equals(method.getName())) return false;
				                    return null;
				                });
				    }
				    @Override public boolean acceptsURL(String url) { return url != null && url.startsWith("%s"); }
				    @Override public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) { return new DriverPropertyInfo[0]; }
				    @Override public int getMajorVersion() { return 1; }
				    @Override public int getMinorVersion() { return 0; }
				    @Override public boolean jdbcCompliant() { return false; }
				    @Override public Logger getParentLogger() throws SQLFeatureNotSupportedException { throw new SQLFeatureNotSupportedException(); }
				}
				""".formatted(pkg, simpleName, simpleName, urlPrefix);

		Path javaFile = pkgDir.resolve(simpleName + ".java");
		Files.writeString(javaFile, source, StandardCharsets.UTF_8);

		JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
		int rc = compiler.run(null, null, null, "-proc:none", "-d", outDir.toString(), javaFile.toString());
		assertEquals(0, rc, "Compiling fake JDBC driver must succeed");

		String fqcn = pkg + "." + simpleName;
		String relClass = fqcn.replace('.', '/') + ".class";
		try (JarOutputStream jar = new JarOutputStream(Files.newOutputStream(jarPath))) {
			jar.putNextEntry(new JarEntry(relClass));
			jar.write(Files.readAllBytes(outDir.resolve(relClass)));
			jar.closeEntry();
			jar.putNextEntry(new JarEntry("META-INF/services/java.sql.Driver"));
			jar.write((fqcn + "\n").getBytes(StandardCharsets.UTF_8));
			jar.closeEntry();
		}
	}
}
