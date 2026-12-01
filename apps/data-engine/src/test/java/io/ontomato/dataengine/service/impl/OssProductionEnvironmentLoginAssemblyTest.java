package io.ontomato.dataengine.service.impl;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;

import java.io.IOException;
import java.lang.reflect.Proxy;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;

import cn.hutool.core.util.CharsetUtil;
import cn.hutool.crypto.asymmetric.KeyType;
import cn.hutool.crypto.asymmetric.RSA;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;

import com.alibaba.fastjson2.JSONObject;
import com.sun.net.httpserver.HttpServer;
import io.ontomato.dataengine.config.DataRagConfig;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.dao.ActionDao;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.dao.VectorResourceDao;
import io.ontomato.dataengine.service.AdminService;
import io.ontomato.dataengine.service.BusinessConfigService;
import io.ontomato.dataengine.service.MetricViewService;
import io.ontomato.dataengine.service.ProductionEnvironmentLoginPolicy;
import io.ontomato.dataengine.service.SchemaPermissionService;
import io.ontomato.dataengine.service.VectorResourceService;

class OssProductionEnvironmentLoginAssemblyTest {

    @Test
    void blankAccountSkipsLoginAndConfiguredAccountSendsTheReturnedToken() throws Exception {
        DataRagConfig config = new DataRagConfig();
        try (Remote remote = new Remote(config);
                AnnotationConfigApplicationContext ctx = remote.open(OssProductionEnvironmentLoginAssembly.class)) {
            assertEquals(1, ctx.getBeansOfType(ProductionEnvironmentLoginPolicy.class).size());
            EnvServiceImpl service = ctx.getBean(EnvServiceImpl.class);
            for (String blank : new String[] { null, "", "   " }) {
                config.setProductionEnvUser(blank);
                config.setProductionEnvPwd(null);
                four(service, remote, false);
            }
            config.setProductionEnvUser("acct");
            config.setProductionEnvPwd("pw");
            four(service, remote, true);
            // When the target rotates its in-memory RSA key between /sso/publicKey and /sso/doLogin,
            // EnvServiceImpl refreshes the public key and retries once.
            remote.hits.clear();
            remote.rotateOnceOnNextLogin = true;
            assertEquals("red", service.queryDistinctAttrValueInProductionEnv("Order", "color", null, 0));
            assertEquals("/sso/publicKey", remote.hits.get(0).path());
            assertEquals("/sso/doLogin", remote.hits.get(1).path());
            assertEquals("/sso/publicKey", remote.hits.get(2).path());
            assertEquals("/sso/doLogin", remote.hits.get(3).path());
            assertEquals("/admin/queryDistinctAttrValue", remote.hits.get(4).path());
            assertEquals("issued-tk", remote.hits.get(4).tk());
            verifyNoInteractions(remote.vectorResourceDao);
        }
    }

    private static void four(EnvServiceImpl service, Remote remote, boolean login) throws Exception {
        remote.hits.clear();
        org.junit.jupiter.api.Assertions.assertThrows(
                Exception.class, () -> service.importSchema(new FixedUser()));
        assertRound(remote, "GET", "/admin/getSchema", login);

        remote.hits.clear();
        JSONObject dsl = new JSONObject();
        dsl.put("query", "orders");
        assertEquals(0, service.executeDslInProductionEnv(dsl).getJSONArray("rows").size());
        assertRound(remote, "POST", "/dsl/executeV1", login);

        remote.hits.clear();
        assertEquals("red", service.queryDistinctAttrValueInProductionEnv("Order", "color", null, 0));
        assertRound(remote, "POST", "/admin/queryDistinctAttrValue", login);

        remote.hits.clear();
        assertEquals("{\"items\":1}", service.queryBusinessKnowledgeInProductionEnv("q", null));
        assertRound(remote, "POST", "/knowledge/findknowledge", login);
    }

    private static void assertRound(Remote remote, String method, String dataPath, boolean login) {
        int data = login ? 2 : 0;
        if (login) {
            assertEquals("/sso/publicKey", remote.hits.get(0).path());
            assertEquals("GET", remote.hits.get(0).method());
            assertEquals("/sso/doLogin", remote.hits.get(1).path());
            assertEquals("POST", remote.hits.get(1).method());
            JSONObject loginBody = JSONObject.parseObject(remote.hits.get(1).body());
            assertEquals("acct", remote.decrypt(loginBody.getString("loginCode")));
            assertEquals("pw", remote.decrypt(loginBody.getString("password")));
        }
        assertEquals(data + 1, remote.hits.size());
        assertEquals(dataPath, remote.hits.get(data).path());
        assertEquals(method, remote.hits.get(data).method());
        assertEquals(login ? "issued-tk" : "", remote.hits.get(data).tk());
    }

    private static final class FixedUser implements User {
        public String getId() { return "u"; }
        public String getLoginCode() { return "u"; }
        public String getUserName() { return "u"; }
        public boolean isEnable() { return true; }
        public String getDomainId() { return "d1"; }
    }

