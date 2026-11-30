package io.ontomato.dataengine.dao;

import com.alibaba.fastjson2.JSON;
import com.pgvector.PGvector;
import io.ontomato.dataengine.service.ai.EmbeddingService;
import io.ontomato.dataengine.service.vector.VectorRetrievalGate;
import jakarta.annotation.PostConstruct;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import java.sql.Timestamp;
import java.util.*;

@Slf4j
@Component("knowledgeDao")
public class KnowledgeDao extends BaseDao {

    @Autowired
    private JdbcTemplate jdbcTemplate;

    @Autowired
    private EmbeddingService embeddingService;

    @Autowired
    private VectorRetrievalGate retrievalGate;

    private static final String TABLE_NAME = "knowledgeindex";

    private static final String COLUMNS = "knowledge_id, knowledge_title, knowledge_text, knowledge_tags, creator_type, status, modify_time, domain_id";

    @PostConstruct
    public void initIndex() {
        try {
            jdbcTemplate.execute("CREATE EXTENSION IF NOT EXISTS vector");
        } catch (Exception e) {
            log.warn(">>>Cannot create pgvector extension: {}", e.getMessage());
        }
        jdbcTemplate.execute(
                "CREATE TABLE IF NOT EXISTS " + TABLE_NAME + " ("
                        + "knowledge_id VARCHAR(64) PRIMARY KEY, "
                        + "knowledge_title VARCHAR(500), "
                        + "knowledge_text TEXT, "
                        + "knowledge_tags TEXT, "
                        + "creator_type INTEGER DEFAULT 0, "
                        + "status INTEGER DEFAULT 0, "
                        + "modify_time TIMESTAMP, "
                        + "domain_id VARCHAR(64), "
                        + "knowledge_vector vector"
                        + ")");
        jdbcTemplate.execute("CREATE INDEX IF NOT EXISTS idx_" + TABLE_NAME + "_domain_id ON " + TABLE_NAME + "(domain_id)");
        jdbcTemplate.execute("CREATE INDEX IF NOT EXISTS idx_" + TABLE_NAME + "_status ON " + TABLE_NAME + "(status)");
    }

    public List<KnowledgeEntity> findKnowledge(String question, int maxResult, String domainId) {
        return retrievalGate.read(domainId, () -> searchKnowledge(question, maxResult, domainId));
    }

    /** Runs inside the read boundary: the query vector and the rows belong to one generation. */
    private List<KnowledgeEntity> searchKnowledge(String question, int maxResult, String domainId) {
        List<KnowledgeEntity> knowledgeEntities = new ArrayList<>();
        float[] findVector = null;
        String queryString = "";
        try {
            float[] embeddingResponse = embeddingService.embedding(question, domainId);
            findVector = embeddingResponse;

            queryString = "SELECT " + COLUMNS + " FROM " + TABLE_NAME
                    + " WHERE status = 1 AND domain_id = ? AND knowledge_vector IS NOT NULL ORDER BY knowledge_vector <-> ?::vector LIMIT ?";
            PGvector pgVector = new PGvector(findVector);

            knowledgeEntities = jdbcTemplate.query(queryString,
                    (rs, rowNum) -> mapRow(rs), domainId, pgVector, maxResult);

            for (KnowledgeEntity e : knowledgeEntities) {
                log.info(">>>Get business knowledge from the vector store:{} ", e.getKnowledgeTitle());
            }
        } catch (Exception exp) {
            if (findVector == null) {
                log.error("Vector query error:{},question:{},findVector length={},queryString:\n{}", exp.getMessage(), question, 0, queryString);
            } else {
                log.error("Vector query error:{},question:{},findVector length={},queryString:\n{}", exp.getMessage(), question, findVector.length, queryString);
            }
        }
        return knowledgeEntities;
    }

    public List<KnowledgeEntity> getAllKnowledge(String domainId) {
        List<KnowledgeEntity> knowledgeEntities = new ArrayList<>();
        try {
            knowledgeEntities = jdbcTemplate.query(
                    "SELECT " + COLUMNS + " FROM " + TABLE_NAME + " WHERE domain_id = ?",
                    (rs, rowNum) -> mapRow(rs), domainId);
        } catch (Exception exp) {
            log.error("matchAllQuery error:{}", exp.getMessage());
        }
        return knowledgeEntities;
    }

    public List<Integer> approvalStatuses(String domainId, List<String> ids) {
        var statuses = jdbcTemplate.query(
                "SELECT knowledge_id, status FROM " + TABLE_NAME + " WHERE domain_id = ? AND knowledge_id = ANY(?)",
                statement -> {
                    statement.setString(1, domainId);
                    statement.setArray(2, statement.getConnection().createArrayOf("varchar", ids.toArray()));
                }, rs -> {
                    Map<String, Integer> byId = new HashMap<>();
                    while (rs.next()) byId.put(rs.getString("knowledge_id"), rs.getInt("status"));
                    return byId;
                });
        return ids.stream().map(statuses::get).toList();
    }

    public boolean exists(String knowledgeId) {
        return Boolean.TRUE.equals(jdbcTemplate.queryForObject(
                "SELECT EXISTS(SELECT 1 FROM " + TABLE_NAME + " WHERE knowledge_id = ?)",
                Boolean.class, knowledgeId));
    }

