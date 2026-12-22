// @ts-check
'use strict';

const { formatRosterForPrompt } = require('./multi-ai-router');
const { buildWritingStyleDirective } = require('../writing-style');

const TOOLS = {
  SUMMARIZE_FOLDER: 'summarize_folder',
  LIST_DIRECTORY: 'list_directory',
  GET_INFO: 'get_info',
  FIND_FILES: 'find_files',
  READ_TEXT_FILE: 'read_text_file',
  READ_DOCUMENT: 'read_document',
  ATTACH_FILES: 'attach_files',
  EXPORT_DOCX: 'export_docx',
  SEARCH_TEXT: 'search_text',
  SEARCH_CODE: 'search_code',
  PROPOSE_PLAN: 'propose_plan',
  GENERATE_IMAGE: 'generate_image',
  RETURN_FILES: 'return_files',
  ASK_PROVIDER: 'ask_provider',
  RUN_COMMAND: 'run_command',
  MCP_LIST_TOOLS: 'mcp_list_tools',
  MCP_CALL_TOOL: 'mcp_call_tool'
};

/**
 * The JSON Schema subset used to describe tool parameters.
 *
 * @typedef {{
 *   type: 'string' | 'integer' | 'boolean' | 'array' | 'object',
 *   description?: string,
 *   enum?: string[],
 *   items?: ParameterSchema,
 *   properties?: Record<string, ParameterSchema>,
 *   required?: string[]
 * }} ParameterSchema
 */

/** @typedef {ParameterSchema & { type: 'object', properties: Record<string, ParameterSchema>, required: string[] }} ToolParameters */

/** @typedef {{ type: 'function', function: { name: string, description: string, parameters: ToolParameters } }} ToolDefinition */

/**
 * @param {string} name
 * @param {string} description
 * @param {ToolParameters} parameters
 * @returns {ToolDefinition}
 */
function defineTool(name, description, parameters) {
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters
    }
  };
}

