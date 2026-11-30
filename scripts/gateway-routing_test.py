"""Check actual upstream request lines using the gateway's pinned Nginx base, without product images."""
import gzip
import http.client
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
import uuid

ROOT = Path(__file__).resolve().parents[1]
RECIPE = ROOT / "docker/gateway"
# The production recipe owns the base image and its digest.
IMAGE = next(line.split()[1] for line in (RECIPE / "Dockerfile").read_text().splitlines()
             if line.startswith("FROM "))


def docker(*args):
    return subprocess.run(["docker", *args], check=True, text=True, capture_output=True).stdout.strip()


class GatewayRoutingTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        docker("info", "--format", "{{.ServerVersion}}")
        present = subprocess.run(["docker", "image", "inspect", IMAGE], capture_output=True)
        if present.returncode:
            docker("pull", IMAGE)

    def check_routes(self, prefix, development):
        name = "ontomato-gateway-routing-" + uuid.uuid4().hex[:12]
        legacy = "data-agent" if prefix else "ontomato"
        web_mount = prefix + "/" if development else "/"
        with tempfile.TemporaryDirectory(prefix="ontomato-gateway-routing-") as temp:
            echoes = Path(temp) / "echo.conf"
            # Separate loopback upstreams distinguish a correct URI from routing to the wrong service.
            echoes.write_text("\n".join(
                f'''server {{
  listen 127.0.0.1:{port};
  location = /api/gzip-probe {{
    default_type application/json;
    add_header X-Echo-Upstream {service};
    return 200 "{{\\"payload\\":\\"{'x' * 2048}\\"}}";
  }}
  location = /api/sse-probe {{
    default_type text/event-stream;
    add_header X-Echo-Upstream {service};
    return 200 "data: {'y' * 2048}\\n\\n";
  }}
  location / {{
    default_type text/plain;
    add_header X-Echo-Upstream {service};
    return 200 "$request\\n";
  }}
}}'''
                for port, service in [(9001, "java"), (9002, "node"), (9004, "web")]
            ))
            args = ["run", "--detach", "--pull=never", "--name", name,
                    "--publish", "127.0.0.1::80", "--entrypoint", "/bin/sh"]
            for source, destination in [
                (RECIPE / "docker-entrypoint.sh", "/gateway-entrypoint.sh"),
                (RECIPE / "nginx.conf.template", "/etc/nginx/templates/gateway.conf.template"),
                (echoes, "/etc/nginx/conf.d/echo.conf"),
            ]:
                args += ["--volume", f"{source}:{destination}:ro"]
            for key, value in {
                "PUBLIC_BASE_PATH": prefix, "LEGACY_API_PREFIX": legacy,
                "WORKBENCH_UPSTREAM": "127.0.0.1:9002", "WEB_UPSTREAM": "127.0.0.1:9004",
                "JAVA_UPSTREAM": "127.0.0.1:9001",
                "WEB_MOUNT": web_mount,
            }.items():
                args += ["--env", f"{key}={value}"]
            try:
                docker(*args, IMAGE, "/gateway-entrypoint.sh", "/bin/sh", "-c",
                       'nginx -t && exec nginx -g "daemon off;"')
                port = int(docker("port", name, "80/tcp").rsplit(":", 1)[1])
                deadline = time.monotonic() + 15
                while True:
                    try:
                        self.request(port, prefix + "/")
                        break
                    except (OSError, http.client.HTTPException):
                        if time.monotonic() >= deadline:
                            self.fail("Gateway startup failed:\n" + docker("logs", name))
                        time.sleep(0.1)

                # Encoded delimiters, double encoding and repeated query keys must arrive verbatim.
                suffix = "files/report%20%E4%B8%AD%E6%96%87%2Fpart%3Fname%2520.txt"
                query = "?q=a%20b&q=%E4%B8%AD%E6%96%87&slash=%2F&question=%3F&empty="
                for source, target, service in [
                    ("/api/data-query/", "/", "java"),
                    ("/api/resources/", "/api/resources/", "node"),
                    ("/api/praxis/", "/api/praxis/", "node"),
                    (f"/{legacy}/", "/", "java"),
                    ("/assets/", web_mount + "assets/", "web"),
                ]:
                    for params in ["", query]:
                        request_target = prefix + source + suffix + params
                        with self.subTest(prefix=prefix, development=development, target=request_target):
                            self.assert_upstream(port, request_target, target + suffix + params, service)

                for source, target, service in [
                    ("/api/data-query", "/", "java"),
                    ("/api/data-query/", "/", "java"),
                    ("/api", "/api", "node"),
                    ("/mcp/analysis-agents", "/mcp/analysis-agents", "node"),
                    ("/config.js", "/config.js", "node"),
                    ("/api/auth/publicKey", "/sso/publicKey", "java"),
                    ("/api/auth/verifyTicket", "/sso/verifyTicket", "java"),
                ]:
                    for params in ["", query]:
                        with self.subTest(prefix=prefix, development=development, source=source, query=params):
                            self.assert_upstream(port, prefix + source + params, target + params, service)
                self.assert_upstream(port, prefix + "/api/data-query/" + suffix + query,
                                     "/" + suffix + query, "java", method="POST")
                for method, path in [("GET", "/internal/"), ("POST", "/internal/scheduled-agent/status"),
                                     ("POST", "/Internal/scheduled-agent/status")]:
                    with self.subTest(prefix=prefix, development=development, path=path):
                        status, upstream, _ = self.request(port, prefix + path, method)
                        self.assertEqual((status, upstream), (404, None))
                connection = http.client.HTTPConnection("127.0.0.1", port)
                connection.request("GET", prefix + "/ontology-manager/?view=assets")
                response = connection.getresponse()
                self.assertEqual((response.status, response.getheader("Location")),
                                 (302, prefix + "/?__manager=1&view=assets"))
                connection.close()
                # Large JSON/JS payloads are gzipped when requested, while SSE streams stay uncompressed.
                for path, expect_gzip, expected_marker in [
                    (prefix + "/api/gzip-probe", True, "xxxx"),
                    (prefix + "/api/sse-probe", False, "yyyy"),
                ]:
                    with self.subTest(prefix=prefix, development=development, gzip_probe=path):
                        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
                        try:
                            conn.request("GET", path, headers={"Accept-Encoding": "gzip"})
                            resp = conn.getresponse()
                            raw = resp.read()
                            self.assertEqual(resp.status, 200)
                            if expect_gzip:
                                self.assertEqual(resp.getheader("Content-Encoding"), "gzip")
                                self.assertIn(expected_marker, gzip.decompress(raw).decode())
                            else:
                                self.assertIsNone(resp.getheader("Content-Encoding"))
                                self.assertIn(expected_marker, raw.decode())
                        finally:
                            conn.close()
                print(f"nginx -t, legacy redirect and upstream request lines passed: prefix={prefix or '/'} "
                      f"mode={'development' if development else 'production'}", flush=True)
            finally:
                subprocess.run(["docker", "rm", "--force", name], capture_output=True)

    @staticmethod
    def request(port, target, method="GET"):
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
        try:
            connection.request(method, target, body=b"probe" if method == "POST" else None)
            response = connection.getresponse()
            return response.status, response.getheader("X-Echo-Upstream"), response.read().decode()
        finally:
            connection.close()

    def assert_upstream(self, port, source, target, service, method="GET"):
        status, actual_service, request_line = self.request(port, source, method)
        self.assertEqual((status, actual_service, request_line),
                         (200, service, f"{method} {target} HTTP/1.1\n"))

    def test_root_production(self):
        self.check_routes("", False)

    def test_prefixed_production(self):
        self.check_routes("/wenshu", False)

    def test_root_development(self):
        self.check_routes("", True)

    def test_prefixed_development(self):
        self.check_routes("/wenshu", True)


if __name__ == "__main__":
    unittest.main()
