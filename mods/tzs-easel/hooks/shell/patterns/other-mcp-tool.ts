/**
 * A tool of another MCP server, whose results may be charted unasked.
 *
 * An artifact's publish never answers with metrics.
 */
export const OTHER_MCP_TOOL =
  /^mcp__(?!easel__|tzs-artifacts__publish_files$)/
