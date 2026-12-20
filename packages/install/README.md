# @foker/install

Zero-config installer for [Foker](https://foker.pdsx.org/). It orchestrates the existing `foker` CLI
(`init`, `sync`, `language`, `doctor`); it does not reimplement them.

```sh
npm install -D @foker/install
npx foker-install
```

Then open your agent (`claude`, `codex`, `opencode`) in the project. With pnpm, Yarn or Bun also add
`@foker/cli` as a devDependency so hooks and the MCP server can start `foker`.

The package has no lifecycle scripts: installing it never writes to your project. `npx foker-install` does,
and only Foker-managed files. It never grants workspace trust.

Commands: `setup` (default), `repair`, `status`, `doctor [--fix]`, `session`, `uninstall [--purge]`.
Documentation: https://github.com/Luis000923/Foker/blob/main/docs/install.md
