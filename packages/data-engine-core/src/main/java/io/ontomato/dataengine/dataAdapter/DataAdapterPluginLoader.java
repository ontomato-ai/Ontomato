package io.ontomato.dataengine.dataAdapter;

import java.io.BufferedReader;
import java.io.Closeable;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Driver;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.ServiceConfigurationError;
import java.util.ServiceLoader;
import java.util.Set;
import java.util.jar.Attributes;
import java.util.jar.Manifest;
import java.util.stream.Stream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

import lombok.extern.slf4j.Slf4j;

/**
 * Discovers and loads external data adapter plugins from {@code backend_data/adapters/<name>/}.
 *
 * <p>Each immediate subdirectory under the plugins root holds one plugin jar together with its own
 * JDBC driver and private dependencies, and receives its own isolated {@link URLClassLoader}. Every
 * plugin jar is inspected at the ZIP/manifest level before any bytecode is loaded so an incompatible
 * or malformed plugin is reported clearly and skipped without breaking engine startup.</p>
 */
@Slf4j
public final class DataAdapterPluginLoader {

	public record SkippedPlugin(
			String pluginDir,
			String jarName,
			String declaredApiVersion,
			int expectedApiVersion,
			String reason) {
	}

	public record LoadResult(
			List<DataAdapterProvider> providers,
			List<SkippedPlugin> skipped,
			List<URLClassLoader> classLoaders) implements Closeable {

		public static LoadResult empty() {
			return new LoadResult(List.of(), List.of(), List.of());
		}

		@Override
		public void close() {
			for (URLClassLoader loader : classLoaders) {
				closeQuietly(loader);
			}
		}
	}

	private record JarInspection(Path jarPath, String declaredApiVersion, List<String> providerClasses) {
		boolean isPluginJar() {
			return !providerClasses.isEmpty() || declaredApiVersion != null;
		}
	}

	private DataAdapterPluginLoader() {
	}

	public static Path resolvePluginsDir() {
		String configured = System.getProperty(DataAdapterPluginApi.PLUGINS_DIR_PROPERTY);
		if (configured == null || configured.isBlank()) {
			configured = System.getenv(DataAdapterPluginApi.PLUGINS_DIR_ENV);
		}
		if (configured != null && !configured.isBlank()) {
			return Path.of(configured.trim());
		}
		return Path.of(DataAdapterPluginApi.DEFAULT_PLUGINS_DIR);
	}

	public static LoadResult load(Path pluginsDir, Set<String> alreadyInstalledTypes, ClassLoader parentClassLoader) {
		if (pluginsDir == null || !Files.exists(pluginsDir)) {
			return LoadResult.empty();
		}
		if (!Files.isDirectory(pluginsDir)) {
			log.warn("[adapter-plugin] Plugins path is not a directory, skipping external adapters: {}",
					pluginsDir.toAbsolutePath().normalize());
			return LoadResult.empty();
		}

		List<Path> entries;
		try (Stream<Path> stream = Files.list(pluginsDir)) {
			entries = stream.sorted(Comparator.comparing(p -> p.getFileName().toString())).toList();
		} catch (IOException e) {
			log.error("[adapter-plugin] Failed to list plugins directory {}: {}",
					pluginsDir.toAbsolutePath().normalize(), e.getMessage(), e);
			return LoadResult.empty();
		}

		Set<String> claimedTypes = new HashSet<>(alreadyInstalledTypes);
		List<DataAdapterProvider> loadedProviders = new ArrayList<>();
		List<SkippedPlugin> skippedPlugins = new ArrayList<>();
		List<URLClassLoader> activeLoaders = new ArrayList<>();

		for (Path entry : entries) {
			String name = entry.getFileName().toString();
			if (Files.isRegularFile(entry) && isJar(entry)) {
				log.warn("[adapter-plugin] Ignoring top-level jar '{}' in {}; place each adapter plugin and its JDBC driver inside its own subdirectory (e.g. {}/<name>/).",
						name, pluginsDir.toAbsolutePath().normalize(), pluginsDir.getFileName());
				continue;
			}
			if (!Files.isDirectory(entry)) {
				continue;
			}
			loadPluginDirectory(entry, claimedTypes, parentClassLoader, loadedProviders, skippedPlugins, activeLoaders);
		}

		return new LoadResult(
				List.copyOf(loadedProviders),
				List.copyOf(skippedPlugins),
				List.copyOf(activeLoaders));
	}

