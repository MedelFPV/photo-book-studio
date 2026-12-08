#!/usr/bin/env python3
"""Starts the photobook MCP server, asks for its tools, and calls `status` (bridge on PBS_PORT, default 8799).
Usage: python tests/mcp_tools.py"""
import json
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
msgs = [{"jsonrpc": "2.0", "id": 1, "method": "initialize",
         "params": {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}}},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "status", "arguments": {}}}]
p = subprocess.run([sys.executable, os.path.join(ROOT, "mcp", "photobook_mcp.py")], capture_output=True, timeout=60,
                   input="".join(json.dumps(m) + "\n" for m in msgs).encode())
out = {}
for line in p.stdout.decode("utf-8", "replace").splitlines():
    try:
        m = json.loads(line)
        out[m.get("id")] = m
    except ValueError:
        pass
tools = [t["name"] for t in out.get(2, {}).get("result", {}).get("tools", [])]
status = out.get(3, {}).get("result", {}).get("content", [{}])[0].get("text", "")
print("server:", out.get(1, {}).get("result", {}).get("serverInfo"))
print("%d tools: %s" % (len(tools), ", ".join(tools[:12]) + " …"))
print("status:", status[:300])
ok = len(tools) > 20 and "finish" in tools and "export_pdf" in tools and '"bridge"' in status
if not ok:
    print(p.stderr.decode("utf-8", "replace")[-2000:])
print("ALL OK" if ok else "FAILED")
sys.exit(0 if ok else 1)
