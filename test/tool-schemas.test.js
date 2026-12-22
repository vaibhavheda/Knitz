'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { TOOLS, TOOL_DEFINITIONS, buildWebToolProtocolPrompt } = require('../src/agent/tool-schemas');
const { buildWritingStyleDirective } = require('../src/writing-style');

const JSON_SCHEMA_TYPES = new Set(['string', 'integer', 'number', 'boolean', 'array', 'object']);
const byName = new Map(TOOL_DEFINITIONS.map((def) => [def.function.name, def.function]));

/** Check a parameter schema and everything nested in it. */
function assertValidSchema(schema, where) {
  assert.ok(JSON_SCHEMA_TYPES.has(schema.type), `${where} has an unknown type: ${schema.type}`);
  if (schema.enum) {
    assert.ok(schema.enum.length > 0, `${where} has an empty enum`);
    assert.equal(new Set(schema.enum).size, schema.enum.length, `${where} repeats an enum value`);
  }
  if (schema.type === 'array') {
    assert.ok(schema.items, `${where} is an array without items`);
    assertValidSchema(schema.items, `${where}[]`);
  }
  if (schema.properties) {
    for (const [key, child] of Object.entries(schema.properties)) {
      assertValidSchema(child, `${where}.${key}`);
    }
  }
  for (const key of schema.required || []) {
    assert.ok(Object.hasOwn(schema.properties || {}, key), `${where} requires undeclared parameter "${key}"`);
  }
}

/** The "- name(args) [req: ...]: description" lines at the end of the prompt. */
function toolLines(prompt) {
  const heading = '\nAvailable local tools:\n';
  const start = prompt.indexOf(heading);
  assert.notEqual(start, -1, 'prompt has no tool list');
  return prompt.slice(start + heading.length).split('\n');
}

test('TOOLS and TOOL_DEFINITIONS list the same uniquely named tools', () => {
  const names = Object.values(TOOLS);
  const defined = TOOL_DEFINITIONS.map((def) => def.function.name);

  assert.equal(new Set(names).size, names.length, 'TOOLS repeats a name');
  assert.equal(new Set(defined).size, defined.length, 'TOOL_DEFINITIONS repeats a name');
  assert.deepEqual([...defined].sort(), [...names].sort());

  for (const [key, name] of Object.entries(TOOLS)) {
    assert.equal(name, key.toLowerCase(), `TOOLS.${key} does not match its name`);
  }
});

test('every tool definition has complete metadata and a valid parameter schema', () => {
  for (const def of TOOL_DEFINITIONS) {
    const { name, description, parameters } = def.function;
    assert.equal(def.type, 'function', `${name} type`);
    assert.match(name, /^[a-z][a-z_]*$/);
    assert.ok(typeof description === 'string' && description.trim().length > 0, `${name} has no description`);
    assert.equal(parameters.type, 'object', `${name} parameters type`);
    assert.ok(Array.isArray(parameters.required), `${name} has no required list`);
    assertValidSchema(parameters, name);
  }
});

