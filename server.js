import express from "express";
import Groq from "groq-sdk";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = express();
const PORT = process.env.PORT || 10000;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));

const MODEL = "openai/gpt-oss-120b";

const groq = process.env.GROQ_API_KEY
  ? new Groq({ apiKey: process.env.GROQ_API_KEY })
  : null;

const pendingTasks = new Map();

// -----------------------------
// GITHUB CONNECTION
// -----------------------------

async function githubRequest(endpoint, options = {}) {
  if (!process.env.GITHUB_TOKEN) {
    throw new Error("GitHub is not connected yet.");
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

  return { owner, repo };
}

function validatePath(filePath) {
  if (
    typeof filePath !== "string" ||
    !filePath ||
    filePath.length > 300 ||
    filePath.startsWith("/") ||
    filePath.includes("\\") ||
    filePath.split("/").some(part =>
      !part || part === "." || part === ".."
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

function getTask(taskId, owner, repo) {
  if (!taskId || typeof taskId !== "string" || taskId.length > 100) {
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
    throw new Error("This task belongs to a different repository.");
  }

  return task;
}

// -----------------------------
// CODECAT TOOLS
// -----------------------------

const tools = [
  {
    type: "function",
    function: {
      name: "list_repositories",
      description: "List repositories accessible to the connected GitHub account.",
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
      description: "Inspect the files in the selected GitHub repository.",
      parameters: {
        type: "object",
        properties: {
          branch: {
            type: "string",
            description: "Optional branch name."
          }
        },
        required: []
      }
    }
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read the complete text of a file before modifying it.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Repository-relative file path."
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
      description: "Propose creating or updating a file. Supply its complete new contents. Changes are NOT published until the user approves them.",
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
            type: "string",
            description: "Complete contents of the new file."
          },
          summary: {
            type: "string",
            description: "Brief explanation of the change."
          }
        },
        required: ["path", "action", "content", "summary"]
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
      const branch = args.branch || repository.default_branch;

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

      task.actions.push(`Inspected repository files (${files.length}).`);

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
        throw new Error("That path is not a regular file.");
      }

      if (file.size > 200000) {
        throw new Error("This file is too large to read in one request.");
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
        throw new Error("File contents are missing or too large.");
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
        throw new Error("That file already exists. Use update instead.");
      }

      if (args.action === "update") {
        if (!existing) {
          throw new Error("That file does not exist. Use create instead.");
        }

        if (!task.readFiles.has(filePath)) {
          throw new Error(
            "Read this file with read_file before proposing an update."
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
        path: filePath,
        action: args.action,
        message: "Change prepared for user review. It has not been published."
      };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// -----------------------------
// AI AGENT
// -----------------------------

const SYSTEM_PROMPT = `
You are CodeCat, an AI software development agent.

Your job is to actually work on the user's GitHub projects.

The user may paste long prompts originally written for other AI assistants.
Understand and follow their complete instructions.

IMPORTANT RULES:

1. Inspect the existing project before making changes.
2. Use list_files to understand the repository.
3. Read relevant files before proposing modifications.
4. Preserve existing features unless the user explicitly requests their removal.
5. Make the smallest reasonable changes.
6. Do not replace entire projects unnecessarily.
7. You may inspect multiple files and prepare multiple changes.
8. Use propose_file_change to prepare changes.
9. Never claim that a proposed change has been published.
10. The user must approve changes in the interface.
11. Never pretend you ran tests that you did not run.
12. Never expose API keys, tokens, or secrets.
13. Explain what you changed and why.
14. Work through the entire request, not just its first instruction.

You are an actual coding agent, not simply a code suggestion chatbot.

The selected repository is the project you should work on.
`;

// -----------------------------
// CHAT ENDPOINT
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
      throw new Error("Please enter a valid message.");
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

      const assistantMessage = response.choices[0].message;

      if (!assistantMessage.tool_calls?.length) {
        break;
      }

      conversation.push(assistantMessage);

      for (const call of assistantMessage.tool_calls) {
        let result;

        try {
          const args = JSON.parse(call.function.arguments || "{}");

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

    const changes = Array.from(task.changes.values());

    res.json({
      success: true,
      taskId,
      reply: finalMessage?.content ||
        "I reached the task limit. I can continue working in your next message.",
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
// LOAD GITHUB REPOSITORIES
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
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// -----------------------------
// APPROVE AND PUBLISH CHANGES
// -----------------------------

app.post("/api/apply", async (req, res) => {
  let branch;

  try {
    const { taskId } = req.body;
    const task = pendingTasks.get(taskId);

    if (!task || task.changes.size === 0) {
      throw new Error("There are no pending changes to apply.");
    }

    const { owner, repo } = task;

    const repository = await getRepository(owner, repo);
    const defaultBranch = repository.default_branch;

    // Verify files have not changed since inspection.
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
          `${change.path} changed on GitHub since CodeCat inspected it. Please ask CodeCat to inspect it again.`
        );
      }

      if (!change.expectedSha && current) {
        throw new Error(
          `${change.path} was created by someone else. Please inspect it again.`
        );
      }
    }

    // Get the current main/default branch commit.
    const ref = await githubRequest(
      `/repos/${owner}/${repo}/git/ref/heads/${defaultBranch}`
    );

    const baseSha = ref.object.sha;

    const baseCommit = await githubRequest(
      `/repos/${owner}/${repo}/git/commits/${baseSha}`
    );

    // Create a separate branch.
    branch =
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

    // Create Git blobs.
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

    // Create a new tree.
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

    // Create a commit.
    const commit = await githubRequest(
      `/repos/${owner}/${repo}/git/commits`,
      {
        method: "POST",
        body: JSON.stringify({
          message: "CodeCat: implement requested changes",
          tree: tree.sha,
          parents: [baseSha]
        })
      }
    );

    // Update our new branch.
    await githubRequest(
      `/repos/${owner}/${repo}/git/refs/heads/${branch}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          sha: commit.sha
        })
      }
    );

    // Open a pull request.
    const pullRequest = await githubRequest(
      `/repos/${owner}/${repo}/pulls`,
      {
        method: "POST",
        body: JSON.stringify({
          title: "CodeCat: requested project changes",
          head: branch,
          base: defaultBranch,
          body:
            "These changes were prepared by CodeCat and approved for review by the project owner."
        })
      }
    );

    pendingTasks.delete(taskId);

    res.json({
      success: true,
      message: "Your changes have been published to a review branch!",
      branch,
      pullRequest: pullRequest.html_url
    });

  } catch (error) {
    console.error("Apply error:", error);

    res.status(error.status || 500).json({
      success: false,
      error: error.message
    });
  }
});

// -----------------------------
// START SERVER
// -----------------------------

app.listen(PORT, () => {
  console.log("CodeCat is running!");
  console.log("Model:", MODEL);
  console.log("Groq configured:", Boolean(process.env.GROQ_API_KEY));
  console.log("GitHub configured:", Boolean(process.env.GITHUB_TOKEN));
});
