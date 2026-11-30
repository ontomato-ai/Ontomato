package io.ontomato.dataengine.service.impl;

import static io.ontomato.dataengine.service.authorization.AuthorizationTypes.*;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.contains;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.core.db.jdbc.SuperAdminSeed;
import io.ontomato.dataengine.service.DataPermissionLookup;
import io.ontomato.dataengine.service.DomainSvc;
import io.ontomato.dataengine.service.IdentityRuntimeSettings;
import io.ontomato.dataengine.service.IdentityService;
import io.ontomato.dataengine.service.OrganizationDirectory;
import io.ontomato.dataengine.service.PermissionPolicyDirectory;
import io.ontomato.dataengine.service.IdentityPrincipalDirectory;
import io.ontomato.dataengine.service.SchemaImportAuthorization;
import io.ontomato.dataengine.service.SchemaPermissionService;
import io.ontomato.dataengine.service.authorization.PresetAgentPolicies;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;

class OssStartupAssemblyTest {
    @Test
    void presetInstallationPreservesAnonymousAgentAccessWithoutRolePolicies() {
        var jdbc = mock(JdbcTemplate.class);
        var authorization = new AnonymousAuthorization(jdbc);
        var presets = new PresetAgentPolicies(authorization, authorization);
        var target = new ObjectTarget("1", Kind.AGENT, "preset");

        presets.initialize("1", List.of(target.id()), true);

        for (Verb verb : List.of(Verb.USE, Verb.VIEW, Verb.EDIT)) {
            assertTrue(authorization.objectEntitlement("system", target, verb));
        }
        verify(jdbc).update(contains("INSERT INTO object_policy_grant"), eq("1"), eq("AGENT"), eq("preset"), eq("USE"));
        verifyNoMoreInteractions(jdbc);
    }

    @Test
    void anonymousProductRangesReadOnlyTheSameDomainUseGrantsAsPointChecks() {
        var jdbc = mock(JdbcTemplate.class);
        var anonymous = new AnonymousAuthorization(jdbc);
        var target = new ObjectTarget("1", Kind.PANEL, "shared");
        var grant = new ObjectGrant("domain", target, Verb.USE, null);
        when(jdbc.query(anyString(), org.mockito.ArgumentMatchers.<RowMapper<ObjectGrant>>any(),
                eq("1"), eq("PANEL"), eq("USE"), eq("shared"))).thenReturn(List.of(grant));
        when(jdbc.queryForList(anyString(), eq(String.class), eq("1"), eq("PANEL"), eq("USE")))
                .thenReturn(List.of("shared"));

        assertEquals(Map.of(Verb.USE, Set.of("shared")),
                anonymous.objectKeysByVerb("1", Kind.PANEL, Set.of(Verb.USE, Verb.EDIT), Set.of()));
        assertTrue(anonymous.objectEntitlement("system", target, Verb.USE));
        assertFalse(anonymous.objectEntitlement("system", target, Verb.EDIT));
        assertFalse(anonymous.objectEntitlement("system", new ObjectTarget("1", Kind.PANEL,
                "builtin-product-prefix-alone"), Verb.USE));
        assertTrue(anonymous.domainWideObjectEntitlement(Kind.AGENT, Verb.VIEW));
    }

    @Test
    void applicationAuthorizationOnlyExposesEditAsAnObjectPermission() {
        var jdbc = mock(JdbcTemplate.class);
        var anonymous = new AnonymousAuthorization(jdbc);
        var target = new ObjectTarget("1", Kind.APPLICATION, "app-example");

        assertFalse(anonymous.objectEntitlement("admin", target, Verb.EDIT));
        assertFalse(anonymous.objectEntitlement("admin", target, Verb.USE));
        assertFalse(anonymous.objectEntitlement("admin", target, Verb.VIEW));
        var edit = new ObjectGrant(anonymous.domainPolicy("1").policyId(), target, Verb.EDIT, null);
        anonymous.grantObject(edit);
        verify(jdbc).update(contains("INSERT INTO object_policy_grant"), eq("1"), eq("APPLICATION"), eq("app-example"), eq("EDIT"));
        when(jdbc.query(anyString(), org.mockito.ArgumentMatchers.<RowMapper<ObjectGrant>>any(),
                eq("1"), eq("APPLICATION"), eq("EDIT"), eq("app-example"))).thenReturn(List.of(edit));
        assertTrue(anonymous.objectEntitlement("admin", target, Verb.EDIT));
    }

    @Test
    void fullApplicationStartsWithoutLazyBeansOrCircularReferences(
            @org.junit.jupiter.api.io.TempDir java.nio.file.Path directory) throws Exception {
        org.junit.jupiter.api.Assumptions.assumeTrue(
                System.getenv("STARTUP_TEST_DATABASE_URL") != null,
                "Set STARTUP_TEST_DATABASE_URL to a disposable local pgvector PostgreSQL server");
        String classpath =
                java.util.Arrays.stream(
                                System.getProperty("java.class.path")
                                        .split(java.util.regex.Pattern.quote(java.io.File.pathSeparator)))
                        .filter(entry -> !entry.replace('\\', '/').endsWith("/test-classes"))
                        .map(entry -> java.nio.file.Path.of(entry).toAbsolutePath().toString())
                        .collect(java.util.stream.Collectors.joining(java.io.File.pathSeparator));
    classpath +=
        java.io.File.pathSeparator
            + java.nio.file.Path.of("../../packages/data-engine-core/conf-defaults").toRealPath();
        java.nio.file.Path log = directory.resolve("startup.log");
    Process child =
        new ProcessBuilder(
                java.nio.file.Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                "-cp",
                classpath,
                java.nio.file.Path.of("../../scripts/data-engine/StartupContextProbe.java")
                    .toRealPath()
                    .toString(),
                "io.ontomato.dataengine.service.impl.AnonymousIdentityService",
                "io.ontomato.dataengine.service.impl.AnonymousDataPermissionLookup")
            .directory(directory.toFile())
            .redirectErrorStream(true)
            .redirectOutput(log.toFile())
            .start();
        try {
            assertTrue(
                    child.waitFor(90, java.util.concurrent.TimeUnit.SECONDS),
                    "Application startup timed out");
            String output = java.nio.file.Files.readString(log);
            assertEquals(0, child.exitValue(), output);
            assertTrue(output.contains("FULL_CONTEXT_STARTED"), output);
            System.out.println(output);
        } finally {
            if (child.isAlive()) {
                child.destroyForcibly();
                child.waitFor();
            }
        }
    }



