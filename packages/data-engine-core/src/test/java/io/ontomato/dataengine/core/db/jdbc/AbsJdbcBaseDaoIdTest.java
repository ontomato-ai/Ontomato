package io.ontomato.dataengine.core.db.jdbc;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

import java.sql.Timestamp;
import java.util.Date;

import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import io.ontomato.dataengine.core.bean.Condition;
import io.ontomato.dataengine.core.bean.Entity;

class AbsJdbcBaseDaoIdTest extends io.ontomato.dataengine.test.PostgresTestDatabase {

    @Test
    void ordinaryWritesGenerateIdsAndSetTimestamps() {
        ProbeDao dao = new ProbeDao(jdbc);
        jdbc.execute(dao.tableDesc.ddl());
        Probe probe = new Probe();
        probe.setId("");
        Timestamp supplied = Timestamp.valueOf("2020-01-01 03:20:12");
        probe.createTime = supplied;
        probe.modifyTime = supplied;

        String id = dao.saveOrUpdate(probe);

        assertFalse(id.isBlank());
        assertEquals(id, probe.getId());
        assertEquals(id, dao.getById(id).getId());
        assertEquals(1, dao.queryList(new ProbeCondition()).size());
        assertNull(dao.getById(""));
        Timestamp created = jdbc.queryForObject("SELECT create_time FROM probe WHERE id = ?", Timestamp.class, id);
        assertNotEquals(supplied, created);
        assertEquals(created, jdbc.queryForObject("SELECT modify_time FROM probe WHERE id = ?", Timestamp.class, id));

        Probe changes = new Probe();
        changes.setId(id);
        changes.description = "Updated";
        changes.modifyTime = supplied;
        dao.saveOrUpdate(changes);

        assertEquals(created, jdbc.queryForObject("SELECT create_time FROM probe WHERE id = ?", Timestamp.class, id));
        assertNotEquals(supplied, jdbc.queryForObject("SELECT modify_time FROM probe WHERE id = ?", Timestamp.class, id));
        assertEquals("Updated", jdbc.queryForObject("SELECT description FROM probe WHERE id = ?", String.class, id));
    }

    @Test
    void insertStoredKeepsIdAndTimestamps() {
        ProbeDao dao = new ProbeDao(jdbc);
        jdbc.execute(dao.tableDesc.ddl());
        Probe row = new Probe();
        row.setId("stored-id");
        Timestamp created = Timestamp.valueOf("2020-01-01 03:20:12.123456");
        Timestamp modified = Timestamp.valueOf("2020-02-03 10:05:17.654321");
        row.createTime = created;
        row.modifyTime = modified;

        assertEquals("stored-id", dao.insertStored(row));

        assertEquals("stored-id", dao.getById("stored-id").getId());
        assertEquals(created, jdbc.queryForObject("SELECT create_time FROM probe WHERE id = ?", Timestamp.class, "stored-id"));
        assertEquals(modified, jdbc.queryForObject("SELECT modify_time FROM probe WHERE id = ?", Timestamp.class, "stored-id"));
    }

    @Test
    void updateStoredWritesNullAndSuppliedTimestamps() {
        ProbeDao dao = new ProbeDao(jdbc);
        jdbc.execute(dao.tableDesc.ddl());
        Probe row = new Probe();
        row.setId("stored-id");
        row.description = "Before restore";
        dao.insert(row);
        Timestamp created = Timestamp.valueOf("2020-01-01 03:20:12.123456");
        Timestamp modified = Timestamp.valueOf("2020-02-03 10:05:17.654321");
        row.createTime = created;
        row.modifyTime = modified;
        row.description = null;

        assertEquals("stored-id", dao.updateStored(row));

        assertNull(jdbc.queryForObject("SELECT description FROM probe WHERE id = ?", String.class, "stored-id"));
        assertEquals(created, jdbc.queryForObject("SELECT create_time FROM probe WHERE id = ?", Timestamp.class, "stored-id"));
        assertEquals(modified, jdbc.queryForObject("SELECT modify_time FROM probe WHERE id = ?", Timestamp.class, "stored-id"));
    }

    static class ProbeDao extends AbsJdbcBaseDao<Probe, ProbeCondition> {
        ProbeDao(JdbcTemplate jdbcTemplate) {
            super(jdbcTemplate);
        }
    }

    public static class Probe implements Entity {
        private String id;
        private String description;
        private Date createTime;
        private Date modifyTime;

        public String getId() {
            return id;
        }

        public void setId(String id) {
            this.id = id;
        }
    }

    public static class ProbeCondition implements Condition {
    }
}
