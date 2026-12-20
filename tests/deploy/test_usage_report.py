import importlib.util
import json
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("usage_report", REPO / "deploy/usage-report.py")
usage_report = importlib.util.module_from_spec(spec)
spec.loader.exec_module(usage_report)


class UsageReportTest(unittest.TestCase):
    def test_counts_people_and_calls_without_printing_hashes(self):
        today = date.today()
        yesterday = (today - timedelta(days=1)).isoformat()
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "active").mkdir()
            (root / "calls").mkdir()
            (root / "seen.txt").write_text("hash-a\nhash-b\n")
            (root / "days.jsonl").write_text(
                json.dumps({"period": yesterday, "users": 2, "new_users": 2}) + "\n"
            )
            (root / "active" / f"day-{today.isoformat()}.txt").write_text("hash-a\nhash-c\n")
            (root / "active" / f"month-{today.isoformat()[:7]}.txt").write_text(
                "hash-a\nhash-b\nhash-c\n"
            )
            calls = [
                ("run_tool", "https://claude.ai/oauth/x", "us", True),
                ("run_tool", "https://claude.ai/oauth/x", "us", False),
                ("get_histories", "https://chatgpt.com/oauth/codex/client.json", "eu", True),
            ]
            (root / "calls" / f"{today.isoformat()}.jsonl").write_text(
                "".join(
                    json.dumps({"tool": t, "client": c, "site": s, "ok": ok}) + "\n"
                    for t, c, s, ok in calls
                )
            )

            text = usage_report.report(root, 30)

        self.assertIn("Users so far: 3", text)
        self.assertIn(f"{yesterday}      2    2", text)
        self.assertIn(f"{today.isoformat()}      2    1  (so far)", text)
        self.assertIn("Tool calls, last 30 days: 3", text)
        self.assertRegex(text, r"run_tool\s+2\s+1")
        self.assertIn("By app:  Claude 2, ChatGPT/Codex 1", text)
        self.assertNotIn("hash-", text)


if __name__ == "__main__":
    unittest.main()
