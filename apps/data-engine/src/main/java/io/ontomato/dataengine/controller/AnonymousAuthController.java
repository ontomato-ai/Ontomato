package io.ontomato.dataengine.controller;

import io.ontomato.dataengine.core.bean.R;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.service.IdentityService;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class AnonymousAuthController {
    private final IdentityService identity;

    public AnonymousAuthController(IdentityService identity) {
        this.identity = identity;
    }

    @PostMapping("/sso/verify")
    public R<User> verify() {
        return R.of(identity.getCurrentUser());
    }

    /**
     * Open-source edition installs no identity plugins; return 403 so Nginx auth_request
     * refuses /identity-plugins/* cleanly instead of turning 404 into 500.
     */
    @GetMapping("/internal/identity-plugins/route")
    public ResponseEntity<Void> identityPluginRoute() {
        return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
    }
}
