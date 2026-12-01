package io.ontomato.dataengine.service.impl;

import java.util.Map;

import org.springframework.stereotype.Component;

import io.ontomato.dataengine.service.IdentityRuntimeSettings;

/**
 * OSS runtime document keeps the sso key and carries no enterprise fields.
 */
@Component
public class OssIdentityRuntimeSettings implements IdentityRuntimeSettings {

    @Override
    public Object ssoSettings() {
        return Map.of();
    }
}
