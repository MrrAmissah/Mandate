"""Synchronous Mandate client. No automatic retries or tool execution."""

import http.client
import json
import re
from datetime import datetime, timezone
from urllib.parse import urlsplit


class MandateError(Exception):
    def __init__(self, code, status=0):
        self.code = code
        self.status = status
        super().__init__(f"Mandate request failed ({code})")


def _identifier(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", value):
        raise ValueError("Invalid identifier or idempotency key")
    return value


def _require(condition):
    if not condition:
        raise MandateError("INVALID_RESPONSE")


def _object(pairs):
    value = dict(pairs)
    _require(len(value) == len(pairs))
    return value


def _invalid_constant(_):
    raise MandateError("INVALID_RESPONSE")


class Client:
    def __init__(self, origin: str, api_key: str, *, timeout=10):
        if not isinstance(origin, str) or not re.fullmatch(
            r"https?://(?:[a-zA-Z0-9.-]+|\[::1\])(?::[0-9]+)?/?", origin
        ):
            raise ValueError("Expected an HTTPS origin")
        target = urlsplit(origin)
        if target.scheme == "http" and target.hostname not in ("127.0.0.1", "::1"):
            raise ValueError("Plain HTTP is restricted to loopback")
        if target.port == 0 or not isinstance(api_key, str) or not re.fullmatch(r"[!-~]{1,4096}", api_key):
            raise ValueError("Invalid port or credential")
        if type(timeout) not in (float, int) or not 0 < timeout <= 60:
            raise ValueError("Invalid socket timeout")
        self._connection = (http.client.HTTPSConnection if target.scheme == "https"
                            else http.client.HTTPConnection)
        self._target, self._key, self._timeout = target, api_key, timeout

    def _post(self, path, data, key):
        if not isinstance(data, dict):
            raise ValueError("Expected an object")
        headers = {"content-type": "application/json", "x-api-key": self._key,
                   "idempotency-key": _identifier(key)}
        body = json.dumps(data, allow_nan=False, separators=(",", ":")).encode()
        connection = self._connection(self._target.hostname, self._target.port, timeout=self._timeout)
        try:
            connection.request("POST", "/v1/" + path, body, headers)
            response = connection.getresponse()
            if response.status not in (200, 201):
                raise MandateError("HTTP_ERROR", response.status)
            _require(response.headers.get_content_type() == "application/json")
            raw = response.read(1048577)
            _require(len(raw) <= 1048576)
            result = json.loads(raw.decode("utf-8"), object_pairs_hook=_object,
                                parse_constant=_invalid_constant)
            _require(isinstance(result, dict) and "error" not in result)
            return result
        except (OSError, http.client.HTTPException):
            raise MandateError("TRANSPORT_ERROR") from None
        except (ValueError, RecursionError):
            raise MandateError("INVALID_RESPONSE") from None
        finally:
            connection.close()

    def _record(self, path, data, key):
        result = self._post(path, data, key)
        _require(isinstance(result.get("id"), str) and
                 re.fullmatch(r"[A-Za-z0-9_-]{1,128}", result["id"]))
        return result

    def create_mandate(self, data, *, key):
        return self._record("mandates", data, key)

    def create_approver(self, data, *, key):
        return self._record("approver-identities", data, key)

    def authorize(self, data, *, key):
        result = self._record("authorize", data, key)
        _require(result.get("outcome") in ("ALLOW", "DENY", "REQUIRE_APPROVAL"))
        for field in ("mandateId", "agentId", "action", "resource"):
            _require(isinstance(data.get(field), str) and result.get(field) == data[field])
        return result

    def request_approval(self, data, *, key):
        result = self._record("approvals", data, key)
        _require(result.get("status") == "PENDING")
        return result

    def decide(self, approval_id, data, *, key):
        result = self._record("approvals/" + _identifier(approval_id) + "/decide", data, key)
        _require(result["id"] == approval_id and result.get("status") in ("PENDING", "APPROVED", "REJECTED"))
        return result

    def reserve(self, decision, *, key):
        if not isinstance(decision, dict) or decision.get("outcome") != "ALLOW":
            raise MandateError("NOT_ALLOWED")
        result = self._record("action-attempts", {"decisionId": _identifier(decision.get("id"))}, key)
        _require(result.get("status") == "RESERVED" and result.get("decisionId") == decision["id"])
        for field in ("mandateId", "agentId", "action", "resource"):
            _require(isinstance(decision.get(field), str) and result.get(field) == decision[field])
        try:
            expires = datetime.fromisoformat(result["expiresAt"].replace("Z", "+00:00"))
            if expires <= datetime.now(timezone.utc):
                raise MandateError("RESERVATION_EXPIRED")
        except (KeyError, AttributeError, ValueError, TypeError):
            raise MandateError("INVALID_RESPONSE") from None
        return result

    def complete(self, attempt_id, data, *, key):
        result = self._record("action-attempts/" + _identifier(attempt_id) + "/complete", data, key)
        _require(result["id"] == attempt_id and result.get("status") == "COMPLETED")
        return result

    def receipt(self, attempt_id, *, key):
        result = self._record("receipts", {"actionAttemptId": _identifier(attempt_id)}, key)
        _require(result.get("actionAttemptId") == attempt_id)
        return result

    def verify(self, receipt, *, key):
        result = self._post("receipts/verify", {"receipt": receipt}, key)
        _require(type(result.get("valid")) is bool)
        return result["valid"]
