package io.ontomato.dataengine.dataAdapter;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.ServiceLoader;
import java.util.stream.Collectors;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

import io.ontomato.dataengine.config.BusinessConfig;
import io.ontomato.dataengine.config.DataRagConfig;
import jakarta.annotation.PreDestroy;

/**
 * The data adapters available to this engine, keyed by type.
 *
 * <p>Both built-in adapters and external adapter plugins are discovered through standard Java SPI
 * ({@code META-INF/services/io.ontomato.dataengine.dataAdapter.DataAdapterProvider}). The built-in
 * {@code multi} coordinator is always registered directly by the engine itself.</p>
 */
@Component
public class DataAdapterRegistry implements AutoCloseable {

	private final Map<String, DataAdapterProvider> providers = new HashMap<>();
	private final DataRagConfig dataRagConfig;
	private final List<DataAdapterPluginLoader.SkippedPlugin> skippedPlugins;
	private final DataAdapterPluginLoader.LoadResult pluginLoadResult;

	@Autowired
	public DataAdapterRegistry(DataRagConfig dataRagConfig) {
		this(dataRagConfig, DataAdapterPluginLoader.resolvePluginsDir());
	}

	/** Creates a registry discovering built-in adapters via SPI and external plugins from {@code pluginsDir}. */
	public DataAdapterRegistry(DataRagConfig dataRagConfig, Path pluginsDir) {
		this.dataRagConfig = dataRagConfig;
		List<DataAdapterProvider> builtIn = new ArrayList<>();
		for (DataAdapterProvider provider : ServiceLoader.load(
				DataAdapterProvider.class, DataAdapterRegistry.class.getClassLoader())) {
			builtIn.add(provider);
		}
		builtIn.add(new MultiDataSourceAdapterProvider(this));
		registerAllStrict(builtIn);

		this.pluginLoadResult = DataAdapterPluginLoader.load(
				pluginsDir, this.providers.keySet(), DataAdapterRegistry.class.getClassLoader());
		for (DataAdapterProvider external : this.pluginLoadResult.providers()) {
			this.providers.putIfAbsent(external.type(), external);
		}
		this.skippedPlugins = this.pluginLoadResult.skipped();
	}

	/** Explicit provider list constructor for unit tests that wire specific adapters directly. */
	public DataAdapterRegistry(List<DataAdapterProvider> providers, DataRagConfig dataRagConfig) {
		this.dataRagConfig = dataRagConfig;
		this.pluginLoadResult = DataAdapterPluginLoader.LoadResult.empty();
		this.skippedPlugins = List.of();
		registerAllStrict(providers);
	}

	private void registerAllStrict(List<DataAdapterProvider> list) {
		for (DataAdapterProvider provider : list) {
			if (this.providers.putIfAbsent(provider.type(), provider) != null) {
				throw new IllegalStateException("Duplicate data adapter type: " + provider.type());
			}
		}
	}

	public DataAdapterProvider provider(String type) {
		DataAdapterProvider provider = providers.get(type);
		if (provider == null) {
			throw new IllegalArgumentException(missingAdapterMessage(type));
		}
		return provider;
	}

	private String missingAdapterMessage(String type) {
		String base = "Data adapter '" + type
				+ "' is not installed, or its plugin API version does not match this product (expected API v"
				+ DataAdapterPluginApi.VERSION + ").";
		if (skippedPlugins.isEmpty()) {
			return base;
		}
		String details = skippedPlugins.stream()
				.map(s -> s.pluginDir() + " (" + s.reason() + ")")
				.collect(Collectors.joining("; "));
		return base + " Skipped plugins at startup: " + details;
	}

	public boolean isInstalled(String type) {
		return providers.containsKey(type);
	}

	/** External plugin directories skipped during startup due to version mismatch or load errors. */
	public List<DataAdapterPluginLoader.SkippedPlugin> skippedPlugins() {
		return skippedPlugins;
	}

	/** The adapter of the business config's current type, with that type's saved connection. */
	public DataAdapter create(BusinessConfig businessConfig, Map<String, Object> jsonRule) {
		String type = businessConfig.getDataAdapter();
		// The provider reads the whole config, so a type that needs more than one connection can build itself;
		// the default implementation falls back to the connection saved under its own type, which keeps the
		// historical single-connection shape: a type never configured has no connection, and only a query
		// actually needs values.
		return provider(type).create(businessConfig, dataRagConfig, jsonRule);
	}

	/** An adapter for a candidate connection, leaving the saved configuration untouched. */
	public DataAdapter createForTest(String type, DataAdapterConnection connection) {
		return provider(type).create(connection, dataRagConfig, null);
	}

	public boolean supportsSandbox(BusinessConfig config) {
		return create(config, null).supportsSandbox();
	}

	public List<DataAdapterProvider> installed() {
		return providers.values().stream().sorted(Comparator.comparing(DataAdapterProvider::label)).toList();
	}

	@Override
	@PreDestroy
	public void close() {
		pluginLoadResult.close();
	}
}
