"""Exercise the sample server via the official MCP client, LangChain and LangGraph."""

import asyncio
import json
import os
import shutil
from pathlib import Path
from typing import Literal, TypedDict

# Keep the sample local, even in a shell configured for tracing.
for key in list(os.environ):
    if key.startswith(("LANGCHAIN_", "LANGSMITH_")):
        del os.environ[key]

from langchain_core.tools import tool
from langgraph.graph import END, START, StateGraph
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.shared.exceptions import McpError
from pydantic import BaseModel, ConfigDict, ValidationError


class SampleRequest(BaseModel):
    dataset: Literal["sample"] = "sample"
    model_config = ConfigDict(extra="forbid")


class Report(TypedDict, total=False):
    rows: list[int]
    mean: int


def report_tool(session: ClientSession, name: str, attempts: dict[str, str]):
    """Bind the tool name and session at the trusted host boundary."""
    if name not in ("readTotals", "calculateMean", "exportTotals"):
        raise ValueError("Unexpected tool")

    @tool(name, args_schema=SampleRequest)
    async def invoke(dataset: Literal["sample"] = "sample"):
        """Run a fixed sample report operation subject to Mandate authorization."""
        response = await session.call_tool(name, arguments={})
        if len(response.content) != 1 or response.content[0].type != "text":
            raise RuntimeError("Unexpected tool response")
        body = json.loads(response.content[0].text)
        decision = body["decision"]
        if decision["action"] != name or decision["resource"] != "reports:sample:v1":
            raise RuntimeError("Unexpected target")
        if decision["outcome"] == "REQUIRE_APPROVAL" and response.isError and "receipt" not in body:
            raise PermissionError("Review required")
        if response.isError or decision["outcome"] != "ALLOW":
            raise RuntimeError("Execution stopped")
        # The trusted local router verifies the signature before returning.
        receipt = body["receipt"]
        if receipt["executionStatus"] != "SUCCEEDED" or receipt["decisionId"] != decision["id"]:
            raise RuntimeError("Execution unconfirmed")
        attempts[receipt["actionAttemptId"]] = receipt["id"]
        return body["result"]

    return invoke


async def exercise(session: ClientSession):
    negotiated = await session.initialize()
    assert negotiated.protocolVersion == "2025-06-18"
    assert {t.name for t in (await session.list_tools()).tools} == {
        "readTotals", "calculateMean", "exportTotals"
    }
    attempts = {}
    read = report_tool(session, "readTotals", attempts)
    mean = report_tool(session, "calculateMean", attempts)
    export = report_tool(session, "exportTotals", attempts)

    async def collect(state: Report):
        return {"rows": await read.ainvoke({})}

    async def summarize(state: Report):
        value = await mean.ainvoke({})
        assert value == sum(state["rows"]) / len(state["rows"])
        return {"mean": value}

    workflow = StateGraph(Report)
    workflow.add_node("collect", collect)
    workflow.add_node("summarize", summarize)
    workflow.add_edge(START, "collect")
    workflow.add_edge("collect", "summarize")
    workflow.add_edge("summarize", END)
    report = await workflow.compile().ainvoke({})
    assert report == {"rows": [24, 36, 42], "mean": 34}
    assert len(attempts) == len(set(attempts.values())) == 2

    try:
        await export.ainvoke({})
    except PermissionError:
        pass
    else:
        raise AssertionError("Export should require review")

    try:
        await read.ainvoke({"agentId": "owner"})
    except ValidationError:
        pass
    else:
        raise AssertionError("Caller-controlled identity accepted")

    try:
        await session.call_tool("deleteReport", arguments={})
    except McpError as error:
        assert error.error.code == -32602
    else:
        raise AssertionError("Unregistered tool accepted")

    assert len(attempts) == 2
    print("MCP", negotiated.protocolVersion, "· mean 34 · two receipts · export paused · overrides rejected")


async def main():
    node = shutil.which("node")
    if not node or not __debug__:
        raise RuntimeError("Run with Node.js 22 on PATH and Python assertions enabled")
    server = Path(__file__).resolve().parents[1] / "mcp-stdio.js"
    params = StdioServerParameters(command=node, args=[str(server)])
    async with stdio_client(params) as (reader, writer):
        async with ClientSession(reader, writer) as session:
            await exercise(session)


if __name__ == "__main__":
    asyncio.run(asyncio.wait_for(main(), timeout=30))
