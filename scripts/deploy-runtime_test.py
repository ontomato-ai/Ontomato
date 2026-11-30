"""Configuration migration and Compose boundaries, without starting application images."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("prepare", ROOT / "deploy/prepare-env.py")
prepare = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prepare)


class RuntimeDeployment(unittest.TestCase):
    def test_upgrade_generates_once_preserves_old_secrets_and_rejects_duplicate(self):
        with tempfile.TemporaryDirectory() as temp:
            env = Path(temp) / ".env"
            original = "POSTGRES_PASSWORD=keep-pg\nONTOMATO_MODEL_RUNTIME_TOKEN=keep-model\n"
            env.write_text(original)
            prepare.prepare(env)
            written = env.read_text()
            self.assertTrue(written.startswith(original))
            self.assertRegex(written, r"AGENT_RUNTIME_SERVICE_TOKEN=[A-Za-z0-9_-]{43}\n")
            self.assertRegex(written, r"PRAXIS_ADMIN_TOKEN=[A-Za-z0-9_-]{43}\n")
            self.assertRegex(written, r"PRAXIS_SECRET_KEY=[A-Za-z0-9_-]{43}\n")
            self.assertRegex(written, r"SA_TOKEN_JWT_SECRET=[A-Za-z0-9_-]{43}\n")
            self.assertRegex(written, r"ONTOMATO_AUTH_SALT=[A-Za-z0-9_-]{43}\n")
            self.assertNotIn("ONTOMATO_INITIAL_SUPER_ADMIN_PASSWORD=", written)
            self.assertEqual(env.stat().st_mode & 0o777, 0o600)
            prepare.prepare(env)
            self.assertEqual(env.read_text(), written)
            # Explicitly provided ONTOMATO_INITIAL_SUPER_ADMIN_PASSWORD is preserved untouched.
            with_super_admin = written + "ONTOMATO_INITIAL_SUPER_ADMIN_PASSWORD=operator-chosen-pass\n"
            env.write_text(with_super_admin)
            prepare.prepare(env)
            self.assertEqual(env.read_text(), with_super_admin)
            env.write_text(written + "AGENT_RUNTIME_SERVICE_TOKEN=duplicate\n")
            with self.assertRaisesRegex(ValueError, "Duplicate"):
                prepare.prepare(env)

    def test_auth_salt_file_imports_from_env_or_raw_file_and_rejects_conflict(self):
        with tempfile.TemporaryDirectory() as temp:
            env = Path(temp) / ".env"
            env.write_text("POSTGRES_PASSWORD=keep-pg\n")
            salt_env = Path(temp) / "legacy-salt.env"
            salt_env.write_text("# private salt\nONTOMATO_AUTH_SALT=fixture-legacy-salt-1\n")
            prepare.prepare(env, auth_salt_file=salt_env)
            written = env.read_text()
            self.assertIn("ONTOMATO_AUTH_SALT=fixture-legacy-salt-1\n", written)
            self.assertRegex(written, r"SA_TOKEN_JWT_SECRET=[A-Za-z0-9_-]{43}\n")
            self.assertEqual(env.stat().st_mode & 0o777, 0o600)
            # Re-importing the exact same salt via raw single-line file is idempotent.
            raw_same = Path(temp) / "raw-same.txt"
            raw_same.write_text("fixture-legacy-salt-1\n")
            prepare.prepare(env, auth_salt_file=raw_same)
            self.assertEqual(env.read_text(), written)
            # A conflicting salt file is rejected without echoing the salt value.
            raw_conflict = Path(temp) / "raw-conflict.txt"
            raw_conflict.write_text("different-fixture-salt\n")
            with self.assertRaises(ValueError) as ctx:
                prepare.prepare(env, auth_salt_file=raw_conflict)
            self.assertIn("does not match --auth-salt-file", str(ctx.exception))
            self.assertNotIn("fixture-legacy-salt-1", str(ctx.exception))
            self.assertNotIn("different-fixture-salt", str(ctx.exception))

    def test_compose_templates_share_credential_and_isolate_runtime_storage(self):
        root, workbench, database, overlay = ROOT, "ontomato", "ontomato", "ghcr"
        with tempfile.TemporaryDirectory() as temp:
            # Compose reads the service-level `env_file: .env` relative to the project
            # directory, not the --env-file override, so the project has to own the
            # prepared file. Copying the templates keeps this test off any local
            # deploy/.env that a checkout does not contain.
            project = Path(temp) / "deploy"
            project.mkdir()
            for name in ("docker-compose.yml", f"docker-compose.{overlay}.yml", "initdb.sql"):
                (project / name).write_bytes((root / "deploy" / name).read_bytes())
            env = project / ".env"
            env.write_text((root / "deploy/.env.example").read_text() +
                           "\nARCH=amd64\nPOSTGRES_PASSWORD=test-pg\nPUBLIC_HOST=127.0.0.1\n"
                           "ONTOMATO_MODEL_RUNTIME_TOKEN=test-model-key\nONTOMATO_VERSION=fixture-version\n")
            prepare.prepare(env)
            result = subprocess.run(["docker", "compose", "--project-directory", str(project),
                "--env-file", str(env), "-f", str(project / "docker-compose.yml"),
                "-f", str(project / f"docker-compose.{overlay}.yml"), "config", "--no-env-resolution", "--format", "json"],
                text=True, capture_output=True, env={k: v for k, v in os.environ.items() if k != "AGENT_RUNTIME_SERVICE_TOKEN"})
            self.assertEqual(result.returncode, 0, result.stderr)
            services = json.loads(result.stdout)["services"]
            runtime = services["agent-runtime"]
            settings = runtime["environment"]
            hosts = json.loads(settings["AGENT_RUNTIME_HOSTS"])
            self.assertEqual(hosts[0]["token"], services[workbench]["environment"]["AGENT_RUNTIME_SERVICE_TOKEN"])
            self.assertEqual(settings["AGENT_RUNTIME_DATABASE"], database)
            self.assertEqual(settings["AGENT_RUNTIME_SCHEMA"], "agent_runtime")
            self.assertNotIn("ports", runtime)
            self.assertEqual(runtime["volumes"][0]["target"], "/data")
            self.assertIn("/ontomato-agent-runtime:", runtime["image"])
            self.assertIn("agent-runtime", services[workbench]["depends_on"])


if __name__ == "__main__":
    unittest.main()
