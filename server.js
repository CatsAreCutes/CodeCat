import express from "express";
import Groq from "groq-sdk";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = express();
const PORT = process.env.PORT || 10000;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

const MODEL = "openai/gpt-oss-120b";

const groq = process.env.GROQ_API_KEY
  ? new Groq({ apiKey: process.env.GROQ_API_KEY })
  : null;

const pendingTasks = new Map();

// -----------------------------
// TASK MANAGEMENT
// -----------------------------

function taskKey(id, owner, repo) {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}:${id}`;
}

function getTask(id, owner, repo) {
  if (
    typeof id !== "string" ||
    id.length < 10 ||
    id.length > 100
  ) {
    throw new Error("Invalid task ID.");
  }

  const key = taskKey(id, owner, repo);

  if (!pendingTasks.has(key)) {
    pendingTasks.set(key, {
      owner,
      repo,
      changes: new Map(),
      inspectedFiles: new Set(),
      actions: []
    });
  }

  return pendingTasks.get(key);
}

// -----------------------------
// GITHUB
// -----------------------------

async function githubRequest(endpoint, options = {}) {
  if (!process.env.GITHUB_TOKEN) {
    throw new Error("GITHUB_TOKEN is missing.");
  }

  const response = await fetch(
    `https://api.github.com${endpoint}`,
    {
      ...options,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
        ...options.headers
      }
    }
  );

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const error = new Error(
      data.message || `GitHub error: ${response.status}`
    );

    error.status = response.status;
    throw error;
  }

  return data;
}

function validateRepo(owner, repo) {
  if (
    typeof owner !== "string" ||
    typeof repo !== "string" ||
    !/^[A-Za-z0-9_.-]+$/.test(owner) ||
    !/^[A-Za-z0-9_.-]+$/.test(repo)
  ) {
    throw new Error("Invalid GitHub repository.");
  }
}

function validatePath(filePath) {
  if (
    typeof filePath !== "string" ||
    !filePath ||
    filePath.length > 300 ||
    filePath.startsWith("/") ||
    filePath.includes("\\") ||
    filePath.split("/").some(
      part => !part || part === "." || part === ".."
    )
  ) {
    throw new Error("Invalid file path.");
  }

  const lower = filePath.toLowerCase();

  if (
    lower === ".env" ||
    lower.startsWith(".env.") ||
    lower.includes("/.env") ||
    lower.startsWith(".git/") ||
    lower.includes("/.git/") ||
    lower.startsWith(".github/workflows/")
  ) {
    throw new Error("CodeCat cannot modify this protected file.");
  }

  return filePath;
}

async function getRepository(owner, repo) {
  return githubRequest(`/repos/${owner}/${repo}`);
}

async function getFile(owner, repo, filePath, branch) {
  const encoded = filePath
    .split("/")
    .map(encodeURIComponent)
    .join("/");

  return githubRequest(
    `/repos/${owner}/${repo}/contents/${encoded}?ref=${encodeURIComponent(branch)}`
  );
}

function decodeFile(file) {
  if (!file.content || file.encoding !== "base64") {
    throw new Error("GitHub did not return readable file contents.");
  }

  return Buffer.from(
    file.content.replace(/\s/g, ""),
    "base64"
  ).toString("utf8");
}

// -----------------------------
// AI TOOLS
// -----------------------------

const tools = [
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List files in the selected GitHub repository.",
      parameters: {
        type: "object",
        properties: {},
        required: []
      }
    }
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read the beginning of a project file. For large files, use search_file to inspect specific sections.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string"
          }
        },
        required: ["path"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "search_file",
      description: "Search inside a project file and return matching lines with nearby context.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string"
          },
          query: {
            type: "string"
          }
        },
        required: ["path", "query"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "propose_file_patch",
      description: "Edit an EXISTING file using small exact text replacements. Never send the entire file. Each find string must match exactly once. The backend applies the patches to the complete GitHub file.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string"
          },
          summary: {
            type: "string"
          },
          operations: {
            type: "array",
            maxItems: 6,
            items: {
              type: "object",
              properties: {
                find: {
                  type: "string"
                },
                replace: {
                  type: "string"
                }
              },
              required: ["find", "replace"]
            }
          }
        },
        required: ["path", "summary", "operations"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "propose_new_file",
      description: "Create a new project file for user approval. Only use when the file does not already exist.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string"
          },
          content: {
            type: "string"
          },
          summary: {
            type: "string"
          }
        },
        required: ["path", "content", "summary"]
      }
    }
  }
];