test('protocol prompt defaults: empty project, token saver on, no optional sections', () => {
  const prompt = buildWebToolProtocolPrompt();

  assert.equal(buildWebToolProtocolPrompt({}), prompt);
  assert.match(prompt, /^\[Knitz — Local Multi-AI Coding Agent/);
  assert.match(prompt, /^Project folder: \(unknown\)$/m);
  assert.match(prompt, /^Existing files: \(empty folder\)$/m);
  assert.match(prompt, /^6\. TOKEN-SAVER MODE:/m);
  assert.match(prompt, /^7\. Format for invoking tools/m);
  assert.doesNotMatch(prompt, /Detected stack:|^Files: |Available teammate AIs|WRITING STYLE/m);
  assert.doesNotMatch(prompt, /\b(?:undefined|null|NaN)\b|\[object Object\]/);
});

test('protocol prompt examples are valid calls to real tools', () => {
  const blocks = [...buildWebToolProtocolPrompt().matchAll(/^```agent_tool\n([\s\S]*?)\n```$/gm)];
  assert.equal(blocks.length, 2);

  for (const [, json] of blocks) {
    for (const call of JSON.parse(json).tool_calls) {
      const fn = byName.get(call.name);
      assert.ok(fn, `example calls unknown tool ${call.name}`);
      for (const key of fn.parameters.required) {
        assert.ok(Object.hasOwn(call.arguments, key), `${call.name} example is missing "${key}"`);
      }
      for (const key of Object.keys(call.arguments)) {
        assert.ok(Object.hasOwn(fn.parameters.properties, key), `${call.name} example has unknown "${key}"`);
      }
    }
  }
});

test('protocol prompt describes the workspace, pre-loaded context and teammate AIs', () => {
  const prompt = buildWebToolProtocolPrompt({
    workspaceSummary: {
      path: '/work/demo',
      stacks: ['Node.js', 'React'],
      total_files: 12,
      total_dirs: 3,
      total_size: '48 KB'
    },
    fileList: ['package.json', 'src/index.js'],
    prepackedContext: '### package.json\n{}',
    roster: {
      claude: { name: 'Claude', readyCount: 2, restingCount: 0 },
      gpt: { name: 'ChatGPT', readyCount: 0, restingCount: 1 }
    }
  });

  assert.match(prompt, /^Project folder: \/work\/demo$/m);
  assert.match(prompt, /^Detected stack: Node\.js, React$/m);
  assert.match(prompt, /^Files: 12 across 3 folders \(48 KB\)$/m);
  assert.ok(prompt.includes('Existing files:\n  - package.json\n  - src/index.js\n'));
  assert.ok(prompt.includes('\n### package.json\n{}\n'));
  assert.match(prompt, /^- claude \(Claude\): READY \(2 accounts/m);
  assert.match(prompt, /^- gpt \(ChatGPT\): RESTING/m);
});

test('protocol prompt leaves out the stack line when none was detected', () => {
  const workspaceSummary = { path: '/work/demo', total_files: 1, total_dirs: 0, total_size: '1 KB' };
  for (const stacks of [undefined, []]) {
    const prompt = buildWebToolProtocolPrompt({ workspaceSummary: { ...workspaceSummary, stacks } });
    assert.doesNotMatch(prompt, /Detected stack:/);
    assert.match(prompt, /^Files: 1 across 0 folders \(1 KB\)$/m);
  }
});

test('protocol prompt lists at most 40 existing files', () => {
  const fileList = Array.from({ length: 41 }, (_, i) => `file-${i + 1}.txt`);
  const prompt = buildWebToolProtocolPrompt({ fileList });
  assert.match(prompt, /^ {2}- file-40\.txt$/m);
  assert.doesNotMatch(prompt, /file-41\.txt/);
});

test('protocol prompt lists every tool with its arguments and required arguments', () => {
  for (const tokenSaver of [true, false]) {
    const lines = toolLines(buildWebToolProtocolPrompt({ tokenSaver }));
    assert.equal(lines.length, TOOL_DEFINITIONS.length);
    TOOL_DEFINITIONS.forEach(({ function: fn }, i) => {
      const args = Object.keys(fn.parameters.properties).join(', ');
      const signature = `- ${fn.name}(${args}) [req: ${fn.parameters.required.join(', ')}]: `;
      assert.ok(lines[i].startsWith(signature), `unexpected line for ${fn.name}: ${lines[i]}`);
    });
  }
});

test('token saver shortens long tool descriptions; turning it off keeps them and drops its rule', () => {
  const saver = toolLines(buildWebToolProtocolPrompt({ tokenSaver: true }));
  const fullPrompt = buildWebToolProtocolPrompt({ tokenSaver: false });
  const full = toolLines(fullPrompt);

  let shortened = 0;
  TOOL_DEFINITIONS.forEach(({ function: fn }, i) => {
    assert.ok(full[i].endsWith(`]: ${fn.description}`), `${fn.name} description was changed`);
    if (fn.description.length > 130) {
      shortened += 1;
      assert.ok(saver[i].endsWith(`]: ${fn.description.slice(0, 127)}...`), `${fn.name} was not shortened`);
    } else {
      assert.equal(saver[i], full[i]);
    }
  });
  assert.ok(shortened > 0 && shortened < TOOL_DEFINITIONS.length);

  assert.doesNotMatch(fullPrompt, /TOKEN-SAVER MODE/);
  assert.match(fullPrompt, /^6\. Format for invoking tools/m);
});

test('protocol prompt includes the writing style only when it has rules', () => {
  const plain = buildWebToolProtocolPrompt();
  const heading = 'WRITING STYLE (for your final reply to the user; follow silently):';

  for (const writingStyle of [{ preset: 'academic' }, { preset: 'custom', custom: 'Answer in haiku.' }]) {
    const prompt = buildWebToolProtocolPrompt({ writingStyle });
    assert.ok(prompt.includes(`\n${heading}\n${buildWritingStyleDirective(writingStyle)}\n`));
    assert.deepEqual(toolLines(prompt), toolLines(plain));
  }
  for (const writingStyle of [null, { preset: 'off' }, { preset: 'custom', custom: '' }]) {
    assert.equal(buildWebToolProtocolPrompt({ writingStyle }), plain);
  }
});
