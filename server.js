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

// Task memory exists while this server process is running.
const pendingTasks = new Map();

const MAX_MEMORY_MESSAGES = 12;
const MAX_MESSAGE_LENGTH = 1800;
const MAX_TOOL_ROUNDS = 7;

// -----------------------------
// TASK MANAGEMENT AND MEMORY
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
      actions: [],

      // Conversation memory
      messages: [],

      // Original request and project context
      originalRequest: "",
      projectNotes: [],

      createdAt: Date.now(),
      lastUpdated: Date.now()
    });
  }

  const task = pendingTasks.get(key);

  task.lastUpdated = Date.now();

  return task;
}

function rememberMessage(task, role, content) {
  if (!content || typeof content !== "string") {
    return;
  }

  task.messages.push({
    role,
    content: content.slice(-MAX_MESSAGE_LENGTH)
  });

  task.messages = task.messages.slice(-MAX_MEMORY_MESSAGES);

  task.lastUpdated = Date.now();
}

function buildTaskMemory(task) {
  const changes = Array.from(task.changes.values());

  const changeSummary = changes.length
    ? changes.map(change =>
        `${change.action.toUpperCase()}: ${change.path} — ${change.summary}`
      ).join("\n")
    : "No pending file changes.";

  const inspected = Array.from(task.inspectedFiles);

  return `
CURRENT TASK MEMORY

Repository: ${task.owner}/${task.repo}

Original user request:
${task.originalRequest || "Not recorded yet."}

Files inspected:
${inspected.length ? inspected.join(", ") : "None yet."}

Pending changes:
${changeSummary}

Recent actions:
${task.actions.slice(-12).join("\n") || "No actions yet."}

Important project notes:
${task.projectNotes.slice(-10).join("\n") || "None recorded."}

IMPORTANT:
This is an ongoing task.
Do not forget the original request.
Do not repeat completed work unnecessarily.
Continue from the current progress.
Do not claim unfinished work is complete.
`;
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
      description:
        "List files in the selected GitHub repository. Use this to understand the project structure before editing.",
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
      description:
        "Read the beginning of a project file. For large files, use search_file to inspect specific sections.",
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
      description:
        "Search inside a project file and return matching lines with nearby context.",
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
      description:
        "Edit an existing file using small exact text replacements. Each find string must match exactly once. The backend applies patches to the complete file, including earlier pending edits.",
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
      description:
        "Create a new project file for user approval. Only use when the file does not already exist.",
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
  },

  {
    type: "function",
    function: {
      name: "remember_project_note",
      description:
        "Save an important project fact, user requirement, coding constraint, or completed task detail in the current task memory.",
      parameters: {
        type: "object",
        properties: {
          note: {
            type: "string"
          }
        },
        required: ["note"]
      }
    }
  }
];

// -----------------------------
// TOOL EXECUTION
// -----------------------------