// -----------------------------
// TOOL EXECUTION
// -----------------------------

async function executeTool(name, args, context) {
  const { owner, repo, task } = context;

  const repository = await getRepository(owner, repo);
  const branch = repository.default_branch;

  switch (name) {

    // LIST FILES

    case "list_files": {
      const tree = await githubRequest(
        `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`
      );

      const files = tree.tree
        .filter(item => item.type === "blob")
        .slice(0, 45)
        .map(item => item.path);

      task.actions.push("Inspected project structure.");

      return {
        files,
        truncated: tree.truncated
      };
    }

    // READ FILE

    case "read_file": {
      const filePath = validatePath(args.path);

      const file = await getFile(
        owner,
        repo,
        filePath,
        branch
      );

      if (file.type !== "file") {
        throw new Error("Not a regular file.");
      }

      if (file.size > 1000000) {
        throw new Error("File is too large to read.");
      }

      const content = decodeFile(file);

      task.inspectedFiles.add(filePath);
      task.actions.push(`Inspected ${filePath}.`);

      return {
        path: filePath,
        content: content.slice(0, 2800),
        totalCharacters: content.length,
        truncated: content.length > 2800,
        message: content.length > 2800
          ? "Only the beginning is shown. Use search_file to inspect specific sections."
          : "Complete file shown."
      };
    }

    // SEARCH FILE

    case "search_file": {
      const filePath = validatePath(args.path);

      if (
        typeof args.query !== "string" ||
        args.query.length < 2 ||
        args.query.length > 150
      ) {
        throw new Error("Invalid search query.");
      }

      const file = await getFile(
        owner,
        repo,
        filePath,
        branch
      );

      const content = decodeFile(file);
      const lines = content.split("\n");
      const query = args.query.toLowerCase();

      const matches = [];

      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(query)) {
          const start = Math.max(0, i - 1);
          const end = Math.min(lines.length, i + 2);

          matches.push({
            line: i + 1,
            context: lines.slice(start, end).join("\n").slice(0, 500)
          });
        }

        if (matches.length >= 6) break;
      }

      task.inspectedFiles.add(filePath);

      return {
        path: filePath,
        matches,
        totalLines: lines.length,
        message: matches.length
          ? "Search completed. Use these exact code snippets when preparing a patch."
          : "No matching lines found."
      };
    }

    // PATCH EXISTING FILE

    case "propose_file_patch": {
      const filePath = validatePath(args.path);

      if (!task.inspectedFiles.has(filePath)) {
        throw new Error(
          "Inspect this file with read_file or search_file before editing."
        );
      }

      if (
        !Array.isArray(args.operations) ||
        args.operations.length < 1 ||
        args.operations.length > 6
      ) {
        throw new Error("Invalid patch operations.");
      }

      const file = await getFile(
        owner,
        repo,
        filePath,
        branch
      );

      const original = decodeFile(file);
      let updated = original;

      for (const operation of args.operations) {
        if (
          typeof operation.find !== "string" ||
          typeof operation.replace !== "string" ||
          !operation.find.length
        ) {
          throw new Error("Invalid patch operation.");
        }

        if (
          operation.find.length > 4000 ||
          operation.replace.length > 8000
        ) {
          throw new Error("Patch operation is too large.");
        }

        const first = updated.indexOf(operation.find);
        const last = updated.lastIndexOf(operation.find);

        if (first === -1) {
          throw new Error(
            "Could not find the exact code section. Inspect the file again."
          );
        }

        if (first !== last) {
          throw new Error(
            "The code section appears more than once. Use a more specific search snippet."
          );
        }

        updated =
          updated.slice(0, first) +
          operation.replace +
          updated.slice(first + operation.find.length);
      }

      if (updated.length > 1000000) {
        throw new Error("Updated file is too large.");
      }

      task.changes.set(filePath, {
        path: filePath,
        action: "update",
        content: updated,
        summary: args.summary,
        expectedSha: file.sha
      });

      task.actions.push(`Prepared patch for ${filePath}.`);

      return {
        success: true,
        path: filePath,
        operations: args.operations.length,
        message: "Patches applied to the full file. Ready for user review."
      };
    }

    // CREATE NEW FILE

    case "propose_new_file": {
      const filePath = validatePath(args.path);

      if (
        typeof args.content !== "string" ||
        args.content.length > 12000
      ) {
        throw new Error("New file contents are missing or too large.");
      }

      let existing = null;

      try {
        existing = await getFile(
          owner,
          repo,
          filePath,
          branch
        );
      } catch (error) {
        if (error.status !== 404) throw error;
      }

      if (existing) {
        throw new Error(
          "That file already exists. Use propose_file_patch instead."
        );
      }

      task.changes.set(filePath, {
        path: filePath,
        action: "create",
        content: args.content,
        summary: args.summary,
        expectedSha: null
      });

      task.actions.push(`Prepared new file ${filePath}.`);

      return {
        success: true,
        path: filePath,
        message: "New file prepared for review."
      };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// -----------------------------
// CODECAT INSTRUCTIONS
// -----------------------------

const SYSTEM_PROMPT = `
You are CodeCat, an autonomous AI software development assistant.

The user may paste long prompts originally written for Claude.

Understand the complete request and work through it.

You have tools to inspect and edit GitHub repositories.

IMPORTANT:

1. Inspect the project before editing.
2. Use list_files to understand the project structure.
3. Use search_file to find relevant sections in large files.
4. Use read_file when you need a quick overview.
5. NEVER send an entire existing file through a tool call.
6. NEVER rewrite a large JavaScript file unnecessarily.
7. Use propose_file_patch for existing files.
8. Use propose_new_file only for new files.
9. Keep patches small and precise.
10. Preserve all existing features.
11. If a patch fails, inspect the file again.
12. You can prepare multiple file changes.
13. Explain what you changed.
14. Do not claim tests were run unless they actually were.
15. Never expose secrets.

For large tasks, work in several small steps rather than trying to
generate an entire project in one response.

For requests containing mixed features, complete the parts you can
help with rather than rejecting the entire project.

Changes must be approved by the user before publishing.
`;

// -----------------------------
// CHAT
// -----------------------------

app.post("/api/chat", async (req, res) => {
  try {
    if (!groq) {
      throw new Error("GROQ_API_KEY is missing in Render.");
    }

    if (!process.env.GITHUB_TOKEN) {
      throw new Error("GITHUB_TOKEN is missing in Render.");
    }

    const {
      owner,
      repo,
      message,
      history = [],
      taskId
    } = req.body;

    validateRepo(owner, repo);

    if (
      typeof message !== "string" ||
      !message.trim() ||
      message.length > 12000
    ) {
      throw new Error("Message is empty or too large.");
    }

    const task = getTask(taskId, owner, repo);

    const safeHistory = Array.isArray(history)
      ? history
          .filter(m =>
            ["user", "assistant"].includes(m.role) &&
            typeof m.content === "string"
          )
          .slice(-2)
          .map(m => ({
            role: m.role,
            content: m.content.slice(-650)
          }))
      : [];

    const conversation = [
      {
        role: "system",
        content: SYSTEM_PROMPT
      },
      ...safeHistory,
      {
        role: "user",
        content: message
      }
    ];

    let response;
    let iterations = 0;

    while (iterations < 4) {
      iterations++;

      response = await groq.chat.completions.create({
        model: MODEL,
        messages: conversation,
        tools,
        tool_choice: "auto",
        parallel_tool_calls: false,
        max_completion_tokens: 1200,
        temperature: 0.2,
        reasoning_effort: "low"
      });

      const assistantMessage = response.choices?.[0]?.message;

      if (!assistantMessage) {
        throw new Error("The AI returned an empty response.");
      }

      if (!assistantMessage.tool_calls?.length) {
        break;
      }

      conversation.push(assistantMessage);

      for (const call of assistantMessage.tool_calls) {
        let result;

        try {
          const args = JSON.parse(
            call.function.arguments || "{}"
          );

          result = await executeTool(
            call.function.name,
            args,
            { owner, repo, task }
          );

        } catch (error) {
          result = {
            error: error.message || "Tool execution failed."
          };
        }

        conversation.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.function.name,
          content: JSON.stringify(result)
        });
      }
    }

    const finalMessage = response?.choices?.[0]?.message;

    const changes = Array.from(task.changes.values()).map(change => ({
      path: change.path,
      action: change.action,
      summary: change.summary
    }));

    res.json({
      success: true,
      reply: finalMessage?.content ||
        (changes.length
          ? "I've prepared changes for review. I can continue with the remaining work in your next message."
          : "I've finished this pass. Send another instruction to continue."),
      taskId,
      actions: task.actions,
      changes
    });

  } catch (error) {
    console.error("CodeCat error:", error);

    const detail = error.message || "Unknown error.";

    const rateLimited =
      /rate_limit_exceeded|tokens per minute|request too large|TPM/i.test(detail);

    const malformedToolCall =
      /Failed to parse tool call arguments|Tool call validation failed/i.test(detail);

    res.status(rateLimited ? 429 : error.status || 500).json({
      success: false,
      error: rateLimited
        ? "Groq's token limit was reached. CodeCat uses smaller edits now, but this request still needs a smaller step."
        : malformedToolCall
          ? "Groq returned an incomplete edit instruction. CodeCat now uses small patches instead of entire files. Please retry."
          : detail
    });
  }
});

