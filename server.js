import express from "express";
import Groq from "groq-sdk";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = express();
const PORT = process.env.PORT || 10000;

const __dirname = path.dirname(fileURLToPath(import.meta.url));

app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));

const MODEL = "openai/gpt-oss-120b";

const groq = process.env.GROQ_API_KEY
  ? new Groq({ apiKey: process.env.GROQ_API_KEY })
  : null;

const pendingTasks = new Map();

// -----------------------------
// GITHUB
// -----------------------------

async function githubRequest(endpoint, options = {}) {
  if (!process.env.GITHUB_TOKEN) {
    throw new Error("GitHub is not connected.");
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
    throw new Error("CodeCat cannot modify this protected file.");
  }

  return filePath;
}

async function getRepository(owner, repo) {
  return githubRequest(`/repos/${owner}/${repo}`);
}

async function getFile(owner, repo, filePath, branch) {
  const encodedPath = filePath
    .split("/")
    .map(encodeURIComponent)
    .join("/");

  return githubRequest(
    `/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`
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

  let task = pendingTasks.get(taskId);

  if (!task) {
    task = {
      owner,
      repo,
      changes: new Map(),
      readFiles: new Set(),
      actions: []
    };

    pendingTasks.set(taskId, task);
  }

  if (task.owner !== owner || task.repo !== repo) {
    throw new Error(
      "This task belongs to a different repository. Start a new task."
    );
  }

  return task;
}

// -----------------------------
// AI TOOLS
// -----------------------------

const tools = [
  {
    type: "function",
    function: {
      name: "list_repositories",
      description: "List the user's accessible GitHub repositories.",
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
      description: "Read a repository file before modifying it.",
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
      description: "Prepare a complete file creation or update for user approval. Never publish it directly.",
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

    case "list_repositories": {
      const repos = await githubRequest(
        "/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member"
      );

      return repos.map(r => ({
        name: r.full_name,
        private: r.private,
        default_branch: r.default_branch
      }));
    }

    case "list_files": {
      const repository = await getRepository(owner, repo);

      // Always use the default branch.
      // No optional branch argument means no branch:null error.
      const branch = repository.default_branch;

      const tree = await githubRequest(
        `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`
      );

      const files = tree.tree
        .filter(item => item.type === "blob")
        .slice(0, 250)
        .map(item => ({
          path: item.path,
          size: item.size
        }));

      task.actions.push(`Inspected ${files.length} files.`);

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
        throw new Error("That is not a regular file.");
      }

      if (file.size > 200000) {
        throw new Error("File is too large to read.");
      }

      const content = Buffer.from(
        file.content.replace(/\s/g, ""),
        "base64"
      ).toString("utf8");

      task.readFiles.add(filePath);
      task.actions.push(`Read ${filePath}.`);

      return {
        path: filePath,
        content: content.slice(0, 50000),
        sha: file.sha,
        truncated: content.length > 50000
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
        throw new Error("Invalid action.");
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
        if (error.status !== 404) {
          throw error;
        }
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
            "Read the existing file before proposing an update."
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

      task.actions.push(
        `Prepared ${args.action}: ${filePath}`
      );

      return {
        success: true,
        message: "Change prepared for review. Not published yet."
      };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// -----------------------------
// CODECAT PERSONALITY
// -----------------------------

const SYSTEM_PROMPT = `
You are CodeCat, an autonomous AI software development assistant.

The user may paste long prompts originally written for Claude or other AI assistants.

Understand their normal instructions and work through the complete request.

You have tools that allow you to inspect GitHub repositories,
read files, and prepare changes.

IMPORTANT WORK RULES:

1. Always inspect the existing project before editing.
2. Use list_files to understand its structure.
3. Read relevant files before modifying them.
4. Preserve existing features.
5. Never replace an entire project unnecessarily.
6. Make focused changes.
7. You may prepare multiple file changes.
8. Explain what you changed.
9. Do not claim that changes were published when they weren't.
10. Never pretend you ran tests you did not run.
11. Never expose API keys or secrets.
12. If a task needs several steps, work through them.
13. If you encounter an error, explain it honestly.

SAFETY:

Do not generate real-world weapon-use instructions,
lethal shooting mechanics, or graphic injury and gore systems.
For requests involving these elements, suggest nonviolent
alternatives such as harmless random events and suspense challenges.

PUBLISHING:

Use propose_file_change to prepare modifications.
The user must approve changes before they are published.

Your job is to actually help develop the user's projects,
not merely suggest code.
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
      message.length > 50000
    ) {
      throw new Error("Invalid message.");
    }

    const task = getTask(taskId, owner, repo);

    const conversation = [
      {
        role: "system",
        content: SYSTEM_PROMPT
      },

      ...history
        .filter(m =>
          ["user", "assistant"].includes(m.role) &&
          typeof m.content === "string"
        )
        .slice(-16),

      {
        role: "user",
        content: message
      }
    ];

    let response;
    let iterations = 0;

    while (iterations < 10) {
      iterations++;

      response = await groq.chat.completions.create({
        model: MODEL,
        messages: conversation,
        tools,
        tool_choice: "auto",
        parallel_tool_calls: false,
        max_completion_tokens: 4096,
        temperature: 0.2,
        reasoning_effort: "medium"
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
            error: error.message || "Tool failed."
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

    const changes = Array.from(task.changes.values());

    res.json({
      success: true,
      taskId,
      reply: finalMessage?.content ||
        "I've reached my current action limit. Send me another message to continue.",
      actions: task.actions,
      changes
    });

  } catch (error) {
    console.error("CodeCat error:", error);

    res.status(error.status || 500).json({
      success: false,
      error: error.message || "Something went wrong."
    });
  }
});

// -----------------------------
// REPOSITORIES API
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
    const { taskId } = req.body;

    const task = pendingTasks.get(taskId);

    if (!task || task.changes.size === 0) {
      throw new Error("No pending changes found.");
    }

    const { owner, repo } = task;

    const repository = await getRepository(owner, repo);
    const defaultBranch = repository.default_branch;

    // Check that files haven't changed since inspection.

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
        if (error.status !== 404) {
          throw error;
        }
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

    // Create a new branch instead of editing the main branch.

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

    pendingTasks.delete(taskId);

    res.json({
      success: true,
      message: "Changes successfully published for review!",
      branch,
      pullRequest: pullRequest.html_url
    });

  } catch (error) {
    console.error("Publish error:", error);

    res.status(error.status || 500).json({
      success: false,
      error: error.message || "Could not publish changes."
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