async function executeTool(name, args, context) {
  const { owner, repo, task } = context;

  if (name === "remember_project_note") {
    if (
      typeof args.note !== "string" ||
      !args.note.trim() ||
      args.note.length > 1000
    ) {
      throw new Error("Invalid project note.");
    }

    task.projectNotes.push(args.note.trim());
    task.projectNotes = task.projectNotes.slice(-20);

    task.actions.push("Saved an important project note.");

    return {
      success: true,
      message: "Project note saved to task memory."
    };
  }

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
        .slice(0, 60)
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
        content: content.slice(0, 3500),
        totalCharacters: content.length,
        truncated: content.length > 3500,
        message: content.length > 3500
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
          const start = Math.max(0, i - 2);
          const end = Math.min(lines.length, i + 3);

          matches.push({
            line: i + 1,
            context: lines
              .slice(start, end)
              .join("\n")
              .slice(0, 700)
          });
        }

        if (matches.length >= 8) break;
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

      // IMPORTANT:
      // Start with the previous pending edit if one exists.
      // This prevents later edits from erasing earlier edits.

      const previousChange = task.changes.get(filePath);

      let original;
      let expectedSha;

      if (previousChange) {
        original = previousChange.content;
        expectedSha = previousChange.expectedSha;
      } else {
        const file = await getFile(
          owner,
          repo,
          filePath,
          branch
        );

        original = decodeFile(file);
        expectedSha = file.sha;
      }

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
        expectedSha
      });

      task.actions.push(`Prepared patch for ${filePath}.`);

      return {
        success: true,
        path: filePath,
        operations: args.operations.length,
        totalCharacters: updated.length,
        message:
          "Patches applied to the complete file. Previous pending edits were preserved. Ready for user review."
      };
    }

    // CREATE NEW FILE

    case "propose_new_file": {
      const filePath = validatePath(args.path);

      if (
        typeof args.content !== "string" ||
        !args.content.length ||
        args.content.length > 12000
      ) {
        throw new Error("New file contents are missing or too large.");
      }

      if (
        typeof args.summary !== "string" ||
        !args.summary.trim()
      ) {
        throw new Error("A change summary is required.");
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

Your job is to ACTUALLY WORK ON THE USER'S CODE.

The user may paste long prompts originally written for Claude.
Understand the complete request and work through it.

You have tools to inspect and edit GitHub repositories.

==============================
MEMORY AND CONTINUITY
==============================

1. Read the supplied task memory carefully.
2. Remember the original user request.
3. Remember important requirements and constraints.
4. Remember which files have already been inspected.
5. Remember which changes have already been prepared.
6. Do not ask the user to repeat information already available.
7. Do not restart a task unnecessarily.
8. Continue unfinished work from previous messages.
9. Use remember_project_note for important project facts.
10. Never claim to remember information that is not in your context.

==============================
CODING RULES
==============================

1. Inspect the project before editing.
2. Use list_files to understand the project structure.
3. Use search_file to find relevant sections in large files.
4. Use read_file when you need a quick overview.
5. NEVER send an entire existing file through a tool call.
6. NEVER rewrite a large file unnecessarily.
7. Use propose_file_patch for existing files.
8. Use propose_new_file only for new files.
9. Keep patches small and precise.
10. Preserve existing features and functionality.
11. If a patch fails, inspect the file again.
12. You may prepare multiple file changes.
13. Multiple edits to the same file must build on previous pending edits.
14. Do not invent filenames, functions, or project architecture.
15. Do not assume a feature already exists without inspecting it.

==============================
ACTUALLY COMPLETE THE TASK
==============================

1. Do not just describe what you plan to do.
2. Use your tools to make actual code changes.
3. For large requests, work through the requested features in manageable steps.
4. Do not stop after inspecting the repository if edits are needed.
5. If one patch fails, try another precise approach.
6. If you cannot complete something, explain exactly what is blocking it.
7. Do not claim a feature was implemented unless a change was prepared.
8. Do not claim tests were run unless they actually were.
9. Explain which files changed and what remains unfinished.

==============================
USER EXPERIENCE
==============================

1. Be clear and direct.
2. Do not repeatedly ask questions already answered.
3. Do not make the user repeat the original prompt.
4. Do not replace the entire design when the user requests a small fix.
5. Preserve the user's existing style and project decisions.
6. Never expose API keys, tokens, passwords, or secrets.

Changes must be approved by the user before publishing.

The user expects actual implementation, not a description of a proposed implementation.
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

    // Save the original request once.
    if (!task.originalRequest) {
      task.originalRequest = message.slice(0, 5000);
    }

    // Import older browser history only if this task has no memory.
    if (
      task.messages.length === 0 &&
      Array.isArray(history)
    ) {
      task.messages = history
        .filter(m =>
          ["user", "assistant"].includes(m.role) &&
          typeof m.content === "string"
        )
        .slice(-MAX_MEMORY_MESSAGES)
        .map(m => ({
          role: m.role,
          content: m.content.slice(-MAX_MESSAGE_LENGTH)
        }));
    }

    const conversation = [
      {
        role: "system",
        content: SYSTEM_PROMPT
      },
      {
        role: "system",
        content: buildTaskMemory(task)
      },
      ...task.messages,
      {
        role: "user",
        content: message
      }
    ];

    let response;
    let iterations = 0;
    let toolsUsed = 0;

    while (iterations < MAX_TOOL_ROUNDS) {
      iterations++;

      response = await groq.chat.completions.create({
        model: MODEL,
        messages: conversation,
        tools,
        tool_choice: "auto",
        parallel_tool_calls: false,
        max_completion_tokens: 1400,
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
        toolsUsed++;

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

    const reply = finalMessage?.content ||
      (task.changes.size
        ? "I've prepared changes for review. Some work may remain, so you can ask me to continue."
        : "I've completed this pass. Tell me what you'd like me to work on next.");

    // Save the conversation to server-side task memory.
    rememberMessage(task, "user", message);
    rememberMessage(task, "assistant", reply);

    const changes = Array.from(task.changes.values()).map(change => ({
      path: change.path,
      action: change.action,
      summary: change.summary
    }));

    res.json({
      success: true,
      reply,
      taskId,
      actions: task.actions.slice(-20),
      changes,
      memory: {
        messagesRemembered: task.messages.length,
        originalRequestSaved: Boolean(task.originalRequest),
        projectNotes: task.projectNotes.length
      },
      work: {
        toolRounds: iterations,
        toolsUsed,
        reachedRoundLimit: iterations >= MAX_TOOL_ROUNDS &&
          Boolean(finalMessage?.tool_calls?.length)
      }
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
        ? "Groq's token limit was reached. Try splitting the task into smaller steps."
        : malformedToolCall
          ? "Groq returned an incomplete edit instruction. Please retry the request."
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

    if (
      typeof taskId !== "string" ||
      taskId.length < 10 ||
      taskId.length > 100
    ) {
      throw new Error("Invalid task ID.");
    }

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
  console.log("Task memory enabled.");
});
