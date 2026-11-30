package io.ontomato.dataengine.dao;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.alibaba.fastjson2.JSON;
import io.ontomato.dataengine.dataAdapter.ConnectionSecretCodec;
import io.ontomato.dataengine.dataAdapter.SecretCipher;
import java.sql.ResultSet;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.mockito.ArgumentMatchers;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.SimpleTransactionStatus;
import org.springframework.transaction.support.TransactionTemplate;

class BusinessConfigDaoBackfillTest {
  private final JdbcTemplate jdbc = mock(JdbcTemplate.class);
  private final SecretCipher cipher = new SecretCipher(Base64.getEncoder().encodeToString(new byte[32]),
      SecretCipher.Mode.ENFORCED);
  private final ConnectionSecretCodec codec = new ConnectionSecretCodec(null, cipher);

  @Test
  void checkDoesNotWriteAndApplyPreservesRoutesWhileSealingSecrets() throws Exception {
    var config = """
        {"dataAdapter":"postgresql","pgsqlDataAdapterProperties":{"pgsqlUrl":"jdbc:pg","pgsqlPassword":"pw"},
         "multiDataSource":{"classes":{"asset":"s1"},"relationships":{"linked":{"physicalName":"edges"}},
          "dataSources":[{"id":"s1","adapterType":"postgresql","connection":{"password":"routepw"}}]},
         "other":{"extension":true}}
        """;
    var upgrade = upgrade(Map.of("d1", config, "d2", "{bad", "d3", "{\"unclosed\""));

    var check = upgrade.check();
    assertFalse(check.blocked());
    assertFalse(check.applied());
    assertEquals("converted", check.domains().get(0).outcome());
    assertEquals("preserved", check.domains().get(0).routes());
    assertEquals("invalid-business-config-json", check.domains().get(1).reason());
    assertEquals("invalid-business-config-json", check.domains().get(2).reason());
    verify(jdbc, never()).update(anyString(), any(), any());

    assertTrue(upgrade.apply().applied());
    var storedText = ArgumentCaptor.forClass(String.class);
    verify(jdbc).update(anyString(), storedText.capture(), eq("d1"));
    var stored = JSON.parseObject(storedText.getValue());
    assertEquals("pw", cipher.decrypt(stored.getJSONObject("dataAdapterConnections")
        .getJSONObject("postgresql").getString("password")));
    assertEquals(codec.migrationRoute(JSON.parseObject(config)), codec.migrationRoute(stored));
    assertFalse(stored.containsKey("pgsqlDataAdapterProperties"));
    assertTrue(stored.getJSONObject("other").getBooleanValue("extension"));
    assertFalse(JSON.toJSONString(check).contains("routepw"));
  }

  @Test
  void checksAllDomainsBeforeWritingAndReportsOnlyConflictFieldNames() throws Exception {
    var upgrade = upgrade(Map.of(
        "d1", "{\"pgsqlDataAdapterProperties\":{\"pgsqlUrl\":\"jdbc:right\"}}",
        "d2", "{\"pgsqlDataAdapterProperties\":{\"pgsqlUrl\":\"jdbc:old\",\"pgsqlPassword\":\"old-secret\"},"
            + "\"dataAdapterConnections\":{\"postgresql\":{\"url\":\"jdbc:new\",\"password\":\"new-secret\"}}}"));

    var checked = upgrade.check();
    var applied = upgrade.apply();
    assertEquals(checked, applied);
    assertTrue(applied.blocked());
    assertFalse(applied.applied());
    assertEquals("converted", applied.domains().get(0).outcome());
    var conflicts = applied.domains().get(1).conflicts();
    assertEquals("postgresql", conflicts.getFirst().adapter());
    assertEquals(java.util.List.of("password", "url"), conflicts.getFirst().fields());
    assertFalse(JSON.toJSONString(applied).contains("new-secret"));
    verify(jdbc, never()).update(anyString(), any(), any());
  }

  @Test
  void equalLegacyAndEncryptedConnectionPreservesTheExistingCiphertext() throws Exception {
    String sealed = cipher.encrypt("same-value");
    var upgrade = upgrade(Map.of("d1", """
        {"pgsqlDataAdapterProperties":{"pgsqlUrl":"jdbc:pg","pgsqlPassword":"same-value"},
         "dataAdapterConnections":{"postgresql":{"url":"jdbc:pg","password":"%s"}}}
        """.formatted(sealed)));

    var applied = upgrade.apply();
    assertTrue(applied.applied());
    assertEquals(java.util.List.of("postgresql"), applied.domains().getFirst().preservedAdapters());
    var storedText = ArgumentCaptor.forClass(String.class);
    verify(jdbc).update(anyString(), storedText.capture(), eq("d1"));
    var stored = JSON.parseObject(storedText.getValue());
    assertEquals(sealed, stored.getJSONObject("dataAdapterConnections").getJSONObject("postgresql")
        .getString("password"));
    assertFalse(stored.containsKey("pgsqlDataAdapterProperties"));
  }

  private BusinessConfigConnectionUpgrade upgrade(Map<String, String> stored) throws Exception {
    var rows = new ArrayList<ResultSet>();
    for (String domain : stored.keySet().stream().sorted().toList()) {
      var row = mock(ResultSet.class);
      when(row.getString("id")).thenReturn(domain);
      when(row.getString("content")).thenReturn(stored.get(domain));
      rows.add(row);
    }
    when(jdbc.query(anyString(), ArgumentMatchers.<RowMapper<Object>>any())).thenAnswer(call -> {
      RowMapper<Object> mapper = call.getArgument(1);
      var result = new ArrayList<>();
      for (int index = 0; index < rows.size(); index++) {
        result.add(mapper.mapRow(rows.get(index), index));
      }
      return result;
    });
    var manager = mock(PlatformTransactionManager.class);
    when(manager.getTransaction(any())).thenReturn(new SimpleTransactionStatus());
    return new BusinessConfigConnectionUpgrade(jdbc, codec, new TransactionTemplate(manager));
  }
}