/** @type {ToolDefinition[]} */
const TOOL_DEFINITIONS = [
  defineTool(
    TOOLS.SUMMARIZE_FOLDER,
    'Compact overview of a folder inside the project: file counts by extension, detected tech stack, subfolders, and root files.',
    {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Project-relative path (e.g. "." or "src") or absolute path inside the project.' }
      },
      required: ['path']
    }
  ),
  defineTool(
    TOOLS.LIST_DIRECTORY,
    'List entries inside a project directory (default 60, max 150).',
    {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Project-relative or absolute directory path.' },
        max_entries: { type: 'integer', description: 'Default 60, max 150.' }
      },
      required: ['path']
    }
  ),
  defineTool(
    TOOLS.GET_INFO,
    'Get file or folder metadata (exists, type, size, modified timestamp).',
    {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Project-relative or absolute path.' }
      },
      required: ['path']
    }
  ),
  defineTool(
    TOOLS.FIND_FILES,
    'Fast breadth-first file search inside the project. Matches wildcards (*.js, *.css) or multi-word path queries ("ui renderer").',
    {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'Folder inside project to search (default ".").' },
        pattern: { type: 'string', description: 'Wildcard (*.ts), multi-word query, or "*" for all files.' },
        recursive: { type: 'boolean', description: 'Default true.' },
        sort_by: { type: 'string', enum: ['relevance', 'size'], description: 'Use "size" to list largest files first.' },
        max_results: { type: 'integer', description: 'Default 30, max 150.' }
      },
      required: ['pattern']
    }
  ),
  defineTool(
    TOOLS.SEARCH_TEXT,
    'Search text inside project source files (case-insensitive substring search).',
    {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Substring to search for.' },
        dir: { type: 'string', description: 'Optional project subfolder (default ".").' },
        file_pattern: { type: 'string', description: 'Optional filename wildcard (e.g. "*.js").' },
        max_matches: { type: 'integer', description: 'Default 40, max 100.' }
      },
      required: ['query']
    }
  ),
  defineTool(
    TOOLS.SEARCH_CODE,
    'Ranked keyword (BM25) search over code chunks; returns path:line snippets. Use identifiers or short terms; try synonyms if empty.',
    {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Identifiers or keywords, e.g. "seededViewKey" or "rotate account rate limit".' },
        max_results: { type: 'integer', description: 'Default 6, max 8.' }
      },
      required: ['query']
    }
  ),
  defineTool(
    TOOLS.READ_TEXT_FILE,
    'Read a plain-text or code file inside the project. Supports optional line range (start_line, end_line) and byte cap. For .docx/.xlsx/.pptx/.pdf files, use read_document or attach_files instead.',
    {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Project-relative or absolute file path.' },
        start_line: { type: 'integer', description: 'Optional 1-based start line.' },
        end_line: { type: 'integer', description: 'Optional 1-based end line.' },
        max_bytes: { type: 'integer', description: 'Optional byte cap (default 16000, max 64000).' }
      },
      required: ['path']
    }
  ),
  defineTool(
    TOOLS.READ_DOCUMENT,
    'Extract structured text locally from Office & PDF documents (.docx, .xlsx, .pptx, .odt, .pdf) inside the project, with pagination (start_char, max_chars). Use this first for Word/Excel/PowerPoint/PDF files!',
    {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Project-relative or absolute document path (e.g. "Chapter1.docx").' },
        start_char: { type: 'integer', description: 'Character offset for paging long documents (default 0).' },
        max_chars: { type: 'integer', description: 'Max characters to return per call (default 12000, max 28000).' }
      },
      required: ['path']
    }
  ),
  defineTool(
    TOOLS.ATTACH_FILES,
    'Upload local workspace files (.docx, .pdf, .xlsx, images, etc., up to 25 MB total) directly into this AI web chat input so you can read them natively (ideal for scanned PDFs, complex tables, or visual diagrams).',
    {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Array of project-relative file paths to attach into the next message.'
        }
      },
      required: ['paths']
    }
  ),
  defineTool(
    TOOLS.EXPORT_DOCX,
    'Create or update a formatted Word (.docx) file from Markdown/plain text (headings, lists, bold/italic, tables), routed through backup/Undo preview.',
    {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Project-relative destination path ending in .docx (e.g. "output/Review.docx").' },
        title: { type: 'string', description: 'Optional document title heading.' },
        content: { type: 'string', description: 'Markdown or plain-text content to render into the .docx file.' }
      },
      required: ['path', 'content']
    }
  ),
  defineTool(
    TOOLS.RETURN_FILES,
    'Show finished files to the user in the chat (images appear inline). Call this for every image or file the user asked you to create or edit.',
    {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: 'Project-relative paths of the finished files.' }
      },
      required: ['paths']
    }
  ),
  defineTool(
    TOOLS.GENERATE_IMAGE,
    'Ask Gemini or ChatGPT inside Knitz to generate a real image and save it directly into the project folder (e.g. "assets/hero.png"). Returns the saved relative path so you can reference it in HTML/CSS.',
    {
      type: 'object',
      properties: {
        provider: { type: 'string', enum: ['auto', 'gemini', 'gpt'], description: 'Preferred image AI ("gemini", "gpt", or "auto"). Falls back automatically if resting.' },
        prompt: { type: 'string', description: 'Detailed visual description of the image to generate.' },
        save_as: { type: 'string', description: 'Project-relative destination path, e.g. "assets/hero.png".' }
      },
      required: ['prompt', 'save_as']
    }
  ),
  defineTool(
    TOOLS.ASK_PROVIDER,
    'Delegate a specialized sub-task to another signed-in AI provider in Knitz (e.g. ask "claude" for coding, "gemini" for research/planning, or "gpt" for copywriting/review).',
    {
      type: 'object',
      properties: {
        provider: { type: 'string', enum: ['claude', 'gpt', 'gemini', 'deepseek', 'qwen', 'grok'], description: 'Target AI provider in Knitz. deepseek, qwen and grok are beta: prefer the others unless the user asked for them.' },
        prompt: { type: 'string', description: 'Self-contained sub-task prompt for that AI.' },
        new_chat: { type: 'boolean', description: 'Start a fresh chat on that provider (default true).' }
      },
      required: ['provider', 'prompt']
    }
  ),
  defineTool(
    TOOLS.RUN_COMMAND,
    `Run a shell command inside the project folder using ${process.platform === 'win32' ? 'Windows PowerShell (emit PowerShell statements directly — do NOT wrap them in powershell -Command "..." because outer double quotes expand $variables; use Start-Process .\\index.html, not cmd start "")' : 'sh'} (e.g. "npm test", "npm run build", "git status"). Always asks the user for explicit approval before executing and returns stdout, stderr, and exit_code.`,
    {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to run inside the project root.' },
        reason: { type: 'string', description: 'Short plain-English reason why this command should run.' },
        timeout_ms: { type: 'integer', description: 'Optional timeout in ms (default 30000, max 120000).' }
      },
      required: ['command']
    }
  ),
  defineTool(
    TOOLS.PROPOSE_PLAN,
    'Propose validated, previewed, undoable file changes in the project. The user sees a live preview/diff card before writing (or auto-applies with one-click Undo). Prefer patch_text_file for edits, write_text_file for new files, and move_matching for bulk organizing.',
    {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'Short plain-English summary of what this plan changes.' },
        continue_after: { type: 'boolean', description: 'Set true ONLY if you must run another tool right after these edits (e.g. run_command). Omit or set false to finish immediately after applying and save tokens.' },
        operations: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              op: {
                type: 'string',
                enum: ['create_folder', 'write_text_file', 'patch_text_file', 'export_docx', 'move', 'copy', 'rename', 'delete_file', 'move_matching']
              },
              target: { type: 'string', description: 'Project-relative or absolute target path.' },
              destination: { type: 'string', description: 'For move/copy/move_matching: destination path or folder.' },
              new_name: { type: 'string', description: 'For rename: new filename.' },
              content: { type: 'string', description: 'For write_text_file: full file contents.' },
              find: { type: 'string', description: 'For patch_text_file: exact unique existing snippet to replace.' },
              replace: { type: 'string', description: 'For patch_text_file: replacement snippet.' },
              extensions: { type: 'array', items: { type: 'string' }, description: 'For move_matching: e.g. [".png",".jpg"] or ["*"].' },
              name_pattern: { type: 'string', description: 'For move_matching: optional wildcard.' },
              older_than_days: { type: 'integer', description: 'For move_matching: optional minimum age in days.' }
            },
            required: ['op', 'target']
          }
        }
      },
      required: ['summary', 'operations']
    }
  ),
  defineTool(
    TOOLS.MCP_LIST_TOOLS,
    'List configured MCP servers. Pass server to list that server\'s tools and input schemas.',
    {
      type: 'object',
      properties: { server: { type: 'string', description: 'Server name. Omit to list servers.' } },
      required: []
    }
  ),
  defineTool(
    TOOLS.MCP_CALL_TOOL,
    'Call a tool on a configured MCP server. The user approves each call.',
    {
      type: 'object',
      properties: {
        server: { type: 'string', description: 'Server name.' },
        tool: { type: 'string', description: 'Tool name from mcp_list_tools.' },
        input: { type: 'object', description: 'Tool arguments.' }
      },
      required: ['server', 'tool']
    }
  )
];

