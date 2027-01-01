"""Loopback-only smoke test launched by test/python-sdk.test.js."""
import hashlib
import os
import unittest
from datetime import datetime, timedelta, timezone
from uuid import uuid4
from unittest.mock import patch

from mandate_client import Client, MandateError


def key():
    return str(uuid4())


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


class Lifecycle(unittest.TestCase):
    def test_guardrails(self):
        for origin in ("http://example.org", "https://example.org/redirect", "https://a@b"):
            with self.assertRaises(ValueError):
                Client(origin, "token")
        api = Client("https://example.org", "token")
        with self.assertRaises(ValueError):
            api.decide("../a", {}, key=key())
        with self.assertRaises(ValueError):
            api.authorize({}, key="bad\r\nkey")
        with self.assertRaises(TypeError):
            api.authorize({})
        with patch.object(api, "_post", return_value={"id": "dec_test", "outcome": "UNKNOWN"}):
            with self.assertRaises(MandateError):
                api.authorize({}, key=key())
        with patch.object(api, "_post", return_value={"valid": "false"}):
            with self.assertRaises(MandateError):
                api.verify({}, key=key())

    def test_approval(self):
        base = os.environ["FIXTURE_URL"]
        owner, agent, reviewer = [Client(base, os.environ[k]) for k in ("OWNER", "AGENT", "REVIEWER")]
        mandate = owner.create_mandate({
            "principalId": "owner", "agentId": "reports", "purpose": "Weekly report",
            "resources": ["report:weekly"], "allowedActions": ["export"],
            "approvalRequiredActions": ["export"], "deniedActions": ["delete"]}, key=key())
        identity = owner.create_approver({"displayName": "Reviewer", "credentialId": "key_reviewer"}, key=key())
        request = {"mandateId": mandate["id"], "agentId": "reports", "resource": "report:weekly", "action": "export"}
        denied = agent.authorize(dict(request, action="delete"), key=key())
        self.assertEqual(denied["outcome"], "DENY")
        with self.assertRaises(MandateError):
            agent.reserve(denied, key=key())
        self.assertEqual(agent.authorize(request, key=key())["outcome"], "REQUIRE_APPROVAL")
        approval = agent.request_approval(dict(
            request, summary="Export CSV", assignment={"type": "APPROVER", "id": identity["id"]},
            expiresAt=(datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()), key=key())
        vote = reviewer.decide(approval["id"], {"decision": "APPROVED"}, key=key())
        self.assertEqual(vote["status"], "APPROVED")
        authorization_key = key()
        approved = dict(request, approvalId=approval["id"])
        decision = agent.authorize(approved, key=authorization_key)
        self.assertEqual(agent.authorize(approved, key=authorization_key), decision)
        with self.assertRaises(MandateError) as conflict:
            agent.authorize(dict(approved, action="delete"), key=authorization_key)
        self.assertEqual(conflict.exception.status, 409)
        attempt = agent.reserve(decision, key=key())
        completed = agent.complete(attempt["id"], {
            "tool": "report.csv", "executionStatus": "SUCCEEDED", "inputHash": digest(b"42"),
            "outputHash": digest(b"total\n42")}, key=key())
        receipt = agent.receipt(completed["id"], key=key())
        self.assertTrue(agent.verify(receipt, key=key()))
        self.assertFalse(agent.verify(dict(receipt, outputHash=digest(b"tampered")), key=key()))


if __name__ == "__main__":
    unittest.main()