	private static void loadPluginDirectory(
			Path pluginDir,
			Set<String> claimedTypes,
			ClassLoader parentClassLoader,
			List<DataAdapterProvider> loadedProviders,
			List<SkippedPlugin> skippedPlugins,
			List<URLClassLoader> activeLoaders) {
		String dirName = pluginDir.getFileName().toString();
		List<Path> jars;
		try (Stream<Path> stream = Files.list(pluginDir)) {
			jars = stream.filter(Files::isRegularFile)
					.filter(DataAdapterPluginLoader::isJar)
					.sorted(Comparator.comparing(p -> p.getFileName().toString()))
					.toList();
		} catch (IOException e) {
			String reason = "Failed to scan plugin subdirectory: " + e.getMessage();
			log.error("[adapter-plugin] Skipped plugin directory '{}': {}", dirName, reason, e);
			skippedPlugins.add(new SkippedPlugin(dirName, null, null, DataAdapterPluginApi.VERSION, reason));
			return;
		}

		if (jars.isEmpty()) {
			return;
		}

		List<JarInspection> pluginJars = new ArrayList<>();
		for (Path jar : jars) {
			JarInspection inspection;
			try {
				inspection = inspectJar(jar);
			} catch (IOException e) {
				String reason = "Unreadable jar archive: " + e.getMessage();
				log.error("[adapter-plugin] Skipped plugin directory '{}' (jar '{}'): {}",
						dirName, jar.getFileName(), reason);
				skippedPlugins.add(new SkippedPlugin(
						dirName, jar.getFileName().toString(), null, DataAdapterPluginApi.VERSION, reason));
				return;
			}
			if (inspection.isPluginJar()) {
				pluginJars.add(inspection);
			}
		}

		if (pluginJars.isEmpty()) {
			log.warn("[adapter-plugin] Skipped subdirectory '{}': no jar declares {} service entries.",
					dirName, DataAdapterPluginApi.SERVICE_RESOURCE);
			return;
		}

		// Validate API version of every plugin jar in this directory before creating a ClassLoader.
		List<String> providerClassNames = new ArrayList<>();
		for (JarInspection inspection : pluginJars) {
			String jarName = inspection.jarPath().getFileName().toString();
			String declared = inspection.declaredApiVersion();
			if (declared == null || declared.isBlank()) {
				String reason = "Missing required manifest header " + DataAdapterPluginApi.MANIFEST_HEADER
						+ " (expected API v" + DataAdapterPluginApi.VERSION + ")";
				log.error("[adapter-plugin] Skipped plugin directory '{}' (jar '{}'): {}",
						dirName, jarName, reason);
				skippedPlugins.add(new SkippedPlugin(
						dirName, jarName, null, DataAdapterPluginApi.VERSION, reason));
				return;
			}
			Integer parsedVersion = parsePositiveInt(declared);
			if (parsedVersion == null || parsedVersion != DataAdapterPluginApi.VERSION) {
				String reason = "Incompatible adapter API version: plugin declares "
						+ DataAdapterPluginApi.MANIFEST_HEADER + "=" + declared
						+ ", but this product requires API v" + DataAdapterPluginApi.VERSION;
				log.error("[adapter-plugin] Skipped plugin directory '{}' (jar '{}'): {}",
						dirName, jarName, reason);
				skippedPlugins.add(new SkippedPlugin(
						dirName, jarName, declared, DataAdapterPluginApi.VERSION, reason));
				return;
			}
			if (inspection.providerClasses().isEmpty()) {
				String reason = "Jar declares " + DataAdapterPluginApi.MANIFEST_HEADER
						+ "=" + declared + " but contains no " + DataAdapterPluginApi.SERVICE_RESOURCE + " entries";
				log.error("[adapter-plugin] Skipped plugin directory '{}' (jar '{}'): {}",
						dirName, jarName, reason);
				skippedPlugins.add(new SkippedPlugin(
						dirName, jarName, declared, DataAdapterPluginApi.VERSION, reason));
				return;
			}
			providerClassNames.addAll(inspection.providerClasses());
		}

		URL[] urls = new URL[jars.size()];
		try {
			for (int i = 0; i < jars.size(); i++) {
				urls[i] = jars.get(i).toUri().toURL();
			}
		} catch (IOException e) {
			String reason = "Failed to construct classpath URLs: " + e.getMessage();
			log.error("[adapter-plugin] Skipped plugin directory '{}': {}", dirName, reason, e);
			skippedPlugins.add(new SkippedPlugin(dirName, null, String.valueOf(DataAdapterPluginApi.VERSION),
					DataAdapterPluginApi.VERSION, reason));
			return;
		}

		URLClassLoader pluginClassLoader = new URLClassLoader("adapter-plugin-" + dirName, urls, parentClassLoader);
		Map<String, DataAdapterProvider> dirProviders = new LinkedHashMap<>();
		try {
			initializeBundledJdbcDrivers(dirName, pluginClassLoader);

			for (String className : providerClassNames) {
				Class<?> rawClass = Class.forName(className, true, pluginClassLoader);
				if (rawClass.getClassLoader() != pluginClassLoader) {
					throw new IllegalStateException("Provider class " + className
							+ " was resolved from parent classloader instead of plugin directory '" + dirName + "'");
				}
				if (!DataAdapterProvider.class.isAssignableFrom(rawClass)) {
					throw new IllegalStateException("Class " + className + " does not implement "
							+ DataAdapterProvider.class.getName());
				}
				DataAdapterProvider provider = (DataAdapterProvider) rawClass.getDeclaredConstructor().newInstance();
				String type = provider.type();
				if (type == null || type.isBlank()) {
					throw new IllegalStateException("Provider " + className + " returned blank adapter type");
				}
				if (claimedTypes.contains(type) || dirProviders.containsKey(type)) {
					throw new IllegalStateException("Duplicate data adapter type '" + type
							+ "' conflicts with an already installed adapter");
				}
				dirProviders.put(type, provider);
			}
		} catch (Throwable failure) {
			closeQuietly(pluginClassLoader);
			String reason = failure.getClass().getSimpleName() + ": "
					+ (failure.getMessage() == null ? failure.toString() : failure.getMessage());
			String primaryJar = pluginJars.get(0).jarPath().getFileName().toString();
			log.error("[adapter-plugin] Failed to load plugin directory '{}' (jar '{}'), skipping: {}",
					dirName, primaryJar, reason, failure);
			skippedPlugins.add(new SkippedPlugin(
					dirName, primaryJar, String.valueOf(DataAdapterPluginApi.VERSION),
					DataAdapterPluginApi.VERSION, reason));
			return;
		}

		claimedTypes.addAll(dirProviders.keySet());
		loadedProviders.addAll(dirProviders.values());
		activeLoaders.add(pluginClassLoader);
		log.info("[adapter-plugin] Loaded external adapter plugin '{}' (API v{}, types={}, jars={})",
				dirName, DataAdapterPluginApi.VERSION, dirProviders.keySet(), jars.size());
	}

