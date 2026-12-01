import { qualifiedTable as t } from "../../postgres";
import type { QueryableClient } from "../helpers";
export async function ensureAssistantSchema(c: QueryableClient) {
  const legacy = await c.query(`SELECT to_regclass($1) IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass($1) AND attname='retrieval_scope_id' AND NOT attisdropped) AS incompatible`, [t("assistant_turns")]);
  if (legacy.rows[0]?.incompatible) throw new Error("Assistant retrieval ownership requires the release conversion before startup");
  await c.query(`CREATE TABLE IF NOT EXISTS ${t("assistant_external_threads")} (
    domain_id text NOT NULL, owner_id text NOT NULL, alias text NOT NULL, session_id uuid NOT NULL,
    PRIMARY KEY(domain_id,owner_id,alias));
  CREATE TABLE IF NOT EXISTS ${t("assistant_agents")} (
    id uuid PRIMARY KEY, domain_id text NOT NULL, kind text NOT NULL, name text NOT NULL,
    description text NOT NULL DEFAULT '', icon text, enabled boolean NOT NULL DEFAULT true,
    system_prompt text NOT NULL, model_selection jsonb NOT NULL DEFAULT '{"modelId":null}',
    skills jsonb NOT NULL DEFAULT '[]', class_names jsonb NOT NULL DEFAULT '[]',
    enabled_mcp_service_ids jsonb NOT NULL DEFAULT '[]',
    application_id text NOT NULL DEFAULT 'agents',
    sort_order integer NOT NULL DEFAULT 0, UNIQUE(domain_id,kind));
  ALTER TABLE ${t("assistant_agents")} ADD COLUMN IF NOT EXISTS owner_id text;
  ALTER TABLE ${t("assistant_agents")} ADD COLUMN IF NOT EXISTS application_id text NOT NULL DEFAULT 'agents';
  ALTER TABLE ${t("assistant_agents")} ADD COLUMN IF NOT EXISTS engine text NOT NULL DEFAULT 'pi';
  ALTER TABLE ${t("assistant_agents")} DROP COLUMN IF EXISTS graph_scope;
  ALTER TABLE ${t("assistant_agents")} ADD COLUMN IF NOT EXISTS enabled_mcp_service_ids jsonb NOT NULL DEFAULT '[]';
  ALTER TABLE ${t("assistant_agents")} ADD COLUMN IF NOT EXISTS delegation_targets jsonb;
  CREATE TABLE IF NOT EXISTS ${t("ops_diagnosis_settings")} (
    domain_id text PRIMARY KEY, model_selection jsonb NOT NULL);
  CREATE TABLE IF NOT EXISTS ${t("assistant_sessions")} (
    id uuid PRIMARY KEY, domain_id text NOT NULL, owner_id text NOT NULL,
    agent_id uuid NOT NULL,
    title text NOT NULL DEFAULT '', latest_run_id uuid, created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now());
  ALTER TABLE ${t("assistant_sessions")} ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'user' CHECK (origin IN ('user','scheduled','delegated'));
  ALTER TABLE ${t("assistant_sessions")} DROP CONSTRAINT IF EXISTS assistant_sessions_origin_check;
  ALTER TABLE ${t("assistant_sessions")} ADD CONSTRAINT assistant_sessions_origin_check CHECK (origin IN ('user','scheduled','delegated'));
  CREATE INDEX IF NOT EXISTS assistant_sessions_owner ON ${t("assistant_sessions")}(domain_id,owner_id,updated_at DESC,id DESC);
  CREATE TABLE IF NOT EXISTS ${t("assistant_turns")} (
    id uuid PRIMARY KEY, session_id uuid NOT NULL REFERENCES ${t("assistant_sessions")}(id) ON DELETE CASCADE,
    retrieval_scope_id uuid, governance_record_id uuid, request_seq integer NOT NULL, input_hash text NOT NULL, class_names jsonb NOT NULL DEFAULT '[]', admitted boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(session_id,request_seq));
  CREATE TABLE IF NOT EXISTS ${t("assistant_feedback")} (
    id uuid PRIMARY KEY, session_id uuid NOT NULL REFERENCES ${t("assistant_sessions")}(id) ON DELETE CASCADE,
    run_id uuid NOT NULL, target_kind text NOT NULL, target_id uuid NOT NULL,
    rating text NOT NULL, text text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE(session_id,run_id,target_kind,target_id));
  CREATE TABLE IF NOT EXISTS ${t("assistant_auxiliary_sessions")} (
    id uuid PRIMARY KEY, domain_id text NOT NULL, owner_id text NOT NULL, parent_session_id uuid,
    created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE IF NOT EXISTS ${t("user_memories")} (
    domain_id text NOT NULL, user_id text NOT NULL, key text NOT NULL, value jsonb NOT NULL,
    PRIMARY KEY(domain_id,user_id,key));
  CREATE TABLE IF NOT EXISTS ${t("user_preferences")} (
    user_id text NOT NULL, key text NOT NULL, value jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(user_id,key));`);
  await c.query(`ALTER TABLE ${t("assistant_turns")} ALTER COLUMN retrieval_scope_id DROP NOT NULL;
    ALTER TABLE ${t("assistant_turns")} ADD COLUMN IF NOT EXISTS governance_record_id uuid`);
  // settled: the turn's child retrievals have been closed after it ended. The former open column was written and
  // never read; turns it marked closed had their children closed by the reads of that time, so it seeds settled
  // once and is then dropped.
  await c.query(`ALTER TABLE ${t("assistant_turns")} ADD COLUMN IF NOT EXISTS settled boolean`);
  const legacyOpen = await c.query(`SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass($1) AND attname='open' AND NOT attisdropped) AS present`, [t("assistant_turns")]);
  if (legacyOpen.rows[0]?.present)
    await c.query(`UPDATE ${t("assistant_turns")} SET settled = NOT open WHERE settled IS NULL;
      ALTER TABLE ${t("assistant_turns")} DROP COLUMN open`);
  await c.query(`UPDATE ${t("assistant_turns")} SET settled=false WHERE settled IS NULL;
    ALTER TABLE ${t("assistant_turns")} ALTER COLUMN settled SET DEFAULT false, ALTER COLUMN settled SET NOT NULL;
    DROP INDEX IF EXISTS ${t("assistant_turns_unsettled")};
    CREATE INDEX IF NOT EXISTS assistant_turns_unsettled_order ON ${t("assistant_turns")}(created_at,id) WHERE NOT settled;
    ALTER TABLE ${t("assistant_turns")} ADD COLUMN IF NOT EXISTS quality_pending boolean NOT NULL DEFAULT false;
    CREATE INDEX IF NOT EXISTS assistant_turns_quality_pending_order ON ${t("assistant_turns")}(created_at,id) WHERE settled AND quality_pending`);
  for (const name of ["assistant_agents", "ops_diagnosis_settings"]) {
    await c.query(`ALTER TABLE ${t(name)} ADD COLUMN IF NOT EXISTS model_reference_migrated boolean NOT NULL DEFAULT false;
      ALTER TABLE ${t(name)} ALTER COLUMN model_reference_migrated SET DEFAULT true`);
  }

}
