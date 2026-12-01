package io.ontomato.dataengine.dataAdapter;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;

import io.ontomato.dataengine.config.BusinessConfig;
import io.ontomato.dataengine.config.DataRagConfig;

class DataAdapterRegistryTest {

	private static final List<String> SQL_FIELDS = List.of("url", "user", "password");

	@Test
	void multiSourceProviderStartsWithoutCircularReferences() {
		try (AnnotationConfigApplicationContext context = new AnnotationConfigApplicationContext()) {
			context.getDefaultListableBeanFactory().setAllowCircularReferences(false);
			context.registerBean(DataRagConfig.class, DataRagConfig::new);
			context.register(DataAdapterRegistry.class);
			context.refresh();

			DataAdapterRegistry registry = context.getBean(DataAdapterRegistry.class);
			DataAdapterProvider provider = registry.provider("multi");
			assertTrue(provider instanceof MultiDataSourceAdapterProvider, provider.getClass().getName());
			MultiDataSourceAdapterProvider multi = (MultiDataSourceAdapterProvider) provider;
			assertSame(multi, multi.registry.provider("multi"));
		}
	}

	@Test
	void aDuplicateTypeFailsStartup() {
		IllegalStateException failure = assertThrows(IllegalStateException.class, () -> new DataAdapterRegistry(List.of(
				new FakeDataAdapterProvider("postgresql", "PostgreSQL", SQL_FIELDS),
				new FakeDataAdapterProvider("postgresql", "Other", SQL_FIELDS)), new DataRagConfig()));
		assertTrue(failure.getMessage().contains("postgresql"), failure.getMessage());
	}

	@Test
	void installedIsSortedByLabel() {
		DataAdapterRegistry registry = new DataAdapterRegistry(List.of(
				new FakeDataAdapterProvider("postgresql", "PostgreSQL", SQL_FIELDS),
				new FakeDataAdapterProvider("m3", "M3", List.of()),
				new FakeDataAdapterProvider("duckdb", "DuckDB", List.of("url"))), new DataRagConfig());

		assertEquals(List.of("duckdb", "m3", "postgresql"),
				registry.installed().stream().map(DataAdapterProvider::type).toList());
	}

	@Test
	void createHandsTheCurrentTypeItsSavedConnection() {
		FakeDataAdapterProvider postgresql = new FakeDataAdapterProvider("postgresql", "PostgreSQL", SQL_FIELDS);
		FakeDataAdapterProvider mysql = new FakeDataAdapterProvider("mysql", "MySQL", SQL_FIELDS);
		DataRagConfig dataRagConfig = new DataRagConfig();
		DataAdapterRegistry registry = new DataAdapterRegistry(List.of(postgresql, mysql), dataRagConfig);
		BusinessConfig businessConfig = new BusinessConfig();
		DataAdapterConnection pg = new DataAdapterConnection();
		pg.put("url", "jdbc:postgresql://pg");
		businessConfig.getDataAdapterConnections().put("postgresql", pg);
		businessConfig.getDataAdapterConnections().put("mysql", new DataAdapterConnection());
		businessConfig.setDataAdapter("postgresql");
		Map<String, Object> jsonRule = Map.of("classDef", List.of());

		registry.create(businessConfig, jsonRule);

		assertSame(pg, postgresql.lastConnection);
		assertSame(dataRagConfig, postgresql.lastDataRagConfig);
		assertSame(jsonRule, postgresql.lastJsonRule);
	}

	@Test
	void aTypeWithoutSavedConnectionGetsAnEmptyOne() {
		FakeDataAdapterProvider mysql = new FakeDataAdapterProvider("mysql", "MySQL", SQL_FIELDS);
		DataAdapterRegistry registry = new DataAdapterRegistry(List.of(mysql), new DataRagConfig());
		BusinessConfig businessConfig = new BusinessConfig();
		businessConfig.setDataAdapter("mysql");

		registry.create(businessConfig, null);

		assertEquals(new DataAdapterConnection(), mysql.lastConnection);
	}

	@Test
	void createForTestHandsTheCandidateConnectionWithNullRule() {
		FakeDataAdapterProvider postgresql = new FakeDataAdapterProvider("postgresql", "PostgreSQL", SQL_FIELDS);
		DataRagConfig dataRagConfig = new DataRagConfig();
		DataAdapterRegistry registry = new DataAdapterRegistry(List.of(postgresql), dataRagConfig);
		DataAdapterConnection candidate = new DataAdapterConnection();
		candidate.put("url", "jdbc:postgresql://candidate");

		registry.createForTest("postgresql", candidate);

		assertSame(candidate, postgresql.lastConnection);
		assertSame(dataRagConfig, postgresql.lastDataRagConfig);
		assertNull(postgresql.lastJsonRule);
	}

	@Test
	void aTypeThatIsNotInstalledIsReportedWithoutFallback() {
		DataAdapterRegistry registry = new DataAdapterRegistry(List.of(
				new FakeDataAdapterProvider("postgresql", "PostgreSQL", SQL_FIELDS)), new DataRagConfig());
		BusinessConfig businessConfig = new BusinessConfig();
		businessConfig.setDataAdapter("m3");

		IllegalArgumentException failure = assertThrows(IllegalArgumentException.class, () -> registry.create(businessConfig, null));
		assertTrue(failure.getMessage().contains("m3"), failure.getMessage());
		assertTrue(failure.getMessage().contains("not installed"), failure.getMessage());
		assertTrue(failure.getMessage().contains("plugin API version"), failure.getMessage());
	}
}
