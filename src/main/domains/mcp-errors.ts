import { HostError, type Data } from '../../shared/host';

/**
 * JSON-RPC error codes that deterministically prove a `tools/call` was rejected
 * prior to side effects (-32600 Invalid Request, -32601 Method not found,
 * -32602 Invalid params).
 */
export const DETERMINISTIC_PRE_EXECUTION_RPC_CODES = new Set([-32600, -32601, -32602]);

/**
 * Shared JSON-RPC error mapper used by both Stdio and Streamable HTTP MCP
 * transports so protocol version fallback (`rpcCode === -32602`) and Flow
 * validation retries (`MCP_TOOL_ERROR` without `needsVerification`) behave
 * identically across transports.
 */
export function buildMcpJsonRpcHostError(params: {
  method: string;
  rpcCode?: number;
  message?: string;
  stderrTail?: string[];
}): HostError {
  const { method, rpcCode, message, stderrTail } = params;
  if (rpcCode === -32001) {
    return new HostError(message === 'MCP_AUTH_EXPIRED' ? 'MCP_AUTH_EXPIRED' : 'MCP_AUTH_REQUIRED');
  }
  const hasStderr = Boolean(stderrTail && stderrTail.length > 0);
  if (method === 'tools/call' && rpcCode !== undefined && DETERMINISTIC_PRE_EXECUTION_RPC_CODES.has(rpcCode)) {
    return new HostError('MCP_TOOL_ERROR', {
      method,
      rpcCode,
      ...(message ? { message } : {}),
      ...(hasStderr ? { stderrTail } : {}),
    });
  }
  const isToolCall = method === 'tools/call';
  const details: Data = {
    method,
    ...(isToolCall ? { needsVerification: true } : {}),
    ...(rpcCode !== undefined ? { rpcCode } : {}),
    ...(message ? { rpcMessage: message, message } : {}),
    ...(hasStderr ? { stderrTail } : {}),
  };
  return new HostError(isToolCall ? 'MCP_RESULT_UNKNOWN' : 'MCP_PROTOCOL_ERROR', details);
}
