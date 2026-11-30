package io.ontomato.dataengine.service;

import static org.junit.jupiter.api.Assertions.*;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.test.PostgresTestDatabase;
import java.util.List;
import org.junit.jupiter.api.Test;

/** Verifies ProductSourceFunctions SQL against the real unified Function table schema. */
class ProductSourceFunctionsPostgresTest extends PostgresTestDatabase {
    private static ProductSourceFunctions.Artifact artifact(String name) {
        return new ProductSourceFunctions.Artifact(
                "app-example",
                "12345678-1234-1234-1234-123456789012",
                name,
                List.of(new ProductSourceFunctions.Dependency("metric", "count", "a".repeat(64))),
                List.of(new ProductSourceFunctions.File("index.html", "b".repeat(64))),
                List.of("1.1.0"),
                2);
    }

    @Test
    void registerPersistsAndEnforcesImmutabilityAgainstRealFunctionSchema() {
        FunctionDao.ensureSchema(jdbc);
        var service = new ProductSourceFunctions(jdbc);
        var initial = artifact("Example");

        String id = service.register("domain-a", initial);
        assertEquals(ProductSourceFunctions.identity("domain-a", initial.applicationId(), initial.releaseId()), id);

        Function stored = FunctionDao.fromJdbc(jdbc).queryById(id);
        assertNotNull(stored);
        assertEquals("Example", stored.getName());
        assertEquals("domain-a", stored.getDomainId());
        assertEquals(Function.OPERATION_PRODUCT, stored.getOperation());
        assertNull(stored.getFiles());
        assertTrue(stored.isPublished());
        assertEquals(
                JSON.parseObject(JSONObject.from(initial).toJSONString()),
                JSON.parseObject(stored.getSourceArtifact().toJSONString()));

        // Re-registering the identical artifact is idempotent.
        assertEquals(id, service.register("domain-a", initial));
        assertEquals(1, jdbc.queryForObject("SELECT count(*) FROM function WHERE id = ?", Integer.class, id));

        // Mutating the artifact at the same release identity is refused.
        assertThrows(IllegalArgumentException.class, () -> service.register("domain-a", artifact("Mutated")));
    }
}
