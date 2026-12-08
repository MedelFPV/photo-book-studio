#!/usr/bin/env python3
"""
mini_mcp — minimal, zero-dependency MCP (Model Context Protocol) server framework.

Python 3.9+ stdlib only, so it runs
with the system /usr/bin/python3 forever, no pip installs, no node_modules.

Implements the MCP stdio transport: JSON-RPC 2.0, one JSON object per line on
stdin/stdout. Supports: initialize, ping, tools/list, tools/call.

Usage in a server:

    from mini_mcp import MCPServer, ToolError

    app = MCPServer("example", version="1.0.0", instructions="...")

    @app.tool("list_projects", "List projects...", properties={
        "status": {"type": "string", "description": "Filter by status"},
    })
    def list_projects(status=None):
        with ro_connect(DB) as conn:
            return q(conn, "SELECT ...")

    if __name__ == "__main__":
        app.run()
"""

import json
import os
import re
import sqlite3
import sys
import traceback
import urllib.parse

SUPPORTED_VERSIONS = ("2025-06-18", "2025-03-26", "2024-11-05")
LATEST = SUPPORTED_VERSIONS[0]

# Tool results larger than this are truncated to protect Claude's context window.
MAX_RESULT_CHARS = 60_000


class ToolError(Exception):
    """Raise inside a tool to return a clean, human-readable error to Claude."""


class _Tool:
    def __init__(self, name, description, schema, fn):
        self.name = name
        self.description = description
        self.schema = schema
        self.fn = fn


class MCPServer:
    def __init__(self, name, version="1.0.0", instructions=None):
        self.name = name
        self.version = version
        self.instructions = instructions
        self.tools = {}

    def tool(self, name, description, properties=None, required=None):
        """Decorator registering a tool. `properties` is a dict of
        param-name -> JSON Schema fragment; `required` lists mandatory params."""
        def deco(fn):
            schema = {
                "type": "object",
                "properties": properties or {},
                "required": required or [],
            }
            self.tools[name] = _Tool(name, description, schema, fn)
            return fn
        return deco

    # ---- wire protocol -------------------------------------------------

    def run(self):
        # stdout must carry ONLY JSON-RPC; anything human goes to stderr.
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                self._send_error(None, -32700, "Parse error")
                continue
            if isinstance(msg, list):
                for m in msg:
                    self._handle(m)
            else:
                self._handle(msg)

    def _handle(self, msg):
        if not isinstance(msg, dict):
            return
        method = msg.get("method")
        mid = msg.get("id")
        is_request = method is not None and "id" in msg
        if method is None:
            return  # a response — we never send requests, ignore
        try:
            if method == "initialize":
                req_ver = (msg.get("params") or {}).get("protocolVersion", LATEST)
                ver = req_ver if req_ver in SUPPORTED_VERSIONS else LATEST
                result = {
                    "protocolVersion": ver,
                    "capabilities": {"tools": {"listChanged": False}},
                    "serverInfo": {"name": self.name, "version": self.version},
                }
                if self.instructions:
                    result["instructions"] = self.instructions
                self._send_result(mid, result)
            elif method.startswith("notifications/"):
                return
            elif method == "ping":
                self._send_result(mid, {})
            elif method == "tools/list":
                tools = [
                    {"name": t.name, "description": t.description, "inputSchema": t.schema}
                    for t in self.tools.values()
                ]
                self._send_result(mid, {"tools": tools})
            elif method == "tools/call":
                self._send_result(mid, self._call_tool(msg.get("params") or {}))
            else:
                if is_request:
                    self._send_error(mid, -32601, "Method not found: %s" % method)
        except Exception:
            if is_request:
                self._send_error(mid, -32603,
                                 "Internal error:\n" + traceback.format_exc(limit=3))

    def _call_tool(self, params):
        name = params.get("name")
        args = params.get("arguments") or {}
        t = self.tools.get(name)
        if t is None:
            return tool_error("Unknown tool: %r. Available: %s"
                              % (name, ", ".join(sorted(self.tools))))
        try:
            out = t.fn(**args)
        except TypeError as e:
            return tool_error("Invalid arguments for %s: %s" % (name, e))
        except ToolError as e:
            return tool_error(str(e))
        except sqlite3.Error as e:
            return tool_error("SQLite error in %s: %s" % (name, e))
        except Exception:
            return tool_error("Tool %s crashed:\n%s"
                              % (name, traceback.format_exc(limit=4)))
        return tool_ok(out)

    def _send(self, obj):
        sys.stdout.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")
        sys.stdout.flush()

    def _send_result(self, mid, result):
        self._send({"jsonrpc": "2.0", "id": mid, "result": result})

    def _send_error(self, mid, code, message):
        self._send({"jsonrpc": "2.0", "id": mid, "error": {"code": code, "message": message}})


# ---- tool result helpers ----------------------------------------------

def to_text(out):
    if out is None:
        return "OK (no data)"
    if isinstance(out, str):
        text = out
    else:
        text = json.dumps(out, ensure_ascii=False, indent=2, default=str)
    if len(text) > MAX_RESULT_CHARS:
        text = text[:MAX_RESULT_CHARS] + "\n... [truncated — narrow your query (add filters/limit)]"
    return text


def tool_ok(out):
    return {"content": [{"type": "text", "text": to_text(out)}], "isError": False}


def tool_error(message):
    return {"content": [{"type": "text", "text": "ERROR: " + message}], "isError": True}


# ---- SQLite helpers ----------------------------------------------------

def _uri(path, ro):
    p = urllib.parse.quote(os.path.abspath(path))
    return "file:%s?mode=%s" % (p, "ro" if ro else "rwc")


def ro_connect(path):
    """Read-only connection. Safe next to a live app (WAL/busy handled)."""
    if not os.path.exists(path):
        raise ToolError(
            "Database not found at %s — has the app been run at least once on this Mac?" % path)
    conn = sqlite3.connect(_uri(path, ro=True), uri=True, timeout=5.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=4000")
    conn.execute("PRAGMA query_only=ON")
    return conn


def rw_connect(path):
    """Read-write connection for servers that insert/update rows."""
    if not os.path.exists(path):
        raise ToolError(
            "Database not found at %s — has the app been run at least once on this Mac?" % path)
    conn = sqlite3.connect(_uri(path, ro=False), uri=True, timeout=5.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=4000")
    return conn


def q(conn, sql, params=()):
    """Run a query, return a list of plain dicts."""
    cur = conn.execute(sql, params)
    return [dict(r) for r in cur.fetchall()]


_SELECT_RE = re.compile(r"^\s*(select|with)\b", re.IGNORECASE)


def select_only(sql):
    """Validate that `sql` is a single read-only SELECT/WITH statement."""
    s = (sql or "").strip().rstrip(";").strip()
    if not s:
        raise ToolError("Empty SQL.")
    if ";" in s:
        raise ToolError("Only a single statement is allowed.")
    if not _SELECT_RE.match(s):
        raise ToolError("Only SELECT/WITH queries are allowed here (read-only).")
    return s


def clamp(value, lo, hi, default):
    try:
        v = int(value)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, v))
