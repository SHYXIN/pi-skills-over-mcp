# pi-skills-over-mcp

MCP-served Agent Skills ([SEP-2640](https://modelcontextprotocol.io/extensions/skills/overview)) as **native pi skills**.

Servers that publish skills with the MCP Skills extension (`io.modelcontextprotocol/skills`) appear in pi's own skill catalog: they show up with the other skills, are loaded with `/skill:<name>` or by the model reading their `SKILL.md`, and are namespaced and verified against the manifest the server listed.

- **Native skills, not extra tools.** No `mcp_skills_*` tool to learn: the skills join pi's skill catalog through `resources_discover`, so `/skill:server-name-skill-name` works like any local skill.
- **No prefetch.** Discovery only reads `skills/list` metadata and writes frontmatter-only placeholders. A skill's `SKILL.md` body and supporting files are fetched only when `/skill:<name>` or a `read` actually touches them.
- **Verified on load.** Every fetched file is checked against the manifest's byte size and SHA-256 digest; `SKILL.md` frontmatter is compared field by field with the entry. A stale manifest is refreshed once with `skills/get`, then refused.
- **Safe by default.** `pin` policy asks before a skill version loads; the approval is remembered for the session and revoked when the manifest changes. Code execution (`bash`, `powershell`, …) asks again while an MCP skill is loaded.
- **No patching pi internals.** One configuration source (pi's `mcp.json`), and this extension opens its own MCP connections because pi's built-in MCP client does not advertise the Skills extension yet.

## Install

Requires pi `1.12.0` or newer and Node `>=22.19`.

```bash
pi install npm:pi-skills-over-mcp
# or straight from git
pi install git:github.com/SHYXIN/pi-skills-over-mcp
```

Restart pi (or `/reload`) after installing, and after adding or changing an MCP server.

## Configure

Servers come from pi's own configuration — nothing extra to maintain:

- `~/.pi/agent/mcp.json` (user)
- `.pi/mcp.json` (project, only when the project is trusted)
- servers other extensions registered with `pi.registerMcpServer()`

A server entry is the familiar `mcpServers` shape. For example, with the community [`skills-over-mcp`](https://www.npmjs.com/package/skills-over-mcp) server that serves any directory of Agent Skills:

```json
{
  "mcpServers": {
    "skills": {
      "command": "npx",
      "args": ["-y", "skills-over-mcp", "C:/path/to/your/skills"]
    }
  }
}
```

`stdio` servers (`command`, `args`, `env`, `cwd`) and Streamable HTTP servers (`url`, `headers`) are supported. `${NAME}` in `headers`, `env`, `url` and arguments is expanded from the environment; a leading `~/` is expanded in `command`, `args` and `cwd`. OAuth-only servers are not supported in this version — pass credentials with headers/env instead.

Servers that do not declare the Skills extension are ignored quietly. Servers that declare it without the `resources` capability get a warning and are skipped.

### Flags

| Flag | Default | Meaning |
| --- | --- | --- |
| `--mcp-skills-policy pin\|review\|trust` | `pin` | `pin` asks before a skill version loads; `review` loads and marks new or changed skills with a notification; `trust` loads without asking. |
| `--mcp-skills-namespace on\|off` | `on` | `on` publishes every skill as `<server>-<skill>`; `off` keeps the name the server declared. |

The environment variables `PI_MCP_SKILLS_POLICY` and `PI_MCP_SKILLS_NAMESPACE` override the flags.

### Names

With namespacing on (the default), a server named `skills` publishing `grill-one` appears as `skills-grill-one` and is invoked as `/skill:skills-grill-one`. That keeps MCP skills from colliding with local skills or another server's skills.

With `namespace` off, names are used as declared. pi's own rule for duplicate skill names is first discovered wins, so a name that also exists locally (or on another MCP server) may be hidden. Duplicate names within this extension's catalog are skipped with a diagnostic.

## How a skill is loaded

1. **Discovery** (`resources_discover`, at startup and on `/reload`) reads the server list, connects with `capabilities.extensions["io.modelcontextprotocol/skills"] = {}`, and pages through `skills/list`. Each accepted entry yields a placeholder `SKILL.md` under `~/.pi/agent/mcp-skills-cache/<server>/<skill>/` containing only frontmatter (`name`, `description`, `disable-model-invocation`) and an "not loaded yet" marker. No file bytes are fetched here.
2. **`/skill:<name>`**: the input hook sees the raw command before pi expands it, asks for approval under `pin`, fetches and verifies `SKILL.md`, writes the verified files, then lets pi expand the command from the real file.
3. **Model `read`**: the `tool_call` hook intercepts reads under the skill cache. The same approval/fetch/verify/materialize step runs before the read proceeds, and reads of files that are not in the manifest are blocked.
4. **Verification**: size and SHA-256 digest per file; `SKILL.md` frontmatter must deep-equal the listing entry. If verification fails, the entry is refreshed with `skills/get`; an approval only covers the exact resource set (`uri`, `digest`, `size`) it was granted for.

The cache is removed and rebuilt as placeholders on every discovery. `SKILL.md` is written in a safe subset of frontmatter: the namespaced `name`, the server's `description`, and `disable-model-invocation` when true. `allowed-tools` and other fields that could widen permissions are not carried over.

### What is declined or not implemented

- `resources: "dynamic"` (generated) skills are declined; so are entries over the extension's limits (512 files, 16 MiB), entries whose URIs leave the skill directory, missing digests/sizes, and names that violate the Agent Skills naming rules.
- OAuth flows for MCP servers are not implemented.
- The skills cache is a flat directory owned by this extension. Supporting files are materialized when a skill is loaded (not just the one file being read). Nested `SKILL.md` files under a skill's supporting files are not registered as skills, because pi stops scanning a directory once it finds its `SKILL.md`.
- `notifications/*/list_changed` is not acted on yet; run `/reload` to re-list skills after a server changes its catalog.
- No `resources/directory/read` calls are made; directory questions are answered by the host from the manifest.
- A server's own `instructions` are not injected by this extension; pi's built-in MCP support handles tools and resources as before.

## Trust and security

MCP skill content is untrusted remote text. `pin` is the default: the first load of a given version (server + URI + full file set) asks for confirmation showing the server, skill name, URI and description; the approval is remembered for the session and dropped when any file, digest or size changes. In a mode without a UI (`print`, some RPC flows) `pin` refuses to load and says how to opt out (`PI_MCP_SKILLS_POLICY=review` or `trust`).

Once an MCP skill has been loaded in a session, calls to code-execution tools (`bash`, `powershell`, and any `shell`/`exec` tool) require confirmation and latch "allow for this session" on the first yes; under `trust` this gate is off. A `review` or `trust` policy only changes how loads are gated, never what is verified.

## Development

```bash
npm install
npm run typecheck
npm test
```

Tests use Node's built-in runner with type stripping and a stdio fixture server (`test/fixture-server.mjs`). They cover validation, manifest/file verification, config merging and the full `resources_discover` → `/skill:` / `read` → materialize flow, including denial, non-UI refusal, tampering, namespace off, and the code-execution gate.

Layout:

| Path | Role |
| --- | --- |
| `index.ts` | pi extension entry: flags, event wiring |
| `src/skills.ts` | entry validation, manifest revision, digest/frontmatter verification |
| `src/config.ts` | pi `mcp.json` reading and merging, server specs, expansion |
| `src/mcp.ts` | one MCP connection that advertises the Skills extension |
| `src/host.ts` | discovery, placeholders, approval, lazy load, hooks, code-execution gate |
| `test/fixture-server.mjs` | stdio Skills-over-MCP server used by the tests |

## License

MIT
