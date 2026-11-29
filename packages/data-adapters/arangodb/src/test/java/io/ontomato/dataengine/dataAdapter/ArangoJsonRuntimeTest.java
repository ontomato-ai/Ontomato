package io.ontomato.dataengine.dataAdapter;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.io.StringReader;

import jakarta.json.Json;
import org.junit.jupiter.api.Test;

class ArangoJsonRuntimeTest {

	@Test
	void discoversTheDriversJsonpRuntime() {
		try (var reader = Json.createReader(new StringReader("{\"adapter\":\"arangodb\"}"))) {
			assertEquals("arangodb", reader.readObject().getString("adapter"));
		}
	}
}
