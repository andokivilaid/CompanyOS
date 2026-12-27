"""Isolated protocol model, NOT an AWS listener or an exact AWS cipher implementation.
Run: OPENSSL=/path/to/openssl-3.5/bin/openssl uv run --python 3.12 tls_compatibility.py
"""
import os
import socket
import subprocess
import tempfile
import unittest
from pathlib import Path

OPENSSL = os.environ.get("OPENSSL", "openssl")


class Compatibility(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.directory = tempfile.TemporaryDirectory()
        cls.cert = str(Path(cls.directory.name) / "localhost.pem")
        cls.key = str(Path(cls.directory.name) / "localhost.key")
        subprocess.run([OPENSSL, "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                        "-keyout", cls.key, "-out", cls.cert, "-days", "1",
                        "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
                       check=True, capture_output=True)

    @classmethod
    def tearDownClass(cls):
        cls.directory.cleanup()

    def handshake(self, server_groups, protocol, client_groups):
        with socket.socket() as reservation:
            reservation.bind(("127.0.0.1", 0))
            port = reservation.getsockname()[1]
        server = subprocess.Popen([OPENSSL, "s_server", "-accept", f"127.0.0.1:{port}",
                                   "-cert", self.cert, "-key", self.key, "-groups", server_groups,
                                   "-min_protocol", "TLSv1.2", "-max_protocol", "TLSv1.3", "-www"],
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        try:
            # s_server announces readiness only after binding the loopback socket.
            for line in server.stdout:
                if line.strip() == "ACCEPT":
                    break
            result = subprocess.run([OPENSSL, "s_client", "-connect", f"127.0.0.1:{port}",
                                     "-servername", "localhost", "-verify_hostname", "localhost",
                                     "-verify_return_error", "-CAfile", self.cert, protocol,
                                     "-groups", client_groups, "-brief"],
                                    input="", text=True, capture_output=True, timeout=10)
            return result
        finally:
            server.terminate()
            server.communicate(timeout=10)

    def test_candidate_hybrid(self):
        result = self.handshake("X25519MLKEM768:X25519:P-256", "-tls1_3", "X25519MLKEM768")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("X25519MLKEM768", result.stderr)
        self.assertIn("Verification: OK", result.stderr)

    def test_candidate_classical_tls13(self):
        result = self.handshake("X25519MLKEM768:X25519:P-256", "-tls1_3", "X25519")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("TLSv1.3", result.stderr)
        self.assertIn("X25519", result.stderr)
        self.assertIn("Verification: OK", result.stderr)

    def test_candidate_legacy_tls12(self):
        result = self.handshake("X25519MLKEM768:X25519:P-256", "-tls1_2", "P-256")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("TLSv1.2", result.stderr)
        self.assertIn("Verification: OK", result.stderr)

    def test_rollback_rejects_hybrid_only(self):
        result = self.handshake("X25519:P-256", "-tls1_3", "X25519MLKEM768")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("alert handshake failure", result.stderr)

    def test_rollback_classical(self):
        result = self.handshake("X25519:P-256", "-tls1_3", "X25519")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Verification: OK", result.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
