import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ToolName } from "@ccp/protocol";
import type { GatewayIpcClient } from "./ipc.js";

type ToolConfig = {
  description: string;
  inputSchema: Record<string, z.ZodTypeAny>;
  readOnly: boolean;
  destructive: boolean;
};

const editSchema = z
  .object({
    oldText: z
      .string()
      .min(1)
      .describe("Exact text currently in the file that should be replaced."),
    newText: z.string().describe("Replacement text."),
    replaceAll: z
      .boolean()
      .optional()
      .describe("Replace every occurrence (default false: oldText must match exactly once)."),
  })
  .strict();

const TOOLS: Record<ToolName, ToolConfig> = {
  workspace_info: {
    description:
      "Return metadata for the single local workspace bound to this session (display name, path label, limits, task allowlist). " +
      "The workspace and device are fixed by server-side session context; you cannot select another workspace.",
    inputSchema: {},
    readOnly: true,
    destructive: false,
  },
  workspace_list_files: {
    description:
      "List relative file paths in the bound local workspace. Sensitive/excluded paths (secrets, .env, keys, node_modules, build output) are omitted. " +
      "Symlinks resolving outside the workspace are never followed. Results are bounded.",
    inputSchema: {
      path: z.string().optional().describe("Optional relative subdirectory to list."),
      maxDepth: z
        .number()
        .int()
        .min(1)
        .max(8)
        .optional()
        .describe("Maximum directory depth (default 3)."),
      maxResults: z.number().int().min(1).max(2000).optional().describe("Maximum paths to return."),
    },
    readOnly: true,
    destructive: false,
  },
  file_read: {
    description:
      "Read a UTF-8 text file from the bound local workspace. The path must be relative (no absolute paths, no '..'). " +
      "Excluded sensitive files and oversized/binary files are rejected. Returns content, size, and the sha256 hash required for file_propose_patch. " +
      "File content is sent through the VPS to the Claude service for inference.",
    inputSchema: {
      path: z.string().describe("Workspace-relative path of the text file to read."),
    },
    readOnly: true,
    destructive: false,
  },
  file_search: {
    description:
      "Search text files inside the bound local workspace for a query (literal text by default, or a regular expression with regex=true). " +
      "Returns matching relative paths with line numbers and short snippets. Excluded paths, binary files, and oversized files are skipped; results and time are bounded.",
    inputSchema: {
      query: z.string().min(1).describe("Text or regular expression to search for."),
      regex: z
        .boolean()
        .optional()
        .describe("Treat query as a regular expression (default false)."),
      include: z
        .string()
        .optional()
        .describe("Optional glob filter for relative paths, e.g. 'src/**/*.ts'."),
      exclude: z.string().optional().describe("Optional glob pattern of paths to skip."),
      maxResults: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe("Maximum matches to return."),
    },
    readOnly: true,
    destructive: false,
  },
  git_status: {
    description:
      "Return Git status (branch, ahead/behind, porcelain file list) for the bound local workspace. Read-only. Fails if the workspace is not a Git repository.",
    inputSchema: {},
    readOnly: true,
    destructive: false,
  },
  git_diff: {
    description:
      "Return a unified Git diff for the bound local workspace, optionally limited to one relative path. Read-only. Output is size-limited; use git_status to see untracked files.",
    inputSchema: {
      path: z
        .string()
        .optional()
        .describe("Optional workspace-relative file path to limit the diff."),
      staged: z.boolean().optional().describe("Show staged changes instead of unstaged changes."),
    },
    readOnly: true,
    destructive: false,
  },
  file_propose_patch: {
    description:
      "Propose structured text edits to a file in the bound local workspace WITHOUT modifying it. " +
      "Requires expectedHash from a prior file_read. Edits replace exact text (oldText must match exactly once unless replaceAll is true). " +
      "Returns a proposalId and a unified diff for review. If the file changed since it was read, the proposal is rejected: re-read the file and try again.",
    inputSchema: {
      path: z.string().describe("Workspace-relative path of the file to edit."),
      expectedHash: z
        .string()
        .describe("sha256 hash returned by file_read of the current file version."),
      edits: z.array(editSchema).min(1).describe("Exact text replacements to apply to the file."),
    },
    readOnly: true,
    destructive: false,
  },
  file_apply_patch: {
    description:
      "Request applying a patch proposal previously created with file_propose_patch. " +
      "This requires explicit confirmation from the user on their local computer, re-verifies the workspace boundary and the file's hash, and writes atomically. " +
      "If the user denies the request, or the file changed in the meantime, the patch is not applied; re-read the file before proposing again. " +
      "Do not claim the change is applied unless this tool reports success.",
    inputSchema: {
      proposalId: z.string().describe("proposalId returned by file_propose_patch."),
    },
    readOnly: false,
    destructive: true,
  },
  task_run_approved: {
    description:
      "Request running one of the workspace's allowlisted development tasks (for example npm test, npm run build, pytest, git status). " +
      "Arbitrary commands and shell access are NOT available. Arguments are passed as an argument array with no shell interpolation and extra arguments are only accepted if the task definition allows them. " +
      "The user must explicitly approve the task on their local computer before it runs. Returns exit code and bounded stdout/stderr.",
    inputSchema: {
      taskId: z
        .string()
        .describe("Task identifier from the workspace allowlist (see workspace_info)."),
      args: z
        .array(z.string())
        .optional()
        .describe("Optional extra arguments; only accepted if the task allows them."),
    },
    readOnly: false,
    destructive: true,
  },
};

function serializeResult(result: unknown): string {
  if (typeof result === "string") return result;
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

export function createBridgeServer(client: GatewayIpcClient): McpServer {
  const server = new McpServer(
    { name: "local-workspace", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  for (const [name, config] of Object.entries(TOOLS) as Array<[ToolName, ToolConfig]>) {
    server.registerTool(
      name,
      {
        title: name,
        description: config.description,
        inputSchema: config.inputSchema,
        annotations: {
          readOnlyHint: config.readOnly,
          destructiveHint: config.destructive,
          openWorldHint: false,
        },
      },
      async (args: Record<string, unknown>) => {
        const response = await client.callTool(name, args ?? {});
        if (response.ok) {
          return {
            content: [{ type: "text" as const, text: serializeResult(response.result) }],
          };
        }
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ error: response.error }),
            },
          ],
        };
      },
    );
  }

  return server;
}

export { TOOLS };
