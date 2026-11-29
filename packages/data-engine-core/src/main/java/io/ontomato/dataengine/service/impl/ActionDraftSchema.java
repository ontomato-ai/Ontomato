package io.ontomato.dataengine.service.impl;

import jakarta.annotation.PostConstruct;
import org.springframework.context.annotation.DependsOn;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

/** Initializes draft storage independently of action execution. */
@Component
@DependsOn("jdbcInitDb")
class ActionDraftSchema {
  private final JdbcTemplate jdbc;

  ActionDraftSchema(JdbcTemplate jdbc) {
    this.jdbc = jdbc;
  }

  @PostConstruct
  void initialize() {
    jdbc.update(
        """
        CREATE TABLE IF NOT EXISTS action_drafts (
          id uuid PRIMARY KEY,
          domain_id text NOT NULL,
          owner_id text NOT NULL,
          session_id uuid,
          run_id uuid,
          code_hash text NOT NULL,
          draft_hash text,
          program text NOT NULL,
          parameters jsonb NOT NULL,
          return_def jsonb NOT NULL,
          result jsonb NOT NULL,
          action jsonb NOT NULL,
          definition jsonb NOT NULL,
          explanation_missing boolean NOT NULL DEFAULT false,
          created_at timestamptz NOT NULL DEFAULT now(),
          expires_at timestamptz NOT NULL,
          consumed_at timestamptz);
        CREATE INDEX IF NOT EXISTS action_drafts_owner ON action_drafts(domain_id,owner_id,created_at DESC);
        ALTER TABLE action_drafts ADD COLUMN IF NOT EXISTS draft_hash text;
        """);
  }
}