/**
 * Build the first-turn prompt that teaches a web AI the local tool protocol and lists the tools.
 *
 * @param {{
 *   workspaceSummary?: {
 *     path?: string,
 *     stacks?: string[],
 *     total_files?: number,
 *     total_dirs?: number,
 *     total_size?: string
 *   } | null,
 *   roster?: Parameters<typeof formatRosterForPrompt>[0] | null,
 *   fileList?: string[],
 *   prepackedContext?: string,
 *   tokenSaver?: boolean,
 *   writingStyle?: Parameters<typeof buildWritingStyleDirective>[0]
 * }} [opts]
 * @returns {string}
 */
function buildWebToolProtocolPrompt({
  workspaceSummary = null,
  roster = null,
  fileList = [],
  prepackedContext = '',
  tokenSaver = true,
  writingStyle = null
} = {}) {
  const styleDirective = writingStyle ? buildWritingStyleDirective(writingStyle) : '';
  const toolBrief = TOOL_DEFINITIONS.map((t) => {
    const fn = t.function;
    const req = (fn.parameters.required || []).join(', ');
    const props = Object.keys(fn.parameters.properties || {}).join(', ');
    const desc = tokenSaver && fn.description.length > 130 ? `${fn.description.slice(0, 127)}...` : fn.description;
    return `- ${fn.name}(${props}) [req: ${req}]: ${desc}`;
  }).join('\n');

  const lines = [
    '[Knitz — Local Multi-AI Coding Agent (Live Desktop Bridge Active)]',
    'IMPORTANT PROTOCOL NOTICE: This web chat tab IS running inside the Knitz desktop app right now.',
    'An Electron desktop bridge watches EVERY reply you send in this tab, executes any ```agent_tool JSON block locally on the user\'s machine, and automatically feeds the result back into your next turn.',
    'NEVER tell the user "I am in regular chat", "agent_tool won\'t run here", "send via Knitz", or "attach/upload the files manually" — YOU already have live local access through ```agent_tool!',
    '',
    `Project folder: ${workspaceSummary?.path || '(unknown)'}`,
    `OS Shell: ${process.platform === 'win32' ? 'Windows PowerShell' : 'POSIX sh'}`,
    workspaceSummary?.stacks?.length ? `Detected stack: ${workspaceSummary.stacks.join(', ')}` : null,
    workspaceSummary ? `Files: ${workspaceSummary.total_files} across ${workspaceSummary.total_dirs} folders (${workspaceSummary.total_size})` : null,
    fileList.length > 0 ? `Existing files:\n${fileList.slice(0, 40).map((f) => `  - ${f}`).join('\n')}` : 'Existing files: (empty folder)',
    prepackedContext ? `\n${prepackedContext}` : null,
    '',
    roster ? formatRosterForPrompt(roster) : null,
    '',
    'CRITICAL RULES:',
    '1. Do NOT use built-in browser sandboxes (/mnt/user-data/uploads) or Artifacts to claim files were saved. Emit a SINGLE fenced ```agent_tool JSON block and the desktop bridge executes it immediately on the user\'s local folder.',
    '2. Batch multiple read/image calls in one tool_calls array to minimize turns. Prefer patch_text_file over rewriting whole existing files.',
    '3. For .docx, .xlsx, .pptx, or .pdf files: call read_document(path) to extract text locally — or call attach_files(paths) if you want the desktop bridge to upload those files straight into this chat UI natively!',
    '4. If the user asks for generated images (e.g. via Gemini or ChatGPT), call generate_image FIRST, wait for the saved relative_path, then reference it via propose_plan.',
    'When a task produces or edits an image or file, call return_files with its path before your final reply (in the same batch as propose_plan if that is the last step). Files the user attached through Knitz are saved in knitz-attachments/.',
    '5. Never claim files were written or commands ran unless the tool returned status "applied" / "saved" / exit_code 0.',
    tokenSaver
      ? '6. TOKEN-SAVER MODE: Files pre-loaded above are already read — skip redundant reads. After a clean propose_plan/export_docx apply, the task ends automatically unless you set "continue_after": true.'
      : null,
    `${tokenSaver ? '7' : '6'}. Format for invoking tools (reply with ONLY this fenced block when calling tools):`,
    '```agent_tool',
    '{"tool_calls":[{"name":"read_document","arguments":{"path":"Chapter1.docx"}}]}',
    '```',
    'Example for writing/patching/exporting files with propose_plan:',
    '```agent_tool',
    '{"tool_calls":[{"name":"propose_plan","arguments":{"summary":"Update files","operations":[{"op":"write_text_file","target":"notes.md","content":"# Review..."},{"op":"export_docx","target":"Review.docx","content":"# Review..."}]}}]}',
    '```',
    'When completely finished (no more tools needed), reply in plain text with NO ```agent_tool block.',
    styleDirective ? `\nWRITING STYLE (for your final reply to the user; follow silently):\n${styleDirective}` : null,
    '',
    'Available local tools:',
    toolBrief
  ];

  return lines.filter((line) => line !== null).join('\n');
}

module.exports = {
  TOOLS,
  TOOL_DEFINITIONS,
  buildWebToolProtocolPrompt
};
