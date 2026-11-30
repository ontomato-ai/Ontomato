package io.ontomato.dataengine.service.sys.bean.permission;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.ontomato.dataengine.service.OwnerRefusal;
import java.util.Set;
import org.junit.jupiter.api.Test;

class FieldPermissionTest {
    @Test
    void writesAcceptDefinedLevelsAndExistingNumericStringInput() {
        assertDoesNotThrow(() -> FieldPermission.validate("/Employee",
                """
                {"privateField":0,"name":1,"department":"2"}
                """));
    }

    @Test
    void writesRefuseAnUnsupportedLevelWithItsField() {
        var refusal = assertThrows(OwnerRefusal.class,
                () -> FieldPermission.validate("/Employee", "{\"name\":9}"));

        assertEquals("FIELD_PERMISSION_INVALID", refusal.code());
        assertTrue(refusal.getMessage().contains("9 for /Employee.name"));
    }

    @Test
    void writesRefuseNonObjectJsonThroughTheOwnerErrorType() {
        var refusal = assertThrows(OwnerRefusal.class,
                () -> FieldPermission.validate("/Employee", "[1,2]"));

        assertEquals("FIELD_PERMISSION_INVALID", refusal.code());
        assertTrue(refusal.getMessage().contains("not a valid JSON object"));
    }

    @Test
    void readingExistingRulesStillIgnoresUnsupportedLevels() {
        var permission = new FieldPermission("/Employee");
        permission.mergePermission("""
                {"legacyField":9,"name":1,"department":2}
                """);

        assertEquals(Set.of("name"), permission.getVisibleFields());
        assertEquals(Set.of("department"), permission.getGroupableColumns());
    }
}