    static final class Remote implements AutoCloseable {
        final List<Hit> hits = new ArrayList<>();
        final VectorResourceDao vectorResourceDao = mock(VectorResourceDao.class);
        boolean rotateOnceOnNextLogin;
        private RSA currentRsa;
        private String currentPublicKey;
        private final HttpServer server;
        private final DataRagConfig config;

        Remote(DataRagConfig config) throws Exception {
            this.config = config;
            rotateKeyPair();
            server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.createContext("/", exchange -> {
                String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
                hits.add(new Hit(
                        exchange.getRequestMethod(),
                        exchange.getRequestURI().getPath(),
                        exchange.getRequestHeaders().getFirst("tk"),
                        body));
                byte[] response = payload(exchange.getRequestURI().getPath()).getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().add("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, response.length);
                exchange.getResponseBody().write(response);
                exchange.close();
            });
            server.start();
            config.setProductionEnvUrl("http://127.0.0.1:" + server.getAddress().getPort());
        }

        private void rotateKeyPair() throws Exception {
            KeyPairGenerator generator = KeyPairGenerator.getInstance("RSA");
            generator.initialize(2048);
            KeyPair pair = generator.generateKeyPair();
            String privateKey = Base64.getEncoder().encodeToString(pair.getPrivate().getEncoded());
            this.currentPublicKey = Base64.getEncoder().encodeToString(pair.getPublic().getEncoded());
            this.currentRsa = new RSA(privateKey, this.currentPublicKey);
        }

        String decrypt(String ciphertext) {
            return currentRsa.decryptStr(ciphertext, KeyType.PrivateKey, CharsetUtil.CHARSET_UTF_8);
        }

        AnnotationConfigApplicationContext open(Class<?> assembly) {
            AnnotationConfigApplicationContext context = new AnnotationConfigApplicationContext();
            context.addBeanFactoryPostProcessor(factory -> {
                factory.registerResolvableDependency(DataRagConfig.class, config);
                factory.registerResolvableDependency(BusinessConfigService.class, unused(BusinessConfigService.class));
                factory.registerResolvableDependency(io.ontomato.dataengine.dataAdapter.DataAdapterRegistry.class, new io.ontomato.dataengine.dataAdapter.DataAdapterRegistry(List.of(), config));
                factory.registerResolvableDependency(AdminService.class, unused(AdminService.class));
                factory.registerResolvableDependency(SchemaPermissionService.class, unused(SchemaPermissionService.class));
                factory.registerResolvableDependency(VectorResourceDao.class, vectorResourceDao);
                factory.registerResolvableDependency(VectorResourceService.class, unused(VectorResourceService.class));
                // Asset sync reads these three; no test here calls it, so mocks only satisfy wiring.
                factory.registerResolvableDependency(ActionDao.class, mock(ActionDao.class));
                factory.registerResolvableDependency(MetricViewService.class, mock(MetricViewService.class));
                factory.registerResolvableDependency(FunctionDao.class, mock(FunctionDao.class));
            });
            context.register(assembly, EnvServiceImpl.class);
            context.refresh();
            return context;
        }

        private String payload(String path) {
            if ("/sso/publicKey".equals(path)) {
                return "{\"success\":true,\"code\":200,\"data\":{\"publicKey\":\"" + currentPublicKey + "\",\"algorithm\":\"RSA/ECB/PKCS1Padding\"}}";
            }
            if ("/sso/doLogin".equals(path)) {
                if (rotateOnceOnNextLogin) {
                    rotateOnceOnNextLogin = false;
                    try {
                        rotateKeyPair();
                    } catch (Exception e) {
                        throw new RuntimeException(e);
                    }
                    return "{\"success\":false,\"code\":409,\"message\":\"Login encryption key expired\",\"data\":\"AUTH_KEY_EXPIRED\"}";
                }
                return "{\"success\":true,\"data\":{\"tk\":\"issued-tk\"}}";
            }
            if ("/admin/getSchema".equals(path)) {
                return "{\"success\":false}";
            }
            if ("/admin/queryDistinctAttrValue".equals(path)) {
                return "{\"success\":true,\"data\":\"red\"}";
            }
            if ("/knowledge/findknowledge".equals(path)) {
                return "{\"items\":1}";
            }
            return "{\"rows\":[]}";
        }

        public void close() {
            server.stop(0);
        }
    }

    record Hit(String method, String path, String tk, String body) {
    }

    private static Object unused(Class<?> type) {
        return Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[] { type }, (proxy, method, args) -> {
            if (method.getDeclaringClass() == Object.class) {
                if ("toString".equals(method.getName())) {
                    return type.getSimpleName();
                }
                if ("hashCode".equals(method.getName())) {
                    return 0;
                }
                return false;
            }
            throw new IllegalStateException(method.getName());
        });
    }
}
