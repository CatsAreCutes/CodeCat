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

// Each repository gets its own task.
const pendingTasks = new Map();

function taskKey(taskId, owner, repo) {
  return `${owner}/${repo}:${taskId}`;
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
    throw new Error("Invalid repository.");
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
    throw new Error("Protected file.");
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

// -----------------------------
// TASK MANAGEMENT
// -----------------------------

function getTask(taskId, owner, repo) {
  if (
    typeof taskId !== "string" ||
    taskId.length < 10 ||
    taskId.length > 100
  ) {
    throw new Error("Invalid task ID.");
  }

  const key = taskKey(taskId, owner, repo);

  if (!pendingTasks.has(key)) {
    pendingTasks.set(key, {
      owner,
      repo,
      changes: new Map(),
      readFiles: new Set(),
      actions: []
    });
  }

  return pendingTasks.get(key);
}

// -----------------------------
// AI TOOLS
// -----------------------------

const tools = [
  {
    type: "function",
    function: {
      name: "list_files",
      description: "Inspect files in the selected repository.",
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
      description: "Read an existing project file before editing it.",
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
      name: "propose_file_change",
      description: "Prepare a complete file creation or update for user approval.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string"
          },
          action: {
            type: "string",
            enum: ["create", "update"]
          },
          content: {
            type: "string"
          },
          summary: {
            type: "string"
          }
        },
        required: [
          "path",
          "action",
          "content",
          "summary"
        ]
      }
    }
  }
];

// -----------------------------
// TOOL EXECUTION
// -----------------------------

async function executeTool(name, args, context) {
  const { owner, repo, task } = context;

  switch (name) {

    case "list_files": {
      const repository = await getRepository(owner, repo);

      const tree = await githubRequest(
        `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(repository.default_branch)}?recursive=1`
      );

      const files = tree.tree
        .filter(item => item.type === "blob")
        .slice(0, 60)
        .map(item => item.path);

      task.actions.push("Inspected project files.");

      return {
        files,
        truncated: tree.truncated
      };
    }

    case "read_file": {
      const filePath = validatePath(args.path);

      const repository = await getRepository(owner, repo);

      const file = await getFile(
        owner,
        repo,
        filePath,
        repository.default_branch
      );

      if (file.type !== "file") {
        throw new Error("Not a regular file.");
      }

      if (file.size > 100000) {
        throw new Error(
          "This file is too large to safely read in one operation."
        );
      }

      const content = Buffer.from(
        file.content.replace(/\s/g, ""),
        "base64"
      ).toString("utf8");

      const truncated = content.length > 8000;

      if (!truncated) {
        task.readFiles.add(filePath);
      }

      task.actions.push(`Read ${filePath}.`);

      return {
        path: filePath,
        content: content.slice(0, 8000),
        sha: file.sha,
        truncated,
        message: truncated
          ? "File was truncated. Do not overwrite it using incomplete contents."
          : "Complete file contents provided."
      };
    }

    case "propose_file_change": {
      const filePath = validatePath(args.path);

      if (
        typeof args.content !== "string" ||
        args.content.length > 180000
      ) {
        throw new Error("Invalid or oversized file contents.");
      }

      if (!["create", "update"].includes(args.action)) {
        throw new Error("Invalid change type.");
      }

      const repository = await getRepository(owner, repo);

      let existing = null;

      try {
        existing = await getFile(
          owner,
          repo,
          filePath,
          repository.default_branch
        );
      } catch (error) {
        if (error.status !== 404) throw error;
      }

      if (args.action === "create" && existing) {
        throw new Error("File already exists. Use update instead.");
      }

      if (args.action === "update") {
        if (!existing) {
          throw new Error("File does not exist. Use create instead.");
        }

        if (!task.readFiles.has(filePath)) {
          throw new Error(
            "Read the complete existing file before updating it."
          );
        }
      }

      task.changes.set(filePath, {
        path: filePath,
        action: args.action,
        content: args.content,
        summary: args.summary,
        expectedSha: existing?.sha || null
      });

      task.actions.push(`Prepared ${args.action}: ${filePath}`);

      return {
        success: true,
        message: "Change prepared for user approval. Not published."
      };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// -----------------------------
// CODECAT
// -----------------------------

const SYSTEM_PROMPT = `
You are CodeCat, an AI software development agent.

Understand normal instructions and long prompts from other AI assistants.

Inspect the repository before editing.

Use list_files to understand its structure.
Read complete relevant files before updating them.
Preserve existing features.
Never replace the entire project unnecessarily.

Work through multi-step requests.
Prepare multiple file changes when needed.
Explain what you changed.
Never claim to have tested something unless you actually did.

Use propose_file_change for changes.
The user must approve changes before publishing.

For mixed requests, work on the parts you can help with rather than
rejecting the entire project.
`;

// -----------------------------
// CHAT API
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
      throw new Error(
        "Message is empty or too large. Please shorten it."
      );
    }

    const task = getTask(taskId, owner, repo);

    // Keep conversation history small.
    const safeHistory = Array.isArray(history)
      ? history
          .filter(m =>
            ["user", "assistant"].includes(m.role) &&
            typeof m.content === "string"
          )
          .slice(-4)
          .map(m => ({
            role: m.role,
            content: m.content.slice(-1200)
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

    while (iterations < 5) {
      iterations++;

      response = await groq.chat.completions.create({
        model: MODEL,
        messages: conversation,
        tools,
        tool_choice: "auto",
        parallel_tool_calls: false,
        max_completion_tokens: 900,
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
            error: error.message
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

    res.json({
      success: true,
      reply: finalMessage?.content ||
        "I've reached my current action limit. Send another message to continue.",
      taskId,
      actions: task.actions,
      changes: Array.from(task.changes.values())
    });

  } catch (error) {
    console.error("CodeCat error:", error);

    const detail = error.message || "Unknown error";

    const rateLimited =
      /rate_limit_exceeded|tokens per minute|request too large/i.test(detail);

    res.status(rateLimited ? 429 : error.status || 500).json({
      success: false,
      error: rateLimited
        ? "Groq's current token limit was reached. CodeCat has reduced its request size. Please try again."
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
// APPLY APPROVED CHANGES
// -----------------------------

app.post("/api/apply", async (req, res) => {
  try {
    const { taskId, owner, repo } = req.body;

    validateRepo(owner, repo);

    const key = taskKey(taskId, owner, repo);
    const task = pendingTasks.get(key);

    if (!task || task.changes.size === 0) {
      throw new Error("No pending changes found.");
    }

    const repository = await getRepository(owner, repo);
    const defaultBranch = repository.default_branch;

    // Check original files have not changed.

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

      if (change.expectedSha && current?.sha !== change.expectedSha) {
        throw new Error(
          `${change.path} changed on GitHub. Inspect it again.`
        );
      }

      if (!change.expectedSha && current) {
        throw new Error(
          `${change.path} already exists. Inspect it again.`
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
          message: "CodeCat: approved changes",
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
