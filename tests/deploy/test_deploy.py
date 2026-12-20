"""Tests deploy/galaxy-mcp-deploy against a fake docker command that keeps its state in files."""

import importlib.machinery
import importlib.util
import json
import os
import stat
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[2]
loader = importlib.machinery.SourceFileLoader("deploy", str(REPO / "deploy/galaxy-mcp-deploy"))
spec = importlib.util.spec_from_loader("deploy", loader)
deploy = importlib.util.module_from_spec(spec)
loader.exec_module(deploy)

REPOSITORY = "ghcr.io/example/galaxy-mcp-service"
TAG = "release-20990102-new"
DIGEST = "sha256:" + "d" * 64
NEW = "sha256:" + "1" * 64
OLD_MCP = "sha256:" + "a" * 64
OLD_BROKER = "sha256:" + "b" * 64
SETTINGS = "MCP_HOST='mcp.example.org'\nGALAXY_MCP_IMAGE='galaxy-mcp-service:release-old'\nBROKER_SECRET='fixture-only'\nGALAXY_INSTANCES_JSON='{\"us\":\"https://usegalaxy.org\"}'\n"

# A fake docker: images in images.json ({reference: {"id": ..., "labels": ...}}), containers in
# containers.json ({service: [image id, health]}); fail-up-<service>-<image id> makes "up" fail.
FAKE_DOCKER = r"""#!/usr/bin/env python3
import json, os, sys
d = os.environ["FAKE_DOCKER"]
images = json.load(open(f"{d}/images.json")); containers = json.load(open(f"{d}/containers.json"))
args = sys.argv[1:]
def resolve(ref):
    if ref in images: return images[ref]
    for image in images.values():
        if image["id"] == ref: return image
    sys.exit(1)
if args[0] == "compose":
    service = args[-1]
    if "ps" in args:
        if service in containers: print("c-" + service)
    elif "up" in args:
        settings = open("data/lightsail.env").read()
        ref = os.environ.get("GALAXY_MCP_IMAGE")
        image = resolve(ref)["id"]
        if os.path.exists(f"{d}/fail-up-{service}-{image}"): print("up failed, BROKER_SECRET=fixture-only"); sys.exit(1)
        containers[service] = [image, "healthy"]
        json.dump(containers, open(f"{d}/containers.json", "w"))
        open(f"{d}/history", "a").write(f"{service} {image}\n")
elif args[0] == "inspect":
    image, health = containers[args[-1][2:]]
    print(image if args[2] == "{{.Image}}" else f"{image} {health}")
elif args[0] == "pull":
    repository, digest = args[1].split("@")
    if args[1] not in images: sys.exit(1)
elif args[0] == "tag":
    images[args[2]] = images[args[1]]; json.dump(images, open(f"{d}/images.json", "w"))
elif args[:2] == ["image", "inspect"]:
    image = resolve(args[-1])
    print(json.dumps(image["labels"]) if "Labels" in " ".join(args) else image["id"])
elif args[:2] == ["ps", "--all"]:
    print("\n".join("c-" + s for s in containers))
elif args[:2] in (["image", "ls"], ["image", "rm"]):
    pass
"""


def labels(tag=TAG, config_format="1"):
    return {
        "org.opencontainers.image.version": tag,
        "org.opencontainers.image.revision": "c" * 40,
        "org.galaxyproject.mcp.config-format": config_format,
    }


class DeployTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.fake = root / "fake"
        (root / "live/data").mkdir(parents=True)
        (root / "live/deploy").mkdir()
        self.fake.mkdir()
        self.settings = root / "live/data/lightsail.env"
        self.settings.write_text(SETTINGS)
        self.settings.chmod(0o600)
        self.images(
            {
                f"{REPOSITORY}@{DIGEST}": {"id": NEW, "labels": labels()},
                "galaxy-mcp-service:release-old": {"id": OLD_MCP, "labels": labels("release-old")},
                "broker-old": {"id": OLD_BROKER, "labels": {}},
            }
        )
        self.containers({"broker": [OLD_BROKER, "healthy"], "mcp": [OLD_MCP, "healthy"]})
        (self.fake / "docker").write_text(FAKE_DOCKER)
        (self.fake / "docker").chmod(0o755)
        env = patch.dict(
            os.environ, {"PATH": f"{self.fake}:{os.environ['PATH']}", "FAKE_DOCKER": str(self.fake)}
        )
        env.start()
        self.addCleanup(env.stop)
        checks = patch.object(deploy.Deploy, "public_checks")
        self.public_checks = checks.start()
        self.addCleanup(checks.stop)
        self.deploy = deploy.Deploy(
            root / "live", "mcp.example.org", REPOSITORY, state=root / "state"
        )
        self.deploy.state.mkdir()
        self.deploy.log = open(root / "deploy.log", "w")
        self.addCleanup(self.deploy.log.close)

    def images(self, images):
        (self.fake / "images.json").write_text(json.dumps(images))

    def containers(self, containers=None):
        if containers is not None:
            (self.fake / "containers.json").write_text(json.dumps(containers))
        return json.loads((self.fake / "containers.json").read_text())

    def fail_up(self, service, image):
        (self.fake / f"fail-up-{service}-{image}").touch()

    def record(self):
        return json.loads((self.deploy.state / "transaction.json").read_text())

    def test_parse_accepts_only_the_commands(self):
        self.assertEqual(deploy.parse(["release", TAG, DIGEST]), ("release", [TAG, DIGEST]))
        self.assertEqual(deploy.parse(["rollback", TAG]), ("rollback", [TAG]))
        for args in (
            ["release", TAG],
            ["release", "release-1;id", DIGEST],
            ["release", TAG, "sha256:xyz"],
            ["rollback", "../x"],
            ["shell"],
            ["release", TAG, DIGEST, "extra"],
        ):
            with self.assertRaises(deploy.Refused):
                deploy.parse(args)

    def test_release_changes_only_the_image_setting(self):
        self.deploy.release(TAG, DIGEST)
        self.assertEqual(self.containers(), {"broker": [NEW, "healthy"], "mcp": [NEW, "healthy"]})
        self.assertEqual(
            self.settings.read_text(),
            SETTINGS.replace("galaxy-mcp-service:release-old", f"{REPOSITORY}@{DIGEST}"),
        )
        self.assertEqual(stat.S_IMODE(self.settings.stat().st_mode), 0o600)
        record = self.record()
        self.assertEqual((record["outcome"], record["image"]), ("released", NEW))
        self.assertEqual(
            record["previous"],
            {"setting": "galaxy-mcp-service:release-old", "broker": OLD_BROKER, "mcp": OLD_MCP},
        )
        self.assertEqual((self.settings.parent / record["backup"]).read_text(), SETTINGS)
        self.assertEqual((self.fake / "history").read_text(), f"broker {NEW}\nmcp {NEW}\n")

    def test_release_refuses_unsuitable_images(self):
        for image_labels, message in [
            (labels("release-20990101-other"), "not labelled"),
            (labels(config_format="2"), "configuration format"),
            ({**labels(), "org.opencontainers.image.revision": ""}, "commit label"),
        ]:
            self.images({f"{REPOSITORY}@{DIGEST}": {"id": NEW, "labels": image_labels}})
            with self.assertRaisesRegex(deploy.Refused, message):
                self.deploy.release(TAG, DIGEST)
        self.assertEqual(self.settings.read_text(), SETTINGS)
        self.assertFalse((self.deploy.state / "transaction.json").exists())

    def test_release_refuses_an_unhealthy_container(self):
        self.containers({"broker": [OLD_BROKER, "unhealthy"], "mcp": [OLD_MCP, "healthy"]})
        with self.assertRaisesRegex(deploy.Refused, "broker must be healthy"):
            self.deploy.release(TAG, DIGEST)

    def test_failed_release_restores_each_previous_image(self):
        self.fail_up("mcp", NEW)
        with self.assertRaisesRegex(RuntimeError, "previous images run again"):
            self.deploy.release(TAG, DIGEST)
        self.assertEqual(
            self.containers(), {"broker": [OLD_BROKER, "healthy"], "mcp": [OLD_MCP, "healthy"]}
        )
        self.assertEqual(self.settings.read_text(), SETTINGS)
        self.assertEqual(self.record()["outcome"], "restored")
        with self.assertRaisesRegex(deploy.Refused, "not the last successful release"):
            self.deploy.rollback(TAG)

    def test_failed_release_keeps_the_last_release_ready_for_rollback(self):
        self.deploy.release(TAG, DIGEST)
        second = "sha256:" + "e" * 64
        self.images(
            {
                **json.loads((self.fake / "images.json").read_text()),
                f"{REPOSITORY}@{second}": {
                    "id": "sha256:" + "2" * 64,
                    "labels": labels("release-20990103-bad"),
                },
            }
        )
        self.fail_up("mcp", "sha256:" + "2" * 64)
        with self.assertRaisesRegex(RuntimeError, "previous images run again"):
            self.deploy.release("release-20990103-bad", second)
        self.assertEqual(self.containers(), {"broker": [NEW, "healthy"], "mcp": [NEW, "healthy"]})
        self.deploy.rollback(TAG)
        self.assertEqual(
            self.containers(), {"broker": [OLD_BROKER, "healthy"], "mcp": [OLD_MCP, "healthy"]}
        )

    def test_interrupted_release_keeps_the_last_release_ready_for_rollback(self):
        self.deploy.release(TAG, DIGEST)
        second = "sha256:" + "e" * 64
        self.images(
            {
                **json.loads((self.fake / "images.json").read_text()),
                f"{REPOSITORY}@{second}": {
                    "id": "sha256:" + "2" * 64,
                    "labels": labels("release-20990103-next"),
                },
            }
        )
        with patch.object(deploy.Deploy, "backup_settings", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.deploy.release("release-20990103-next", second)
        with self.assertRaisesRegex(deploy.Refused, "did not finish"):
            self.deploy.rollback(TAG)
        self.deploy.rollback("release-20990103-next")
        self.assertEqual(self.containers(), {"broker": [NEW, "healthy"], "mcp": [NEW, "healthy"]})
        self.deploy.rollback(TAG)
        self.assertEqual(
            self.containers(), {"broker": [OLD_BROKER, "healthy"], "mcp": [OLD_MCP, "healthy"]}
        )
        self.assertEqual(self.settings.read_text(), SETTINGS)

    def test_release_killed_at_either_of_its_last_two_writes_can_be_rolled_back(self):
        save, write = deploy.Deploy.save, deploy.write_private

        def killed_before_released(self, record, **changes):
            if changes.get("outcome") == "released":
                raise SystemExit("killed")
            save(self, record, **changes)

        def killed_writing_the_last_release(path, content):
            if path.name == "last-release.json":
                raise SystemExit("killed")
            write(path, content)

        for kill in [
            patch.object(deploy.Deploy, "save", killed_before_released),
            patch.object(deploy, "write_private", killed_writing_the_last_release),
        ]:
            with self.subTest(kill=kill.attribute):
                with kill, self.assertRaises(SystemExit):
                    self.deploy.release(TAG, DIGEST)
                self.assertIsNone(self.record().get("outcome"))
                self.assertIn(f"Releases are blocked until: rollback {TAG}.", self.deploy.status())
                with self.assertRaisesRegex(deploy.Refused, "did not finish"):
                    self.deploy.release(TAG, DIGEST)
                self.deploy.rollback(TAG)
                self.assertEqual(
                    self.containers(),
                    {"broker": [OLD_BROKER, "healthy"], "mcp": [OLD_MCP, "healthy"]},
                )
                self.assertNotIn("Last successful release", self.deploy.status())
                with self.assertRaisesRegex(deploy.Refused, "not the last successful release"):
                    self.deploy.rollback(TAG)

    def test_undoing_a_release_killed_at_its_last_write_keeps_the_one_before_ready_for_rollback(
        self,
    ):
        self.deploy.release(TAG, DIGEST)
        second = "sha256:" + "e" * 64
        self.images(
            {
                **json.loads((self.fake / "images.json").read_text()),
                f"{REPOSITORY}@{second}": {
                    "id": "sha256:" + "2" * 64,
                    "labels": labels("release-20990103-next"),
                },
            }
        )
        save = deploy.Deploy.save

        def killed_before_released(self, record, **changes):
            if changes.get("outcome") == "released":
                raise SystemExit("killed")
            save(self, record, **changes)

        with (
            patch.object(deploy.Deploy, "save", killed_before_released),
            self.assertRaises(SystemExit),
        ):
            self.deploy.release("release-20990103-next", second)
        self.deploy.rollback("release-20990103-next")
        self.assertEqual(self.containers(), {"broker": [NEW, "healthy"], "mcp": [NEW, "healthy"]})
        self.deploy.rollback(TAG)
        self.assertEqual(
            self.containers(), {"broker": [OLD_BROKER, "healthy"], "mcp": [OLD_MCP, "healthy"]}
        )
        with self.assertRaisesRegex(deploy.Refused, "not the last successful release"):
            self.deploy.rollback(TAG)

    def test_failed_restore_blocks_releases_until_rollback(self):
        self.fail_up("mcp", NEW)
        self.fail_up("mcp", OLD_MCP)
        with self.assertRaisesRegex(RuntimeError, "could not be restored"):
            self.deploy.release(TAG, DIGEST)
        self.assertEqual(self.record()["outcome"], "recovery-needed")
        with self.assertRaisesRegex(deploy.Refused, "did not finish"):
            self.deploy.release(TAG, DIGEST)
        (self.fake / f"fail-up-mcp-{OLD_MCP}").unlink()
        self.deploy.rollback(TAG)
        self.assertEqual(
            self.containers(), {"broker": [OLD_BROKER, "healthy"], "mcp": [OLD_MCP, "healthy"]}
        )
        self.assertEqual(self.record()["outcome"], "rolled-back")

    def test_rollback_restores_broker_and_mcp_separately_and_keeps_other_settings(self):
        self.deploy.release(TAG, DIGEST)
        self.settings.write_text(self.settings.read_text().replace("fixture-only", "rotated-later"))
        self.deploy.rollback(TAG)
        self.assertEqual(
            self.containers(), {"broker": [OLD_BROKER, "healthy"], "mcp": [OLD_MCP, "healthy"]}
        )
        self.assertEqual(
            self.settings.read_text(), SETTINGS.replace("fixture-only", "rotated-later")
        )
        with self.assertRaisesRegex(deploy.Refused, "already rolled back"):
            self.deploy.rollback(TAG)

    def test_interrupted_release_and_rollback_resume(self):
        self.deploy.release(TAG, DIGEST)
        record = self.record()
        del record["outcome"]
        record["phase"] = "broker"
        (self.deploy.state / "transaction.json").write_text(json.dumps(record))
        with self.assertRaisesRegex(deploy.Refused, "did not finish"):
            self.deploy.release(TAG, DIGEST)
        self.fail_up("mcp", OLD_MCP)
        with self.assertRaisesRegex(RuntimeError, "rollback stopped"):
            self.deploy.rollback(TAG)
        (self.fake / f"fail-up-mcp-{OLD_MCP}").unlink()
        self.deploy.rollback(TAG)
        self.assertEqual(
            self.containers(), {"broker": [OLD_BROKER, "healthy"], "mcp": [OLD_MCP, "healthy"]}
        )

    def test_rollback_refuses_a_changed_image_setting_or_other_release(self):
        self.deploy.release(TAG, DIGEST)
        with self.assertRaisesRegex(deploy.Refused, "not the last successful release"):
            self.deploy.rollback("release-20990101-other")
        self.settings.write_text(
            self.settings.read_text().replace(
                f"{REPOSITORY}@{DIGEST}", "galaxy-mcp-service:by-hand"
            )
        )
        with self.assertRaisesRegex(deploy.Refused, "changed since the release"):
            self.deploy.rollback(TAG)

    def test_status_tells_running_from_interrupted(self):
        self.deploy.release(TAG, DIGEST)
        self.assertIn(
            f"outcome released.\nLast successful release: {TAG}; to undo it: rollback {TAG}.",
            self.deploy.status(),
        )
        record = self.record()
        del record["outcome"]
        (self.deploy.state / "transaction.json").write_text(json.dumps(record))
        self.assertIn(
            f"outcome interrupted.\nReleases are blocked until: rollback {TAG}.",
            self.deploy.status(),
        )
        self.assertIn("outcome running.", self.deploy.status("pid 7, release"))


if __name__ == "__main__":
    unittest.main()
