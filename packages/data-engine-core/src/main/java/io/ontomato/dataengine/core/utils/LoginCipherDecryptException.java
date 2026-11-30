package io.ontomato.dataengine.core.utils;

import io.ontomato.dataengine.core.exception.ServiceException;

/**
 * Thrown when an RSA-encrypted login or password payload cannot be decrypted with the current instance key
 * (for example, after a service restart rotated the in-memory ephemeral key pair).
 */
public class LoginCipherDecryptException extends ServiceException {

    public static final int CODE = 409;
    public static final String ERROR_MARKER = "AUTH_KEY_EXPIRED";

    public LoginCipherDecryptException(Throwable cause) {
        super("Login encryption key has expired; please refresh and retry", cause);
    }
}