    public void insertKnowledge(String knowledgeid, String domainId,
                                String knowledgeTitle, String knowledgeText,
                                List<String> knowledgeTags, int creatorType, int status,
                                Date modifyTime) {
        Timestamp modifyTimestamp = modifyTime instanceof Timestamp timestamp
                ? timestamp
                : modifyTime != null ? new Timestamp(modifyTime.getTime()) : new Timestamp(System.currentTimeMillis());

        int saved = retrievalGate.write(domainId, () -> {
            float[] embededVector = embeddingService.embedding(knowledgeText, domainId);
            return writeKnowledge(knowledgeid, domainId, knowledgeTitle, knowledgeText,
                    knowledgeTags, creatorType, status, modifyTimestamp, new PGvector(embededVector));
        });
        if (saved == 0) {
            throw new IllegalArgumentException("Business knowledge not found in the current domain");
        }
    }

    /**
     * Writes a packaged entry with its stored timestamp and vector through the shared write core,
     * without calling embeddings or re-entering retrievalGate under the package import table lock.
     */
    public void insertDomainConfig(String knowledgeId, String domainId,
                                   String knowledgeTitle, String knowledgeText,
                                   List<String> knowledgeTags, int creatorType, int status,
                                   Timestamp modifyTime, String vector) {
        int saved = writeKnowledge(knowledgeId, domainId, knowledgeTitle, knowledgeText,
                knowledgeTags, creatorType, status, modifyTime, vector);
        if (saved == 0) {
            throw new IllegalArgumentException("knowledge_id '" + knowledgeId + "' belongs to another domain");
        }
    }

    private int writeKnowledge(String knowledgeId, String domainId,
                               String knowledgeTitle, String knowledgeText,
                               List<String> knowledgeTags, int creatorType, int status,
                               Timestamp modifyTimestamp, Object vector) {
        String tagsJson = (knowledgeTags != null && !knowledgeTags.isEmpty())
                ? JSON.toJSONString(knowledgeTags) : "[]";
        return jdbcTemplate.update(
                "INSERT INTO " + TABLE_NAME + " (" + COLUMNS + ", knowledge_vector) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?::vector) "
                        + "ON CONFLICT (knowledge_id) DO UPDATE SET knowledge_title = EXCLUDED.knowledge_title, "
                        + "knowledge_text = EXCLUDED.knowledge_text, knowledge_tags = EXCLUDED.knowledge_tags, "
                        + "creator_type = EXCLUDED.creator_type, status = EXCLUDED.status, "
                        + "modify_time = EXCLUDED.modify_time, "
                        + "knowledge_vector = EXCLUDED.knowledge_vector WHERE " + TABLE_NAME + ".domain_id = EXCLUDED.domain_id",
                knowledgeId, knowledgeTitle, knowledgeText, tagsJson, creatorType, status,
                modifyTimestamp, domainId, vector);
    }

    public void requireKnowledgeInDomain(String knowledgeid, String domainId) {
        int count = jdbcTemplate.queryForObject(
                "SELECT COUNT(*) FROM " + TABLE_NAME + " WHERE knowledge_id = ? AND domain_id = ?",
                Integer.class, knowledgeid, domainId);
        if (count == 0) {
            throw new IllegalArgumentException("Business knowledge not found in the current domain");
        }
    }

    public void deleteKnowledge(String knowledgeid, String domainId) {
        int deleted = jdbcTemplate.update(
                "DELETE FROM " + TABLE_NAME + " WHERE knowledge_id = ? AND domain_id = ?", knowledgeid, domainId);
        if (deleted == 0) {
            throw new IllegalArgumentException("Business knowledge not found in the current domain");
        }
    }

    public int countDomainRows(String domainId) {
        return jdbcTemplate.queryForObject(
                "SELECT COUNT(*) FROM " + TABLE_NAME + " WHERE domain_id = ?", Integer.class, domainId);
    }

    public int countDomainPending(String domainId) {
        return jdbcTemplate.queryForObject(
                "SELECT COUNT(*) FROM " + TABLE_NAME + " WHERE domain_id = ? AND knowledge_vector IS NULL",
                Integer.class, domainId);
    }

    public List<VectorRebuildItem> listDomainPending(String domainId) {
        return jdbcTemplate.query(
                "SELECT knowledge_id, knowledge_text FROM " + TABLE_NAME + " WHERE domain_id = ? AND knowledge_vector IS NULL",
                (rs, rowNum) -> new VectorRebuildItem(rs.getString("knowledge_id"), rs.getString("knowledge_text")),
                domainId);
    }

    public void clearDomainVectors(String domainId) {
        jdbcTemplate.update("UPDATE " + TABLE_NAME + " SET knowledge_vector = NULL WHERE domain_id = ?", domainId);
    }

    /** Fill a pending row only: a row written meanwhile keeps the vector of its newer content. */
    public void fillDomainVector(String knowledgeId, float[] vector) {
        jdbcTemplate.update("UPDATE " + TABLE_NAME + " SET knowledge_vector = ?::vector WHERE knowledge_id = ? AND knowledge_vector IS NULL",
                new PGvector(vector), knowledgeId);
    }

    private KnowledgeEntity mapRow(java.sql.ResultSet rs) throws java.sql.SQLException {
        KnowledgeEntity entity = new KnowledgeEntity();
        entity.setKnowledgeID(rs.getString("knowledge_id"));
        entity.setKnowledgeTitle(rs.getString("knowledge_title"));
        entity.setKnowledgeText(rs.getString("knowledge_text"));

        String tagsStr = rs.getString("knowledge_tags");
        if (tagsStr != null && !tagsStr.isEmpty()) {
            entity.setKnowledgeTags(JSON.parseArray(tagsStr, String.class));
        } else {
            entity.setKnowledgeTags(new ArrayList<>());
        }

        entity.setCreatorType(rs.getInt("creator_type"));
        entity.setStatus(rs.getInt("status"));

        Timestamp ts = rs.getTimestamp("modify_time");
        if (ts != null) {
            entity.setModifyTime(new Date(ts.getTime()));
        }
        return entity;
    }

}
