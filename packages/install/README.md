# @foker/install

Zero-config installer for [Foker](https://foker.pdsx.org/). It orchestrates the existing `foker` CLI
(`init`, `sync`, `language`, `doctor`); it does not reimplement them.

```sh
npx @foker/install        # or: pnpm dlx / yarn dlx / bunx @foker/install
```

Then open your agent (`claude`, `codex`, `opencode`) at the project root.

The command adds `@foker/install` and `@foker/cli` as exact devDependencies with the package manager of your
lockfile, with lifecycle scripts disabled, restores `package.json` and the lockfile if the package manager
fails, and then sets up Foker. Versions you already declared are kept. Two-step alternative:
`npm install -D @foker/install` and `npx foker-install`.

In a project without `package.json` (PHP, Python, static sites…) no npm file is created: Foker is installed once per
version in your own data folder, and `node foker/run.mjs <command>` starts it. `--launcher project|external` overrides
the choice.

The package has no lifecycle scripts: installing it alone writes no Foker files. It never grants workspace
trust. Yarn Plug'n'Play is not supported.

Commands: `setup` (default), `repair`, `status`, `doctor [--fix]`, `session`, `uninstall [--purge]`.
Documentation: https://github.com/Luis000923/Foker/blob/main/docs/install.md