    @Test
    void ossBeansAreTheOnlyIdentityAndToolChoices() {
        try (AnnotationConfigApplicationContext ctx = new AnnotationConfigApplicationContext()) {
      ctx.register(
          AnonymousIdentityService.class,
          SingleDomainSvc.class,
          NoopSchemaPermissionService.class,
          OssSuperAdminSeed.class,
          AnonymousDataPermissionLookup.class,
          OssIdentityRuntimeSettings.class,
          AnonymousOrganizationDirectory.class,
          AnonymousPermissionPolicyDirectory.class,
          AnonymousPrincipalDirectory.class);
            ctx.refresh();

            assertEquals(1, ctx.getBeansOfType(IdentityService.class).size());
            assertEquals(1, ctx.getBeansOfType(DomainSvc.class).size());
            assertEquals(1, ctx.getBeansOfType(SchemaPermissionService.class).size());
            assertEquals(1, ctx.getBeansOfType(SuperAdminSeed.class).size());
            assertEquals(1, ctx.getBeansOfType(DataPermissionLookup.class).size());
            assertEquals(1, ctx.getBeansOfType(IdentityRuntimeSettings.class).size());
            assertTrue(ctx.getBeansOfType(JdbcTemplate.class).isEmpty());

            IdentityService identity = ctx.getBean(IdentityService.class);
            User user = identity.getCurrentUser();
            assertEquals("admin", user.getId());
            assertEquals("admin", identity.getCurrentUserId());
            assertEquals("1", user.getDomainId());
            assertTrue(identity.getCurrentUserDataPermission().isFullData());
      assertTrue(
          ctx.getBean(DataPermissionLookup.class).getDataPermission("other", "9").isFullData());

            var organizations = ctx.getBean(OrganizationDirectory.class);
            assertEquals(new OrganizationDirectory.Snapshot(List.of(), List.of(), List.of(), List.of(), List.of()),
                organizations.snapshot(user.getDomainId()));
            assertTrue(organizations.unitInstances(user.getDomainId()).isEmpty());
            assertTrue(organizations.positionInstances(user.getDomainId()).isEmpty());
            assertTrue(organizations.grantInstances(user.getDomainId()).isEmpty());
            assertTrue(organizations.unitCenter(user.getDomainId(), "unit").isEmpty());
            assertTrue(organizations.positionCenter(user.getDomainId(), "post").isEmpty());
            assertTrue(organizations.unitChildLinks(user.getDomainId(), "unit", true, true).links().isEmpty());
            assertTrue(organizations.unitPositionLinks(user.getDomainId(), "post", false).links().isEmpty());
            var policies = ctx.getBean(PermissionPolicyDirectory.class);
            assertEquals(List.of(), policies.listPolicies(user.getDomainId()));
            assertEquals(List.of(), policies.listRolePolicies(user.getDomainId()));
            assertEquals(List.of(), policies.listPolicyDataPermissions(user.getDomainId()));
            var principals = ctx.getBean(IdentityPrincipalDirectory.class);
            assertEquals(Map.of(), principals.principalNames(user.getDomainId(), List.of(user.getId())));
            assertEquals(List.of(), principals.searchRoles(user.getDomainId(), "", 20));

            DomainSvc domains = ctx.getBean(DomainSvc.class);
            assertEquals("1", domains.list().get(0).getId());
            assertThrows(UnsupportedOperationException.class, () -> domains.create("n", "d", "a", "p"));
            assertThrows(UnsupportedOperationException.class, () -> domains.update("1", "n", "d"));
            assertThrows(UnsupportedOperationException.class, () -> domains.delete("1"));

            SchemaPermissionService permissions = ctx.getBean(SchemaPermissionService.class);
            SchemaImportAuthorization prepared = permissions.prepareImport(user);
            assertTrue(prepared.postIds().isEmpty());
      permissions.grantImport(
          new SchemaImportAuthorization(List.of("post-1")), List.of(Map.of("name", "Order")));

            ctx.getBean(SuperAdminSeed.class).initSuperAdmin();

            IdentityRuntimeSettings settings = ctx.getBean(IdentityRuntimeSettings.class);
            assertEquals(Map.of(), settings.ssoSettings());
            assertEquals(Map.of(), settings.ldapSettings());

        }
    }

    @Test
    void enterpriseIdentityAndLicenseAreAbsentFromTheOssClasspath() {
        for (String name : new String[] {
                "cn.dev33.satoken.stp.StpUtil",
                "io.ontomato.dataengine.service.sys.impl.SaTokenIdentityService",
                "io.ontomato.dataengine.service.sys.impl.SuperAdminSeedImpl",
                "io.ontomato.dataengine.service.sys.impl.SchemaPermissionServiceImpl",
                "io.ontomato.dataengine.service.sys.impl.EnterpriseIdentityRuntimeSettings",
                "io.ontomato.dataengine.config.LicenseConfig"}) {
            assertThrows(ClassNotFoundException.class, () -> Class.forName(name), name);
        }
    }

}
