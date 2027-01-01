"""MCP (Model Context Protocol) layer for Howard."""

from howard.mcp.client import MCPClient
from howard.mcp.protocol import MCPError, MCPNotification, MCPRequest, MCPResponse
from howard.mcp.server import MCPServer
from howard.mcp.transport import (
    InProcessTransport,
    MCPTransport,
    SSETransport,
    StdioTransport,
    StreamableHTTPTransport,
)

__all__ = [
    "MCPClient",
    "MCPError",
    "MCPNotification",
    "MCPRequest",
    "MCPResponse",
    "MCPServer",
    "MCPTransport",
    "InProcessTransport",
    "SSETransport",
    "StdioTransport",
    "StreamableHTTPTransport",
]