// -----------------------------
// REPOSITORIES
// -----------------------------

app.get("/api/repos", async (req, res) => {
  try {
    const repos = await githubRequest(
      "/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member"
    );

    res.json({
      success: true,
      repos: repos.map(r => ({
        name: r.full_name,
        private: r.private,
        default_branch: r.default_branch
      }))
    });

  } catch (error) {
    res.status(error.status || 500).json({
      success: false,
      error: error.message
    });
  }
});

// -----------------------------
// APPROVE AND PUBLISH
// -----------------------------

app.post("/api/apply", async (req, res) => {
  try {
    const { taskId, owner, repo } = req.body;

    validateRepo(owner, repo);

    const key = taskKey(taskId, owner, repo);
    const task = pendingTasks.get(key);

    if (!task || !task.changes.size) {
      throw new Error("No pending changes found.");
    }

    const repository = await getRepository(owner, repo);
    const defaultBranch = repository.default_branch;

    // Verify original files have not changed.

    for (const change of task.changes.values()) {
      let current = null;

      try {
        current = await getFile(
          owner,
          repo,
          change.path,
          defaultBranch
        );
      } catch (error) {
        if (error.status !== 404) throw error;
      }

      if (
        change.expectedSha &&
        current?.sha !== change.expectedSha
      ) {
        throw new Error(
          `${change.path} changed on GitHub. Ask CodeCat to inspect it again.`
        );
      }

      if (!change.expectedSha && current) {
        throw new Error(
          `${change.path} already exists. Ask CodeCat to inspect it again.`
        );
      }
    }

    const ref = await githubRequest(
      `/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(defaultBranch)}`
    );

    const baseSha = ref.object.sha;

    const baseCommit = await githubRequest(
      `/repos/${owner}/${repo}/git/commits/${baseSha}`
    );

    const branch =
      `codecat/${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;

    await githubRequest(
      `/repos/${owner}/${repo}/git/refs`,
      {
        method: "POST",
        body: JSON.stringify({
          ref: `refs/heads/${branch}`,
          sha: baseSha
        })
      }
    );

    const treeItems = [];

    for (const change of task.changes.values()) {
      const blob = await githubRequest(
        `/repos/${owner}/${repo}/git/blobs`,
        {
          method: "POST",
          body: JSON.stringify({
            content: change.content,
            encoding: "utf-8"
          })
        }
      );

      treeItems.push({
        path: change.path,
        mode: "100644",
        type: "blob",
        sha: blob.sha
      });
    }

    const tree = await githubRequest(
      `/repos/${owner}/${repo}/git/trees`,
      {
        method: "POST",
        body: JSON.stringify({
          base_tree: baseCommit.tree.sha,
          tree: treeItems
        })
      }
    );

    const commit = await githubRequest(
      `/repos/${owner}/${repo}/git/commits`,
      {
        method: "POST",
        body: JSON.stringify({
          message: "CodeCat: approved project changes",
          tree: tree.sha,
          parents: [baseSha]
        })
      }
    );

    await githubRequest(
      `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(branch)}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          sha: commit.sha
        })
      }
    );

    const pullRequest = await githubRequest(
      `/repos/${owner}/${repo}/pulls`,
      {
        method: "POST",
        body: JSON.stringify({
          title: "CodeCat: requested changes",
          head: branch,
          base: defaultBranch,
          body: "Changes prepared by CodeCat and approved by the project owner."
        })
      }
    );

    pendingTasks.delete(key);

    res.json({
      success: true,
      message: "Changes published for review!",
      branch,
      pullRequest: pullRequest.html_url
    });

  } catch (error) {
    console.error("Publish error:", error);

    res.status(error.status || 500).json({
      success: false,
      error: error.message
    });
  }
});

// -----------------------------
// START
// -----------------------------

app.listen(PORT, () => {
  console.log("CodeCat is running!");
  console.log("Model:", MODEL);
  console.log("Groq configured:", Boolean(process.env.GROQ_API_KEY));
  console.log("GitHub configured:", Boolean(process.env.GITHUB_TOKEN));
});
