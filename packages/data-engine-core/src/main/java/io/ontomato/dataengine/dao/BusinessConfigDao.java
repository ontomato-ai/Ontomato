package io.ontomato.dataengine.dao;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONReader;
import com.alibaba.fastjson2.JSONWriter.Feature;
import io.ontomato.dataengine.config.BusinessConfig;
import io.ontomato.dataengine.dataAdapter.ConnectionSecretCodec;

import jakarta.annotation.PostConstruct;
import lombok.extern.slf4j.Slf4j;

@Slf4j
@Component("businessConfigDao")
public class BusinessConfigDao {

	@Autowired
	private JdbcTemplate jdbcTemplate;

	/** Optional in tests that construct the DAO directly; Spring injects it in the app. */
	@Autowired(required = false)
	private ConnectionSecretCodec connectionSecretCodec;

	static final String TABLE_NAME = "business_config";


	@PostConstruct
	public void initIndex() {
		jdbcTemplate.execute("CREATE TABLE IF NOT EXISTS " + TABLE_NAME + " ("
				+ "id VARCHAR(64) PRIMARY KEY, "
				+ "content TEXT"
				+ ")");
		log.info(">>>businessConfig table initialization complete");
	}

	/** Preserve pending legacy embedding data until the runtime acknowledges its import. */
	public void save(BusinessConfig businessConfig, String domainId) {
		String stored = TABLE_NAME + ".content::jsonb";
		jdbcTemplate.update(
				"INSERT INTO " + TABLE_NAME + " (id, content) VALUES (?, ?) "
						+ "ON CONFLICT (id) DO UPDATE SET content = CASE WHEN jsonb_typeof(" + stored + ") = 'object' "
						+ "THEN (EXCLUDED.content::jsonb || jsonb_strip_nulls(jsonb_build_object('embeddingModelProperties', "
                        + stored + " -> 'embeddingModelProperties', 'embeddingVectorSource', " + stored + " -> 'embeddingVectorSource')))::text "
						+ "ELSE EXCLUDED.content END",
				domainId, storedContent(businessConfig));
	}

	public void initialize(BusinessConfig businessConfig, String domainId) {
		jdbcTemplate.update(
				"INSERT INTO " + TABLE_NAME + " (id, content) VALUES (?, ?) ON CONFLICT (id) DO NOTHING",
				domainId, storedContent(businessConfig));
	}

	private String storedContent(BusinessConfig businessConfig) {
		String content = JSON.toJSONString(businessConfig, Feature.WriteMapNullValue);
		return connectionSecretCodec == null ? content : connectionSecretCodec.encryptJson(content).json();
	}

	public BusinessConfig query(String domainId) {
		String content;
		try {
			content = jdbcTemplate.queryForObject(
					"SELECT content FROM " + TABLE_NAME + " WHERE id = ?",
					String.class, domainId);
		} catch (org.springframework.dao.EmptyResultDataAccessException e) {
			return null;
		}
		BusinessConfig businessConfig = JSON.parseObject(
				content, BusinessConfig.class, JSONReader.Feature.DisableReferenceDetect);
		if (businessConfig != null && connectionSecretCodec != null) {
			connectionSecretCodec.decryptInPlace(businessConfig);
		}
		return businessConfig;
	}

}
