Set up the cloud environment for **{{{repoName}}}** so future sessions on this repository start with dependencies, tools, and caches ready.

## Steps

1. **Inspect the repository** in `{{{workDir}}}`:
   - Check root and workspace manifests (`package.json`, lockfiles, `Cargo.toml`, `pyproject.toml`, `requirements*.txt`, `go.mod`, `Makefile`, `.nvmrc`, `.tool-versions`, `README*`).
   - Identify the package manager, language toolchains, codegen steps, and verification commands (`check`, `typecheck`, `build`, or fast smoke tests).

2. **Install dependencies and warm caches**:
   - Run the non-interactive install and codegen commands in `{{{workDir}}}` (for example `bun install --frozen-lockfile`, `pnpm install --frozen-lockfile`, `npm ci`, `cargo fetch`, or `pip install`).
   - If the project requires extra tools or system packages that are missing, install them or capture them in the environment `dockerfile` below.

3. **Verify the setup**:
   - Run the repository's fast check/typecheck/build command (for example `bun run check`, `cargo check`, or `pytest`) and fix any missing dependency or environment issues until it succeeds.

4. **Keep tracked files clean, keep installed artifacts**:
   - Revert any temporary edits to tracked files (`git checkout -- .`), while keeping untracked/ignored dependency and build directories (such as `node_modules/`, `.venv/`, and generated build artifacts) in `{{{workDir}}}`.
   - When you finish, the hub snapshots untracked/ignored files in `{{{workDir}}}` and caches in `{{{homeDir}}}` as a warm seed that is copied into every new session on **{{{repoName}}}**.

5. **Write the repository environment definition** to `{{{envConfigPath}}}` as JSON:
   ```json
   {
     "description": "Short summary of the repository stack and tools",
     "setup": ["idempotent command run on new sessions after seeding, e.g. bun install --frozen-lockfile"],
     "mounts": [
       { "volume": "{{{cacheVolumePrefix}}}-cache", "target": "{{{homeDir}}}/.bun/install/cache" }
     ],
     "env": {}
   }
   ```
   - Include `"dockerfile": "FROM {{{baseImage}}}\nRUN ..."` **only** if extra OS packages or global binaries not already in `{{{baseImage}}}` are required.
   - Use named volume `mounts` under `{{{homeDir}}}` for package manager caches (such as `.bun/install/cache`, `.local/share/pnpm/store`, `.npm`, `.cargo/registry`, or `.cache/pip`) with volume names starting with `{{{cacheVolumePrefix}}}-`.
{{#if userInstructions}}

## Additional instructions

{{{userInstructions}}}
{{/if}}