	/**
	 * Initializes any JDBC {@link Driver} implementations shipped inside the plugin's own directory so
	 * their standard static initializers register with {@link java.sql.DriverManager}. Because the
	 * adapter classes live in the same {@link URLClassLoader}, {@code DriverManager.getConnection(...)}
	 * invoked by the adapter authorizes these drivers naturally without a shim class while isolating
	 * them from other plugins.
	 */
	private static void initializeBundledJdbcDrivers(String dirName, URLClassLoader pluginClassLoader) {
		ServiceLoader<Driver> drivers = ServiceLoader.load(Driver.class, pluginClassLoader);
		var iterator = drivers.stream().iterator();
		while (true) {
			try {
				if (!iterator.hasNext()) {
					break;
				}
				ServiceLoader.Provider<Driver> driverProvider = iterator.next();
				Class<? extends Driver> driverClass = driverProvider.type();
				if (driverClass.getClassLoader() == pluginClassLoader) {
					driverProvider.get();
					log.debug("[adapter-plugin] Initialized JDBC driver {} for plugin '{}'",
							driverClass.getName(), dirName);
				}
			} catch (ServiceConfigurationError | LinkageError | RuntimeException e) {
				log.warn("[adapter-plugin] Ignoring JDBC driver service entry in plugin '{}': {}",
						dirName, e.getMessage());
			}
		}
	}

	private static JarInspection inspectJar(Path jarPath) throws IOException {
		try (ZipFile zip = new ZipFile(jarPath.toFile())) {
			String declaredApi = null;
			ZipEntry manifestEntry = zip.getEntry("META-INF/MANIFEST.MF");
			if (manifestEntry != null) {
				try (var in = zip.getInputStream(manifestEntry)) {
					Manifest manifest = new Manifest(in);
					Attributes attrs = manifest.getMainAttributes();
					if (attrs != null) {
						String value = attrs.getValue(DataAdapterPluginApi.MANIFEST_HEADER);
						if (value != null) {
							declaredApi = value.trim();
						}
					}
				}
			}

			List<String> providerClasses = new ArrayList<>();
			ZipEntry serviceEntry = zip.getEntry(DataAdapterPluginApi.SERVICE_RESOURCE);
			if (serviceEntry != null) {
				try (BufferedReader reader = new BufferedReader(
						new InputStreamReader(zip.getInputStream(serviceEntry), StandardCharsets.UTF_8))) {
					String line;
					while ((line = reader.readLine()) != null) {
						int comment = line.indexOf('#');
						if (comment >= 0) {
							line = line.substring(0, comment);
						}
						String trimmed = line.trim();
						if (!trimmed.isEmpty()) {
							providerClasses.add(trimmed);
						}
					}
				}
			}
			return new JarInspection(jarPath, declaredApi, List.copyOf(providerClasses));
		}
	}

	private static Integer parsePositiveInt(String raw) {
		try {
			int value = Integer.parseInt(raw.trim());
			return value > 0 ? value : null;
		} catch (NumberFormatException e) {
			return null;
		}
	}

	private static boolean isJar(Path path) {
		return path.getFileName().toString().toLowerCase().endsWith(".jar");
	}

	private static void closeQuietly(URLClassLoader loader) {
		try {
			loader.close();
		} catch (IOException e) {
			log.debug("[adapter-plugin] Failed to close plugin classloader: {}", e.getMessage());
		}
	}
}
