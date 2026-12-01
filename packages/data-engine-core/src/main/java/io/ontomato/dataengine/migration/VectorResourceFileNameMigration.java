package io.ontomato.dataengine.migration;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

import io.ontomato.dataengine.dao.VectorResourceDao;

/**
 * Add the nullable {@code file_name} column to existing vector resource tables created before original
 * filenames were recorded. Safe on empty databases and idempotent across repeated runs.
 */
@Component
public class VectorResourceFileNameMigration implements DataEngineMigration {

	@Autowired
	private VectorResourceDao vectorResourceDao;

	@Override
	public String id() {
		return "20261201-vector-resource-file-name";
	}

	@Override
	public void run() {
		for (String table : vectorResourceDao.listAllTables()) {
			vectorResourceDao.ensureFileNameColumn(table);
		}
	}
}
