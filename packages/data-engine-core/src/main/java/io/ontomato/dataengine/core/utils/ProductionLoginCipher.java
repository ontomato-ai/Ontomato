package io.ontomato.dataengine.core.utils;

import io.ontomato.dataengine.core.exception.ServiceException;

import cn.hutool.core.util.CharsetUtil;
import cn.hutool.crypto.asymmetric.KeyType;
import cn.hutool.crypto.asymmetric.RSA;

/**
 * Public-key encryption for outbound login requests using a target instance's RSA public key.
 * A null private key must not be sent through a helper that substitutes a default key pair.
 */
public final class ProductionLoginCipher {

    private ProductionLoginCipher() {
    }

    public static String encrypt(String source, String publicKey) {
        if (publicKey == null || publicKey.isBlank()) {
            throw new ServiceException("Login public key is required");
        }
        try {
            String normalized = publicKey
                    .replace("-----BEGIN PUBLIC KEY-----", "")
                    .replace("-----END PUBLIC KEY-----", "")
                    .replaceAll("\\s+", "");
            RSA rsa = new RSA(null, normalized);
            return rsa.encryptBase64(source, CharsetUtil.CHARSET_UTF_8, KeyType.PublicKey);
        } catch (Exception e) {
            throw new ServiceException("Invalid username or password!");
        }
    }
}
