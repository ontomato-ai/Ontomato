package io.ontomato.dataengine.dataAdapter;

/**
 * Contract version and manifest metadata shared by the data engine and external data adapter plugins.
 *
 * <p>External plugins declare {@value #MANIFEST_HEADER} in {@code META-INF/MANIFEST.MF} and register
 * their {@link DataAdapterProvider} implementations via standard Java SPI
 * ({@code META-INF/services/io.ontomato.dataengine.dataAdapter.DataAdapterProvider}). The engine
 * checks this integer API version before loading any class from a plugin jar, so plugins stay
 * compatible across product releases until a breaking contract change increments {@link #VERSION}.</p>
 */
public final class DataAdapterPluginApi {

	/**
	 * Single source of truth for the data adapter plugin interface version.
	 * Increment whenever a breaking change is made to the public adapter contract surface.
	 */
	public static final int VERSION = 1;

	/** Manifest attribute in a plugin jar declaring the target {@link #VERSION}. */
	public static final String MANIFEST_HEADER = "OntoPlato-Adapter-Api-Version";

	/** Standard Java SPI service entry path for {@link DataAdapterProvider}. */
	public static final String SERVICE_RESOURCE = "META-INF/services/" + DataAdapterProvider.class.getName();

	/** Environment variable overriding the external adapter plugins directory (default: {@code adapters}). */
	public static final String PLUGINS_DIR_ENV = "ONTOMATO_ADAPTER_PLUGINS_DIR";

	/** System property overriding the external adapter plugins directory (takes precedence over env, mainly for tests). */
	public static final String PLUGINS_DIR_PROPERTY = "ontomato.adapters.dir";

	/** Default plugin directory relative to the data-engine working directory ({@code /deploy/adapters}). */
	public static final String DEFAULT_PLUGINS_DIR = "adapters";

	private DataAdapterPluginApi() {
	}
}
